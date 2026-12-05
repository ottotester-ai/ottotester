/**
 * CQI persistence + pairing tests.
 *
 * `persistCandidateScores` is where the raw-vs-refined comparison is kept
 * honest: it stamps each survivor's persisted id by candidate ordinal and
 * leaves a refiner-dropped candidate's row with `candidateTestId: null`, so
 * the dropped candidate keeps its proposer-pass score. `applyRefinerEdits`
 * must hand back the source ordinals that make that mapping possible.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CandidateScoreInput } from '@server/infrastructure/bi/index.js'

const writeCandidateScores = vi.fn()
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ writeCandidateScores }),
}))

// The judge call, so `scoreCandidatePasses` can be fed graded and
// not-graded passes directly. Everything else in the stage stays real.
const auditCandidates = vi.fn()
vi.mock('@server/application/agents/auditor/stages/proposer.js', async importActual => ({
  ...(await importActual<typeof import('@server/application/agents/auditor/stages/proposer.js')>()),
  auditCandidates: (input: unknown) => auditCandidates(input),
}))

import { persistCandidateScores, summarizePassUsage, scoreCandidatePasses, notSavedSteps } from '../proposalScoring.js'
import { applyRefinerEdits } from '../refineCandidates.js'
import type { ProposedCandidateRaw } from '../proposeCandidates.js'
import type { CandidateJudgeItem } from '@server/application/agents/auditor/stages/proposer.prompt.js'
import type { TokenTracker, TokenSummary } from '@server/application/agents/tokenTracker.js'

/** A fake tracker whose `summarize` returns a fixed `TokenSummary`, so the
 * pure pass-usage math can be tested without a real tracker or pricing. */
function fakeTracker(summary: TokenSummary): TokenTracker {
  return { summarize: () => summary } as unknown as TokenTracker
}

function rec(ordinal: number, pass: 'proposer' | 'refiner'): CandidateScoreInput {
  return {
    proposalId: 'p1',
    candidateOrdinal: ordinal,
    pass,
    workspaceId: 'w1',
    candidateName: `c${ordinal}`,
    intent: 'happy-path',
    evidence: { requestSummary: '', fidelityEvidence: '', testabilityEvidence: '' },
    requirementsFidelity: 3,
    testability: 3,
    cqi: 60,
    schemaVersion: 1,
  }
}

describe('persistCandidateScores', () => {
  beforeEach(() => vi.clearAllMocks())

  it('stamps survivor ids by ordinal and nulls a refiner-dropped candidate', async () => {
    // kept ordinals 0,1,2; the refiner dropped ordinal 1, so survivors are
    // [0, 2] and the upsert returned [id0, id2] in that order.
    const records = [
      rec(0, 'proposer'),
      rec(1, 'proposer'), // dropped candidate — keeps its raw score
      rec(2, 'proposer'),
      rec(0, 'refiner'),
      rec(2, 'refiner'),
    ]
    await persistCandidateScores({
      records,
      refinedSourceOrdinals: [0, 2],
      candidateIds: ['id0', 'id2'],
    })
    expect(writeCandidateScores).toHaveBeenCalledOnce()
    const written = writeCandidateScores.mock.calls[0]![0] as CandidateScoreInput[]
    const byKey = Object.fromEntries(written.map(r => [`${r.pass}:${r.candidateOrdinal}`, r.candidateTestId]))
    expect(byKey['proposer:0']).toBe('id0')
    expect(byKey['proposer:1']).toBeNull() // dropped → null, but still written
    expect(byKey['proposer:2']).toBe('id2')
    expect(byKey['refiner:0']).toBe('id0')
    expect(byKey['refiner:2']).toBe('id2')
  })

  it('no-ops on empty records', async () => {
    await persistCandidateScores({ records: [], refinedSourceOrdinals: [], candidateIds: [] })
    expect(writeCandidateScores).not.toHaveBeenCalled()
  })

  it('swallows a write failure (best-effort — never fails the proposal)', async () => {
    writeCandidateScores.mockRejectedValueOnce(new Error('mongo down'))
    await expect(
      persistCandidateScores({ records: [rec(0, 'proposer')], refinedSourceOrdinals: [0], candidateIds: ['id0'] }),
    ).resolves.toBeUndefined()
  })

  it('stamps each pass its own tokens + cost; null cost passes through', async () => {
    const tokens = { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    await persistCandidateScores({
      records: [rec(0, 'proposer'), rec(0, 'refiner')],
      refinedSourceOrdinals: [0],
      candidateIds: ['id0'],
      passUsage: {
        proposer: { tokens, costCents: 12 },
        refiner: { costCents: null }, // unpriced refiner model
      },
    })
    const written = writeCandidateScores.mock.calls[0]![0] as CandidateScoreInput[]
    const proposer = written.find(r => r.pass === 'proposer')!
    const refiner = written.find(r => r.pass === 'refiner')!
    expect(proposer.proposalPassTokens).toEqual(tokens)
    expect(proposer.proposalPassCostCents).toBe(12)
    // refiner: unpriced → null cost stamped (not absent), no tokens provided
    expect(refiner.proposalPassCostCents).toBeNull()
    expect(refiner.proposalPassTokens).toBeUndefined()
  })

  it('records which step stopped each unsaved test', async () => {
    // kept 0..3. The refiner removed 1 with a reason; the one-step rule
    // removed 2; 3 got through both and the duplicate check removed it.
    // Only 0 was saved.
    await persistCandidateScores({
      records: [rec(0, 'proposer'), rec(1, 'proposer'), rec(2, 'proposer'), rec(3, 'proposer'), rec(0, 'refiner')],
      refinedSourceOrdinals: [0],
      candidateIds: ['id0'],
      notSaved: {
        removedBeforeSave: [
          { ordinal: 1, by: 'refiner', reason: 'needs the file system' },
          { ordinal: 2, by: 'oneStep' },
        ],
        refinerKeptOrdinals: [0, 3],
      },
    })
    const written = writeCandidateScores.mock.calls[0]![0] as CandidateScoreInput[]
    const at = (pass: string, o: number) => written.find(r => r.pass === pass && r.candidateOrdinal === o)!
    expect(at('proposer', 0)).not.toHaveProperty('notSavedBy')
    expect(at('refiner', 0)).not.toHaveProperty('notSavedBy')
    expect(at('proposer', 1)).toMatchObject({ notSavedBy: 'refiner', notSavedReason: 'needs the file system' })
    expect(at('proposer', 2)).toMatchObject({ notSavedBy: 'oneStep' })
    expect(at('proposer', 2)).not.toHaveProperty('notSavedReason')
    expect(at('proposer', 3)).toMatchObject({ notSavedBy: 'duplicate' })
  })

  it('names the cleared part, not the duplicate check, for a test the save left out', async () => {
    // The refiner kept 0, 1 and 2. 0 was saved; the duplicate check
    // removed 1; 2 came from a part a person cleared.
    await persistCandidateScores({
      records: [rec(0, 'proposer'), rec(1, 'proposer'), rec(2, 'proposer'), rec(0, 'refiner')],
      refinedSourceOrdinals: [0],
      candidateIds: ['id0'],
      notSaved: {
        removedBeforeSave: [{ ordinal: 2, by: 'partExcluded' }],
        refinerKeptOrdinals: [0, 1, 2],
      },
    })
    const written = writeCandidateScores.mock.calls[0]![0] as CandidateScoreInput[]
    const at = (pass: string, o: number) => written.find(r => r.pass === pass && r.candidateOrdinal === o)!
    expect(at('refiner', 0)).toMatchObject({ candidateTestId: 'id0' })
    expect(at('refiner', 0)).not.toHaveProperty('notSavedBy')
    expect(at('proposer', 1)).toMatchObject({ notSavedBy: 'duplicate' })
    expect(at('proposer', 2)).toMatchObject({ notSavedBy: 'partExcluded' })
  })

  it('records no reason for a grade queued before reasons were carried', async () => {
    await persistCandidateScores({
      records: [rec(0, 'proposer'), rec(1, 'proposer')],
      refinedSourceOrdinals: [0],
      candidateIds: ['id0'],
    })
    const written = writeCandidateScores.mock.calls[0]![0] as CandidateScoreInput[]
    expect(written.every(r => r.notSavedBy === undefined && r.notSavedReason === undefined)).toBe(true)
  })
})

describe('notSavedSteps', () => {
  it('never gives a saved test a reason, even when a list names it', () => {
    const steps = notSavedSteps({
      removedBeforeSave: [{ ordinal: 0, by: 'refiner' }],
      refinerKeptOrdinals: [0, 1],
      savedOrdinals: [0, 1],
    })
    expect(steps.size).toBe(0)
  })

  it('gives a test in none of the lists no reason rather than a guess', () => {
    const steps = notSavedSteps({ removedBeforeSave: [], refinerKeptOrdinals: [0], savedOrdinals: [0] })
    expect(steps.has(1)).toBe(false)
  })
})

describe('summarizePassUsage', () => {
  const model = (over: Partial<TokenSummary['perModel'][number]>) => ({
    modelSpec: 'openrouter:m',
    provider: 'openrouter',
    model: 'm',
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    price: { inputCentsPer1M: 1, outputCentsPer1M: 2 },
    costCents: 3,
    costSource: 'estimated' as const,
    ...over,
  })

  it('sums tokens across models and returns the total cost when all are priced', () => {
    const usage = summarizePassUsage(
      fakeTracker({ totalCostCents: 8, perModel: [model({}), model({ totalTokens: 20, promptTokens: 12, completionTokens: 8, costCents: 5 })] }),
      [],
    )
    expect(usage.tokens).toEqual({ promptTokens: 22, completionTokens: 13, totalTokens: 35 })
    expect(usage.costCents).toBe(8)
  })

  it('returns null cost (but keeps tokens) when any model is unpriced', () => {
    const usage = summarizePassUsage(
      fakeTracker({ totalCostCents: 0, perModel: [model({ price: null, costCents: 0 })] }),
      [],
    )
    expect(usage.tokens).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 })
    expect(usage.costCents).toBeNull()
  })

  it('returns no tokens and null cost when the pass recorded no usage', () => {
    const usage = summarizePassUsage(fakeTracker({ totalCostCents: 0, perModel: [] }), [])
    expect(usage.tokens).toBeUndefined()
    expect(usage.costCents).toBeNull()
  })
})

describe('applyRefinerEdits — refinedSourceOrdinals', () => {
  const cand = (name: string): ProposedCandidateRaw => ({
    name,
    description: 'd',
    intent: 'happy-path',
    tags: [],
    steps: [{ perform: 'do', expect: [{ kind: 'freeform', description: 'see' }] }],
  })

  it('records each survivor\'s source ordinal, skipping a wholesale drop', () => {
    const candidates = [cand('a'), cand('b'), cand('c')]
    const { refined, refinedSourceOrdinals } = applyRefinerEdits(candidates, [
      { index: 1, dropCandidate: true, reason: 'out of browser' },
    ])
    expect(refined.map(c => c.name)).toEqual(['a', 'c'])
    expect(refinedSourceOrdinals).toEqual([0, 2])
  })

  it('keeps the aligned ordinals when nothing is removed', () => {
    const candidates = [cand('a'), cand('b')]
    const { refined, refinedSourceOrdinals } = applyRefinerEdits(candidates, [])
    expect(refined).toHaveLength(2)
    expect(refinedSourceOrdinals).toEqual([0, 1])
  })

  it('drops a candidate whose only step is removed, and re-indexes the rest', () => {
    const candidates = [cand('a'), cand('b')]
    // Remove step 0 of candidate 0 → no browser-testable step left → dropped.
    const { refined, refinedSourceOrdinals } = applyRefinerEdits(candidates, [
      { index: 0, removeSteps: [0], reason: 'out of browser' },
    ])
    expect(refined.map(c => c.name)).toEqual(['b'])
    expect(refinedSourceOrdinals).toEqual([1])
  })
})

describe('scoreCandidatePasses — a pass whose scores could not be read', () => {
  const EV = { requestSummary: 'rs', fidelityEvidence: 'fe', testabilityEvidence: 'te' }
  const cand = (name: string) => ({ name, intent: 'happy-path', description: 'd' }) as unknown as ProposedCandidateRaw

  it('builds a not-graded record with its evidence and no scores, next to a graded one', async () => {
    auditCandidates.mockImplementation(async (input: { pass: string }) =>
      input.pass === 'proposer'
        ? { scores: [{ ordinal: 0, requirementsFidelity: 3, testability: 3, cqi: 75, evidence: EV }], promptVersion: 1 }
        : { scores: [{ ordinal: 0, notGraded: true, evidence: EV }], promptVersion: 1 },
    )
    const result = await scoreCandidatePasses({
      proposalId: 'p1',
      billing: { orgId: 'o1' },
      scope: { workspaceId: 'w1' },
      filename: 'f.md',
      extractedText: 'text',
      kept: [cand('A')],
      refined: [cand('A, refined')],
      refinedSourceOrdinals: [0],
      proposerModel: 'openrouter:p',
      refinerModel: 'openrouter:r',
    })
    const [proposer, refiner] = result!.records
    expect(proposer).toMatchObject({ pass: 'proposer', requirementsFidelity: 3, testability: 3, cqi: 75 })
    expect(proposer!.notGraded).toBeUndefined()
    expect(refiner).toMatchObject({ pass: 'refiner', notGraded: true, evidence: EV, candidateName: 'A' })
    expect(refiner).not.toHaveProperty('cqi')
    expect(refiner).not.toHaveProperty('requirementsFidelity')
    expect(refiner).not.toHaveProperty('testability')
  })
})

describe('scoreCandidatePasses — one pass throws while the other is still running', () => {
  const cand = (name: string) => ({ name, intent: 'happy-path', description: 'd' }) as unknown as ProposedCandidateRaw

  it('waits for the other pass to finish spending before it throws', async () => {
    const recorded: string[] = []
    auditCandidates.mockImplementation(async (input: { pass: string }) => {
      if (input.pass === 'proposer') throw new Error('judge down')
      await new Promise(r => setTimeout(r, 20))
      recorded.push('refiner')
      return { scores: [], promptVersion: 1 }
    })
    await expect(scoreCandidatePasses({
      proposalId: 'p1',
      billing: { orgId: 'o1' },
      scope: { workspaceId: 'w1' },
      filename: 'f.md',
      extractedText: 'text',
      kept: [cand('A')],
      refined: [cand('A, refined')],
      refinedSourceOrdinals: [0],
      proposerModel: 'openrouter:p',
      refinerModel: 'openrouter:r',
    })).rejects.toThrow('judge down')
    // The refiner pass had finished by the time the error came back, so
    // the caller's accounting sees its spend.
    expect(recorded).toEqual(['refiner'])
  })
})

describe('scoreCandidatePasses — a test the judge would read the same both times', () => {
  const EV = (o: number) => ({ requestSummary: `rs${o}`, fidelityEvidence: 'fe', testabilityEvidence: 'te' })
  const cand = (name: string, over: object = {}) => ({
    name, intent: 'happy-path', description: `about ${name}`, tags: ['smoke'], preconditions: ['Signed in'],
    steps: [{ perform: 'Open the page', expect: [{ kind: 'freeform', description: 'The page shows' }] }], ...over,
  }) as unknown as ProposedCandidateRaw
  const calls = () => auditCandidates.mock.calls.map(c => (c[0] as { pass: string; candidates: CandidateJudgeItem[] })).map(c => [c.pass, c.candidates.map(x => x.ordinal)])
  const score = (kept: ProposedCandidateRaw[], refined: ProposedCandidateRaw[], refinedSourceOrdinals: number[], refinerModel: string | undefined = 'openrouter:r') =>
    scoreCandidatePasses({
      proposalId: 'p1', billing: { orgId: 'o1' }, scope: { workspaceId: 'w1' }, filename: 'f.md', extractedText: 'text',
      kept, refined, refinedSourceOrdinals, proposerModel: 'openrouter:p', ...(refinerModel ? { refinerModel } : {}),
    })

  beforeEach(() => {
    vi.clearAllMocks()
    // Grades as it was asked, so a second call is always told from the first.
    auditCandidates.mockImplementation(async (input: { pass: string; candidates: CandidateJudgeItem[] }) => ({
      scores: input.candidates.map(c => ({ ordinal: c.ordinal, requirementsFidelity: 4, testability: input.pass === 'proposer' ? 4 : 2, cqi: input.pass === 'proposer' ? 100 : 80, evidence: EV(c.ordinal) })),
      promptVersion: 7,
    }))
  })

  it('grades it once, and saves that grade for both passes, each with its own model', async () => {
    const r = await score([cand('A'), cand('B')], [cand('A'), cand('B')], [0, 1])
    expect(calls()).toEqual([['proposer', [0, 1]]])
    expect(r!.records.map(x => [x.pass, x.candidateOrdinal, x.cqi, x.producedByModel, x.sameGrade])).toEqual([
      ['proposer', 0, 100, 'openrouter:p', undefined], ['proposer', 1, 100, 'openrouter:p', undefined],
      ['refiner', 0, 100, 'openrouter:r', true], ['refiner', 1, 100, 'openrouter:r', true],
    ])
    expect(r!.records[2]!.evidence).toEqual(EV(0))
    // The prompt the second pass's grades came from is the first's.
    expect(r!.judge.promptVersion).toEqual({ proposer: 7, refiner: 7 })
  })

  it('grades again only the ones that changed, whatever changed in what the judge is shown', async () => {
    const changed: Array<[string, object]> = [
      ['name', { name: 'A, reworded' }],
      ['intent', { intent: 'negative' }],
      ['description', { description: 'another' }],
      ['precondition', { preconditions: [] }],
      ['step', { steps: [] }],
      ['selector', { steps: [{ perform: 'Open the page (`#main`)', expect: [{ kind: 'freeform', description: 'The page shows' }] }] }],
      ['check', { steps: [{ perform: 'Open the page', expect: [] }] }],
      ['section', { sourceSectionTitle: 'Search' }],
    ]
    for (const [what, over] of changed) {
      auditCandidates.mockClear()
      const r = await score([cand('A'), cand('B'), cand('C')], [cand('A', over), cand('B')], [0, 1])
      expect(calls(), what).toEqual([['proposer', [0, 1, 2]], ['refiner', [0]]])
      expect(r!.records.filter(x => x.pass === 'refiner').map(x => [x.candidateOrdinal, x.cqi, x.sameGrade]), what).toEqual([[0, 80, undefined], [1, 100, true]])
      expect(r!.judge.promptVersion).toEqual({ proposer: 7, refiner: 7 })
    }
    // What the judge is never shown doesn't count.
    auditCandidates.mockClear()
    await score([cand('A')], [cand('A', { tags: ['other'], partIndex: 3 })], [0])
    expect(calls()).toEqual([['proposer', [0]]])
  })

  it('pairs by ordinal, and gives a test that was not saved no second grade', async () => {
    // Ordinal 1 was removed, and 2 was dropped as a duplicate after the refiner.
    const r = await score([cand('A'), cand('B'), cand('C'), cand('D')], [cand('D')], [3])
    expect(r!.records.map(x => [x.pass, x.candidateOrdinal, x.sameGrade])).toEqual([
      ['proposer', 0, undefined], ['proposer', 1, undefined], ['proposer', 2, undefined], ['proposer', 3, undefined], ['refiner', 3, true],
    ])
    // Two tests with one wording are still paired by where they came from.
    auditCandidates.mockClear()
    await score([cand('A'), cand('B')], [cand('A')], [1])
    expect(calls()).toEqual([['proposer', [0, 1]], ['refiner', [1]]])
  })

  it('credits no model with the second pass when no refiner read the tests', async () => {
    const r = await score([cand('A')], [cand('A')], [0], '')
    const [proposer, refiner] = r!.records
    expect(proposer).toMatchObject({ producedByModel: 'openrouter:p' })
    expect(refiner).toMatchObject({ pass: 'refiner', sameGrade: true })
    expect(refiner).not.toHaveProperty('producedByModel')
  })

  it('shares a grade that could not be read, and saves neither when the first call gave none', async () => {
    auditCandidates.mockResolvedValue({ scores: [{ ordinal: 0, notGraded: true, evidence: EV(0) }], promptVersion: 7 })
    const r = await score([cand('A')], [cand('A')], [0])
    expect(r!.records.map(x => [x.pass, x.notGraded, x.sameGrade, x.evidence])).toEqual([
      ['proposer', true, undefined, EV(0)], ['refiner', true, true, EV(0)],
    ])
    auditCandidates.mockResolvedValue({ scores: [] })
    expect(await score([cand('A')], [cand('A')], [0])).toBeUndefined()
    // It left one out: that one has no row in either pass.
    auditCandidates.mockResolvedValue({ scores: [{ ordinal: 1, requirementsFidelity: 4, testability: 4, cqi: 100, evidence: EV(1) }], promptVersion: 7 })
    expect((await score([cand('A'), cand('B')], [cand('A'), cand('B')], [0, 1]))!.records.map(x => [x.pass, x.candidateOrdinal])).toEqual([['proposer', 1], ['refiner', 1]])
  })

  it('makes half the calls for a read of unchanged tests, in rounds of three', async () => {
    for (let i = 0; i < 21; i++) await score([cand('A'), cand('B'), cand('C')], [cand('A'), cand('B'), cand('C')], [0, 1, 2])
    expect(auditCandidates).toHaveBeenCalledTimes(21)
  })

  it('names the prompt version its grades came from, and none when they came from two', async () => {
    const versions = async (refined: ProposedCandidateRaw[], ordinals: number[], second: object = {}) => {
      auditCandidates.mockImplementation(async (input: { pass: string; candidates: CandidateJudgeItem[] }) => ({
        scores: input.candidates.map(c => ({ ordinal: c.ordinal, requirementsFidelity: 4, testability: 4, cqi: 100, evidence: EV(c.ordinal) })),
        promptVersion: input.pass === 'proposer' ? 7 : 8,
        ...(input.pass === 'refiner' ? second : {}),
      }))
      return (await score([cand('A'), cand('B')], refined, ordinals))!.judge.promptVersion
    }
    expect(await versions([cand('A'), cand('B')], [0, 1])).toEqual({ proposer: 7, refiner: 7 })
    expect(await versions([cand('A changed'), cand('B changed')], [0, 1])).toEqual({ proposer: 7, refiner: 8 })
    // A prompt published between the two calls.
    expect(await versions([cand('A changed'), cand('B')], [0, 1])).toEqual({ proposer: 7 })
    // A second call that gave no grade leaves only the first's.
    expect(await versions([cand('A changed'), cand('B')], [0, 1], { scores: [] })).toEqual({ proposer: 7, refiner: 7 })
    expect(await versions([cand('A changed')], [0], { scores: [] })).toEqual({ proposer: 7 })
  })

  it('shares nothing when the two lists cannot be lined up', async () => {
    const r = await score([cand('A')], [cand('A')], [])
    expect(r!.records.map(x => x.pass)).toEqual(['proposer'])
  })
})
