/**
 * One graded pass of one proposal, as the pool stores it.
 *
 * A proposal is graded twice: the proposer's raw suggestions, then the
 * refiner's. Each pass is one record. The receiver's shape is the proposal
 * record in ottocloud's `docs/openapi.yaml`, and like the run record it
 * refuses a field outside the shape with a 400 naming it.
 *
 * **Its own builder, not a branch of `runRecord.ts`.** A proposal is not a
 * run: it has no run id, no outcome, no app shape, and its scores are per
 * candidate rather than per test. Bending one shape to carry both would
 * make every field optional and the allowlist meaningless.
 *
 * **The same rule as the run record: nothing is copied wholesale.** Every
 * value is read by name and placed by name. A candidate score row carries
 * the candidate's name and the judge's prose about the customer's
 * document; neither fits the input type below, so neither can arrive.
 *
 * **`kept` belongs to the proposer pass only.** It says whether the
 * candidate survived the refiner, and only the proposer pass has a score
 * for every candidate. The receiver refuses it on a refiner score, because
 * a refiner score exists only for a survivor and `kept` would say nothing.
 *
 * Layer: `domain/`. It reads no database and makes no request.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { PoolModel } from './modelName.js'
import type { Judge } from './runRecord.js'
import type { PoolId } from './telemetryIdRepository.js'

/** The version of the shape this builds. The receiver holds it to exactly
 * this. */
export const PROPOSAL_SCHEMA_VERSION = 1

export const PROPOSAL_PASSES = ['proposer', 'refiner'] as const
export type ProposalPass = (typeof PROPOSAL_PASSES)[number]

/** The intents the receiver takes. Anything else the engine produces is
 * sent as `other` rather than refused. */
export const PROPOSAL_INTENTS = ['happy-path', 'negative', 'edge-case', 'other'] as const
export type ProposalIntent = (typeof PROPOSAL_INTENTS)[number]

/** The two dimensions a candidate is scored on. */
export const PROPOSAL_DIMENSIONS = ['requirementsFidelity', 'testability'] as const

/** The most candidates one record may carry. From the receiver. A pass
 * has no parts to split into, so a larger one is not sent. */
export const MAX_CANDIDATES_PER_PROPOSAL_RECORD = 200

/** The receiver keeps cost to four decimal places and refuses finer. */
const COST_DECIMALS = 4

export interface CandidateScore {
  ordinal: number
  intent: ProposalIntent
  /** Proposer pass only. */
  kept?: boolean
  composite: number
  dimensions: Record<(typeof PROPOSAL_DIMENSIONS)[number], number>
}

export interface ProposalRecord {
  recordId: string
  schemaVersion: number
  proposalId: string
  pass: ProposalPass
  proposedAt: string
  model: string | null
  modelFloats: boolean
  judge: Judge
  tokens: number | null
  costCents: number | null
  scores: CandidateScore[]
}

/**
 * A candidate's grade as this file is allowed to see it: numbers and an
 * intent, nothing a customer wrote.
 */
export interface CandidateGradeRow {
  ordinal: number
  intent: string
  /** The judge's scores could not be read. Such a grade is never shared:
   * the receiver takes numbers only, and a 0 would claim a grade that never
   * happened. */
  notGraded?: boolean
  composite?: number
  requirementsFidelity?: number
  testability?: number
}

/** Everything the builder needs about one pass of one proposal. */
export interface ProposalPassFacts {
  /** The random id made for this proposal's records, or for one round's.
   * Never the engine's own id. */
  poolProposalId: PoolId
  pass: ProposalPass
  /** When the proposal finished. The receiver refuses more than five
   * minutes into the future. */
  proposedAt: Date
  /** The model that produced the pass, already normalized by
   * `toPoolModel`. */
  model: PoolModel
  judge: Judge
  /** The pass's whole-proposal tokens, or null when none were recorded. */
  tokens: number | null
  /** What the pass cost, or null when its model has no rate. Null is not
   * zero: zero would claim the pass was free. */
  costCents: number | null
  grades: readonly CandidateGradeRow[]
  /** The ordinals that survived the refiner. Read for the proposer pass
   * only, to set `kept`. */
  survivingOrdinals: ReadonlySet<number>
}

export type NoProposalRecordReason = 'no-scores' | 'too-many-candidates' | 'model-floats-without-model'

export type ProposalBuildResult =
  | { ok: true; record: ProposalRecord }
  | { ok: false; reason: NoProposalRecordReason }

function wholeWithin(value: unknown, low: number, high: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return Math.max(low, Math.min(high, Math.round(n)))
}

function toIntent(value: string): ProposalIntent {
  return (PROPOSAL_INTENTS as readonly string[]).includes(value) ? (value as ProposalIntent) : 'other'
}

/** A count the engine may not have. Null stays null. */
function countOrNull(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null
  return Math.max(0, Math.round(value))
}

/** A cost the engine may not have, at the precision the receiver keeps.
 * Rounding happens here because the receiver refuses a finer figure
 * rather than rounding it. */
function costOrNull(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null
  return Math.max(0, Number(value.toFixed(COST_DECIMALS)))
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The key this install finds a proposal by: the queue's duplicate guard, and
 * the random id it is sent under. Local only, and never in a record.
 *
 * A document is proposed in rounds, and each round is graded on its own
 * under the proposal's id plus `:<round>`. The whole id, round included, is
 * turned into a UUID by a fingerprint, so each round has its own key and the
 * same round always has the same one. An id that is already a UUID is kept.
 *
 * Kept because rows queued by an older version hold only this converted key,
 * so it is the one key that finds the same proposal from both.
 */
export function localProposalKey(engineProposalId: string): string {
  if (UUID.test(engineProposalId)) return engineProposalId.toLowerCase()
  const hex = createHash('sha256').update(engineProposalId).digest('hex')
  // Shaped as a version-5 UUID: version nibble 5, variant bits 10.
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Build the record for one pass of one proposal. */
export function buildProposalRecord(facts: ProposalPassFacts): ProposalBuildResult {
  // Only real grades are shared. A pass with none left sends no record.
  const grades = facts.grades.filter((g) => g.notGraded !== true)
  if (grades.length === 0) return { ok: false, reason: 'no-scores' }
  if (grades.length > MAX_CANDIDATES_PER_PROPOSAL_RECORD) {
    return { ok: false, reason: 'too-many-candidates' }
  }
  if (facts.model.model === null && facts.model.modelFloats) {
    return { ok: false, reason: 'model-floats-without-model' }
  }

  const scores: CandidateScore[] = grades.map((g) => ({
    ordinal: wholeWithin(g.ordinal, 0, Number.MAX_SAFE_INTEGER),
    intent: toIntent(g.intent),
    ...(facts.pass === 'proposer' ? { kept: facts.survivingOrdinals.has(g.ordinal) } : {}),
    composite: wholeWithin(g.composite, 0, 100),
    dimensions: {
      requirementsFidelity: wholeWithin(g.requirementsFidelity, 0, 4),
      testability: wholeWithin(g.testability, 0, 4),
    },
  }))

  return {
    ok: true,
    record: {
      recordId: randomUUID(),
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      proposalId: facts.poolProposalId,
      pass: facts.pass,
      proposedAt: facts.proposedAt.toISOString(),
      model: facts.model.model,
      modelFloats: facts.model.modelFloats,
      // Rebuilt by name, so a field the caller's judge happened to carry
      // cannot ride along.
      judge: {
        model: facts.judge.model,
        modelFloats: facts.judge.modelFloats,
        promptVersion: facts.judge.promptVersion,
      },
      tokens: countOrNull(facts.tokens),
      costCents: costOrNull(facts.costCents),
      scores,
    },
  }
}
