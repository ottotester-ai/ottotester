/**
 * One graded pass of a proposal, as the pool stores it.
 *
 * The receiver refuses a record with a field outside its list, so the
 * lists below are copied from the receiver's schema rather than read from
 * the builder. If either side changes, this fails here instead of every
 * record being refused in the field.
 */
import { describe, it, expect } from 'vitest'
import {
  buildProposalRecord,
  MAX_CANDIDATES_PER_PROPOSAL_RECORD,
  localProposalKey,
  type CandidateGradeRow,
  type ProposalPassFacts,
} from '../proposalRecord.js'
import type { PoolId } from '../telemetryIdRepository.js'

/** From the receiver's `RECORD_FIELDS`, less `installId`, which the
 * engine never sends. */
const RECEIVER_RECORD_FIELDS = [
  'recordId',
  'schemaVersion',
  'proposalId',
  'pass',
  'proposedAt',
  'model',
  'modelFloats',
  'judge',
  'tokens',
  'costCents',
  'scores',
]
/** From the receiver's `SCORE_FIELDS`. */
const RECEIVER_SCORE_FIELDS = ['ordinal', 'intent', 'kept', 'composite', 'dimensions']
/** From the receiver's `DIMENSIONS`. */
const RECEIVER_DIMENSIONS = ['requirementsFidelity', 'testability']

function grade(ordinal: number, over: Partial<CandidateGradeRow> = {}): CandidateGradeRow {
  return { ordinal, intent: 'happy-path', composite: 75, requirementsFidelity: 3, testability: 3, ...over }
}

function facts(over: Partial<ProposalPassFacts> = {}): ProposalPassFacts {
  return {
    poolProposalId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as PoolId,
    pass: 'proposer',
    proposedAt: new Date('2026-10-26T10:00:00.000Z'),
    model: { model: 'moonshotai/kimi-k2.6', modelFloats: false },
    judge: { model: 'anthropic/claude-sonnet-4.5', modelFloats: false, promptVersion: 4 },
    tokens: 12_345,
    costCents: 3.21,
    grades: [grade(0), grade(1)],
    survivingOrdinals: new Set([1]),
    ...over,
  }
}

function built(over: Partial<ProposalPassFacts> = {}) {
  const result = buildProposalRecord(facts(over))
  if (!result.ok) throw new Error(`expected a record, got ${result.reason}`)
  return result.record
}

describe('a proposal record', () => {
  it('carries exactly the fields the receiver accepts', () => {
    const record = built()
    expect(Object.keys(record).sort()).toEqual([...RECEIVER_RECORD_FIELDS].sort())
    for (const score of record.scores) {
      for (const key of Object.keys(score)) expect(RECEIVER_SCORE_FIELDS).toContain(key)
      expect(Object.keys(score.dimensions).sort()).toEqual([...RECEIVER_DIMENSIONS].sort())
    }
    expect(record.schemaVersion).toBe(1)
  })

  it('says on a proposer score whether the candidate survived the refiner', () => {
    const record = built()
    expect(record.scores.map((s) => [s.ordinal, s.kept])).toEqual([
      [0, false],
      [1, true],
    ])
  })

  it('never puts kept on a refiner score, which the receiver refuses', () => {
    const record = built({ pass: 'refiner', grades: [grade(1)] })
    expect(record.scores[0]).not.toHaveProperty('kept')
  })

  it('keeps an unknown cost and token count as null, never zero', () => {
    const record = built({ costCents: null, tokens: null })
    expect(record.costCents).toBeNull()
    expect(record.tokens).toBeNull()
  })

  it('holds cost to the four decimal places the receiver keeps', () => {
    expect(built({ costCents: 1.234567 }).costCents).toBe(1.2346)
  })

  it('sends an intent the receiver does not know as other', () => {
    const record = built({ grades: [grade(0, { intent: 'smoke' })] })
    expect(record.scores[0]!.intent).toBe('other')
  })

  it('holds the numbers to their ranges', () => {
    const record = built({ grades: [grade(0, { composite: 140, requirementsFidelity: 9, testability: -2 })] })
    expect(record.scores[0]).toMatchObject({ composite: 100, dimensions: { requirementsFidelity: 4, testability: 0 } })
  })

  it('carries nothing a customer wrote', () => {
    // A score row also holds the candidate's name and the judge's notes.
    // Passed in anyway, they do not come out.
    const leaky = { ...grade(0), candidateName: 'Pay invoice 4471', evidence: { requestSummary: 'secret' } }
    const body = JSON.stringify(built({ grades: [leaky as CandidateGradeRow] }))
    expect(body).not.toContain('4471')
    expect(body).not.toContain('secret')
  })

  it('keys each round of a document proposal on its own, on this install only', () => {
    // Document proposals are graded per round, as `<proposal id>:<round>`,
    // and an older queued row holds only the converted key.
    const base = '3a939612-a39d-4d28-a2af-d03db0d5dc99'
    const first = localProposalKey(`${base}:0`)
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(localProposalKey(`${base}:0`)).toBe(first)
    expect(localProposalKey(`${base}:20`)).not.toBe(first)
    expect(localProposalKey(base.toUpperCase())).toBe(base)
  })

  it('goes out under the id made for telemetry, whatever the proposal is called here', () => {
    const made = 'c0ffee00-1111-4222-8333-444455556666' as PoolId
    expect(built({ poolProposalId: made }).proposalId).toBe(made)
  })

  it('builds nothing for a pass with no grades, or more than one body holds', () => {
    expect(buildProposalRecord(facts({ grades: [] }))).toEqual({ ok: false, reason: 'no-scores' })
    const many = Array.from({ length: MAX_CANDIDATES_PER_PROPOSAL_RECORD + 1 }, (_, i) => grade(i))
    expect(buildProposalRecord(facts({ grades: many }))).toEqual({ ok: false, reason: 'too-many-candidates' })
  })
})

describe('a proposal record with grades whose scores could not be read', () => {
  it('leaves a not-graded grade out of the shared scores', () => {
    const record = built({ grades: [grade(0), { ordinal: 1, intent: 'negative', notGraded: true }] })
    expect(record.scores.map((s) => s.ordinal)).toEqual([0])
  })

  it('builds nothing for a pass whose every grade is not graded', () => {
    const result = buildProposalRecord(
      facts({ grades: [{ ordinal: 0, intent: 'happy-path', notGraded: true }, { ordinal: 1, intent: 'negative', notGraded: true }] }),
    )
    expect(result).toEqual({ ok: false, reason: 'no-scores' })
  })
})
