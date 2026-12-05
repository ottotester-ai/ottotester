/**
 * Candidate-quality auditor stage tests.
 *
 * Covers the two things the stage owns beyond the LLM call: the CQI
 * composite math and the ordinal-mapping/degradation of the judge output.
 * `runJudge` and the prompt fetch are mocked so no LLM or Mongo is touched.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../judge.js', () => ({ runJudge: vi.fn() }))
vi.mock('../promptFallback.js', () => ({
  fetchAuditorPrompt: vi.fn(async () => ({
    body: 'system',
    name: 'auditor.candidate.system',
    version: 7,
    versionId: null,
  })),
}))

import { runJudge } from '../judge.js'
import {
  auditCandidates,
  computeCqi,
  CQI_WEIGHTS,
  type AuditCandidatesInput,
} from '../stages/proposer.js'

const mockRunJudge = vi.mocked(runJudge)

const EV = { requestSummary: '', fidelityEvidence: '', testabilityEvidence: '' }

describe('computeCqi', () => {
  it('weights requirementsFidelity 60% and testability 40%', () => {
    expect(CQI_WEIGHTS).toEqual({ requirementsFidelity: 60, testability: 40 })
    expect(computeCqi({ requirementsFidelity: 4, testability: 4 })).toBe(100)
    expect(computeCqi({ requirementsFidelity: 0, testability: 0 })).toBe(0)
    // fidelity-only vs testability-only reflects the 60/40 split
    expect(computeCqi({ requirementsFidelity: 4, testability: 0 })).toBe(60)
    expect(computeCqi({ requirementsFidelity: 0, testability: 4 })).toBe(40)
    // (60*3 + 40*2) / 4 = 260 / 4 = 65
    expect(computeCqi({ requirementsFidelity: 3, testability: 2 })).toBe(65)
  })
})

describe('auditCandidates', () => {
  const items = [
    { ordinal: 0, name: 'A', intent: 'happy-path' },
    { ordinal: 1, name: 'B', intent: 'negative' },
  ]
  const base: Omit<AuditCandidatesInput, 'candidates'> = {
    pass: 'proposer',
    filename: 'f.md',
    extractedText: 'the document',
    sourceMaxChars: 1_000,
    traceId: 'trace-1',
    model: 'openrouter:x',
    temperature: 0,
    billing: { orgId: 'org-test' },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.AUDITOR_ENABLED // unset → enabled
  })

  it('maps each score to its echoed ordinal and computes the CQI', async () => {
    mockRunJudge.mockResolvedValue({
      candidates: [
        { ordinal: 0, evidence: EV, requirementsFidelity: 4, testability: 3 },
        { ordinal: 1, evidence: EV, requirementsFidelity: 2, testability: 2 },
      ],
    })
    const { scores, promptVersion } = await auditCandidates({ candidates: items, ...base })
    expect(promptVersion).toBe(7)
    expect(scores).toHaveLength(2)
    expect(scores[0]).toMatchObject({ ordinal: 0, requirementsFidelity: 4, testability: 3, cqi: 90 })
    expect(scores[1]).toMatchObject({ ordinal: 1, cqi: 50 })
  })

  it('drops ordinals the judge invented or repeated', async () => {
    mockRunJudge.mockResolvedValue({
      candidates: [
        { ordinal: 0, evidence: EV, requirementsFidelity: 3, testability: 3 },
        { ordinal: 5, evidence: EV, requirementsFidelity: 1, testability: 1 }, // unknown
        { ordinal: 0, evidence: EV, requirementsFidelity: 0, testability: 0 }, // duplicate
      ],
    })
    const { scores } = await auditCandidates({ candidates: items, ...base })
    expect(scores.map(s => s.ordinal)).toEqual([0])
    expect(scores[0]).toMatchObject({ requirementsFidelity: 3 }) // the first, not the duplicate
  })

  describe('scores that cannot be read', () => {
    const logsOf = async (candidates: unknown[]) => {
      mockRunJudge.mockResolvedValue({ candidates })
      const logs: Array<{ level: string; msg: string }> = []
      const { scores } = await auditCandidates({
        candidates: items,
        ...base,
        log: (level, msg) => logs.push({ level, msg }),
      })
      return { scores, warns: logs.filter(l => l.level === 'warn').map(l => l.msg) }
    }

    it.each([
      ['missing', undefined],
      ['null', null],
      ['empty text', ''],
      ['text', 'three'],
      ['a fraction', 2.5],
      ['out of range', 5],
      ['true/false', true],
      ['a list', [3]],
      ['a group', { v: 3 }],
    ])('marks the pass not graded when a score is %s, keeping the evidence', async (_label, value) => {
      const { scores } = await logsOf([{ ordinal: 0, evidence: EV, requirementsFidelity: value, testability: 3 }])
      expect(scores).toEqual([{ ordinal: 0, notGraded: true, evidence: EV }])
    })

    it('marks the pass not graded when either score is unreadable, not just the first', async () => {
      const { scores } = await logsOf([{ ordinal: 0, evidence: EV, requirementsFidelity: 4, testability: null }])
      expect(scores[0]).toEqual({ ordinal: 0, notGraded: true, evidence: EV })
    })

    it('names the candidate, the pass and each score kind in the warning, never the value', async () => {
      const { warns } = await logsOf([
        { ordinal: 1, evidence: EV, requirementsFidelity: 'Acme confidential', testability: 7 },
      ])
      const warn = warns.find(w => w.includes('not graded'))!
      expect(warn).toContain('#1')
      expect(warn).toContain('proposer pass')
      expect(warn).toContain('requirementsFidelity text')
      expect(warn).toContain('testability out of range')
      expect(warn).not.toContain('Acme')
    })

    it('keeps the first readable entry when a candidate is listed twice', async () => {
      const { scores } = await logsOf([
        { ordinal: 0, evidence: EV, requirementsFidelity: 'x', testability: 'y' },
        { ordinal: 0, evidence: EV, requirementsFidelity: 2, testability: 4 },
        { ordinal: 0, evidence: EV, requirementsFidelity: 1, testability: 1 },
      ])
      expect(scores).toEqual([{ ordinal: 0, requirementsFidelity: 2, testability: 4, cqi: 70, evidence: EV }])
    })

    it('keeps the first entry, with its evidence, when no listing is readable', async () => {
      const second = { requestSummary: 'second', fidelityEvidence: '', testabilityEvidence: '' }
      const { scores } = await logsOf([
        { ordinal: 0, evidence: EV, requirementsFidelity: null, testability: null },
        { ordinal: 0, evidence: second, requirementsFidelity: 'x', testability: 1 },
      ])
      expect(scores).toEqual([{ ordinal: 0, notGraded: true, evidence: EV }])
    })

    it('says in the duplicate warning which entry it kept', async () => {
      const unreadable = { ordinal: 0, evidence: EV, requirementsFidelity: null, testability: null }
      const readable = { ordinal: 0, evidence: EV, requirementsFidelity: 2, testability: 2 }
      expect((await logsOf([unreadable, unreadable])).warns).toContain(
        '[auditor:candidate] judge returned duplicate ordinal 0 — no readable entry so far; first entry kept',
      )
      expect((await logsOf([unreadable, readable])).warns).toContain(
        '[auditor:candidate] judge returned duplicate ordinal 0 — this readable entry replaces an unreadable earlier one',
      )
      expect((await logsOf([readable, unreadable])).warns).toContain(
        '[auditor:candidate] judge returned duplicate ordinal 0 — first readable entry kept',
      )
    })

    it('turns malformed evidence into empty text rather than dropping the pass', async () => {
      const { scores } = await logsOf([{ ordinal: 0, evidence: null, requirementsFidelity: 3, testability: 3 }])
      expect(scores[0]).toMatchObject({
        cqi: 75,
        evidence: { requestSummary: '', fidelityEvidence: '', testabilityEvidence: '' },
      })
    })
  })

  it('returns no scores and never calls the judge when the auditor is disabled', async () => {
    process.env.AUDITOR_ENABLED = 'false'
    const { scores } = await auditCandidates({ candidates: items, ...base })
    expect(scores).toEqual([])
    expect(mockRunJudge).not.toHaveBeenCalled()
  })

  it('returns no scores on empty input and on a judge failure', async () => {
    expect(await auditCandidates({ candidates: [], ...base })).toEqual({ scores: [] })
    mockRunJudge.mockResolvedValue(null)
    expect(await auditCandidates({ candidates: items, ...base })).toEqual({ scores: [], promptVersion: 7 })
  })

  it('labels the pass in the judge telemetry kind', async () => {
    mockRunJudge.mockResolvedValue({ candidates: [] })
    await auditCandidates({ candidates: items, ...base, pass: 'refiner' })
    expect(mockRunJudge.mock.calls[0]![0].ctx.kind).toBe('candidate-refiner')
  })
})
