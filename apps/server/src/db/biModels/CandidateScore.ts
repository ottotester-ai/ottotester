/**
 * CandidateScore — per-(proposal, candidate, pass) quality score for the
 * Candidate Quality Index (CQI).
 *
 * The candidate proposer turns a reference document or an imported issue
 * into candidate tests, then a refiner removes what a browser test cannot
 * run. CQI grades BOTH passes on one two-dimension rubric —
 * requirementsFidelity (60%) + testability (40%) — so an operator can see
 * how good a proposal is and we can watch whether the refiner still earns
 * its keep. When the proposer's score catches up to the refiner's, the
 * refiner can be retired.
 *
 * One document per (proposal, candidate, pass). `pass` is `'proposer'`
 * (the raw pre-refine output) or `'refiner'` (the post-refine output).
 * The pair keyed by the same `(proposalId, candidateOrdinal)` across the
 * two passes is the same candidate before and after the refiner — that is
 * what the report's two columns and the leaderboard's two colors read.
 *
 * `candidateOrdinal` — NOT `candidateTestId` — is the stable pairing key,
 * because a candidate that was not saved is never persisted as a
 * CandidateTest and so has no id. `candidateTestId` is a nullable soft FK,
 * set for saved candidates (from the upsert's id list) and null for the
 * rest, whichever step stopped them; `notSavedBy` names that step. This
 * preserves the raw-vs-refined comparison for unsaved candidates without
 * persisting an inactive row.
 *
 * Lives on the BI connection alongside `runPlanScore` / `runScore`.
 * Callers go through `MetricsRepository`; they do NOT import this model
 * directly. Lazy registration matches the RunPlanScore pattern.
 *
 * Shape parallel to but distinct from RunPlanScore/RunScore: the candidate
 * rubric (requirementsFidelity / testability) does not overlap the
 * planner or generator dimension sets, and the primary key is
 * (proposalId, candidateOrdinal, pass), not runId. A separate collection
 * beats a wide nullable one, same call the other score models made.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { scopedTrendIndex } from './indexHelpers.js'
import { ArtifactTokenUsageSchema, type ArtifactTokenUsage } from './tokenUsage.js'

/** Which proposal pass produced the graded candidate. `'proposer'` is
 * the raw pre-refine output; `'refiner'` is the post-refine output. */
export type CandidateScorePass = 'proposer' | 'refiner'

/** Which step stopped a proposed test from being saved. Recorded
 * on the score rows of a test that has no `candidateTestId`, so the report
 * can name the step instead of blaming the refiner for every one:
 *
 *   - `'refiner'`: the refiner removed the whole candidate.
 *   - `'oneStep'`: it survived the refiner and the one-step rule
 *     (`applyTrivialFloor`) removed it.
 *   - `'stepCheck'`: it survived both, and the step checks found it
 *     couldn't fail (`checkProposedSteps`), checked after the refiner.
 *   - `'duplicate'`: it survived both and the duplicate check matched it
 *     to a test the app already has, or one its source already proposed.
 *   - `'partExcluded'`: it survived all three, but a person unticked the
 *     part of the document it was written for after the read began, so
 *     the save left it out.
 *
 * Each test carries the first step that removed it. */
export type CandidateNotSavedBy = 'refiner' | 'oneStep' | 'stepCheck' | 'duplicate' | 'partExcluded'
export const CANDIDATE_NOT_SAVED_BY: readonly CandidateNotSavedBy[] = ['refiner', 'oneStep', 'stepCheck', 'duplicate', 'partExcluded']

/** The steps a proposal itself records as having removed a test before the
 * save: every reason above except the duplicate check, which is never
 * listed (a kept test with no id and no entry went to it). Derived here,
 * beside its source, so a new reason reaches the proposal's type and the
 * grading job's payload check without a second edit, and so the grading
 * job can read it without loading the proposer. */
export type RemovedBeforeSaveBy = Exclude<CandidateNotSavedBy, 'duplicate'>
export const REMOVED_BEFORE_SAVE_BY: readonly RemovedBeforeSaveBy[] = CANDIDATE_NOT_SAVED_BY.filter(
  (by): by is RemovedBeforeSaveBy => by !== 'duplicate',
)

/** Per-candidate evidence the judge wrote before scoring — mirrors the
 * candidate-rubric zod schema's `evidence` shape verbatim so a read
 * reconstructs the judge's reasoning without a join. */
export interface CandidateScoreEvidence {
  /** 1-line restatement of the requirement/defect the candidate came from. */
  requestSummary: string
  /** Grounds requirementsFidelity — did the candidate faithfully turn the
   * source requirement into a test, with the right intent kind? */
  fidelityEvidence: string
  /** Grounds testability — can the candidate become a browser test that
   * runs (browser-observable checks, self-consistent, executable)? */
  testabilityEvidence: string
}

export interface ICandidateScore extends Document<string> {
  _id: string

  /** The proposal run this score belongs to — the proposer transport's
   * trace id (the reference-doc / imported-issue proposal row id). Pairs
   * the two passes and groups a proposal's candidates. */
  proposalId: string
  /** The candidate's index within the proposal's post-kind-filter,
   * pre-refine set (`kept`). The stable pairing key across passes — a
   * dropped candidate has no `candidateTestId`, but it still has an
   * ordinal, so its raw score pairs with the (absent) refined one. */
  candidateOrdinal: number
  /** Which pass this row scores. */
  pass: CandidateScorePass

  /** Soft FK to the persisted CandidateTest. Set for a test that was
   * saved (from the upsert's authoritative id list), null for one that was
   * not, whichever step stopped it; `notSavedBy` says which. Nullable by
   * design — the ordinal is the pairing key, so a missing id never breaks
   * the comparison. */
  candidateTestId?: string | null
  /** Which step stopped this test from being saved. Set only on a
   * test with no `candidateTestId`. Absent on rows graded before it
   * existed, which the report shows as "reason not recorded". */
  notSavedBy?: CandidateNotSavedBy
  /** The refiner's one-line reason, when `notSavedBy` is `'refiner'` and
   * the refiner gave one. Model-written with the source in view, so it can
   * quote it: it lives here beside the judge's evidence, which can too, and
   * never in a server log or the telemetry record. */
  notSavedReason?: string

  /** Identity / scope — denormalized at write time for filterable BI
   * queries. Same shape as RunPlanScore so cross-surface queries reuse a
   * shared filter cake. `applicationId` is optional only for defensive
   * parity; proposals always carry one. */
  workspaceId: string
  applicationId?: string
  variantId?: string

  /** The candidate's name at scoring time — for the report row label. */
  candidateName: string
  /** The candidate's intent kind (happy-path / negative / edge-case) —
   * denormalized so the CQI surfaces can slice by kind. */
  intent: string
  /** The model that produced this pass (proposer model for the proposer
   * pass, refiner model for the refiner pass) — so the Model Leaderboard
   * can group CQI by producing model. Absent on a refiner row of a test no
   * refiner read. */
  producedByModel?: string

  /** Per-candidate evidence the judge emitted before scoring. */
  evidence: CandidateScoreEvidence

  /** Validation dimension — integer 0-4. Did the candidate faithfully
   * translate the source requirement into a test, with the right kind?
   * Absent on a `notGraded` row. */
  requirementsFidelity?: number
  /** Verification dimension — integer 0-4. Can the candidate become a
   * browser test that runs? Absent on a `notGraded` row. */
  testability?: number
  /** Composite CQI computed server-side via the integer-weighted formula
   * in `computeCqi` (60% fidelity + 40% testability). Persisted at write
   * time rather than recomputed on read so historical figures stay stable
   * across formula changes. 0-100 integer. Absent on a `notGraded` row. */
  cqi?: number
  /** The judge replied but its two scores were not both readable, so this
   * pass has evidence and no scores. Saved as a mark rather than as 0s,
   * which would read as a real, very low grade. Absent on every row saved
   * before the mark existed: an old 0 cannot be told apart from a real one,
   * so old rows are left as graded. Read through `isGradedCandidateScore`. */
  notGraded?: true
  /** On a refiner row: its grade is the proposer row's. The judge would have
   * read the test the same after the refiner, so it was graded once. The row
   * exists so the pass counts every test it covers, with its own model and
   * cost. Absent on a row graded on its own, and on every row saved before
   * the mark existed. */
  sameGrade?: true
  /** The judge was shown only the start of the source, which was longer than
   * its model or any call takes, so a check from the rest could read as
   * invented. On both
   * of a test's rows or neither. Absent on every row saved before the mark
   * existed, when the source was cut at 12,000 characters and not marked. */
  sourceTooLong?: true

  /** Tokens the pass's single LLM call spent producing THIS proposal.
   * Per-PROPOSAL, per-pass — repeated across every
   * candidate row of the proposal, like `RunPlanScore.planningTokens`, NOT a
   * per-candidate figure. Optional: absent on rows scored before this
   * shipped, or when no usage was recorded. */
  proposalPassTokens?: ArtifactTokenUsage
  /** What the pass's LLM call cost, in integer cents, at the rates in force
   * when it ran. Per-PROPOSAL, per-pass, repeated like
   * `proposalPassTokens` (cf. `RunPlanScore.planningCostCents`). NULL when
   * the pass's model had no rate card — an unpriced model must not read as
   * free; absent on older rows. Divide by the proposal's candidate count
   * for a per-candidate figure. */
  proposalPassCostCents?: number | null

  /** Rubric-schema version (matches `CANDIDATE_AUDIT_SCHEMA_VERSION`).
   * Tracks the dimension set / ranges / composite formula. */
  schemaVersion: number

  /** When the judge wrote this score. Time series sorts on this. */
  createdAt: Date
}

const EvidenceSchema = new Schema<CandidateScoreEvidence>(
  {
    requestSummary: { type: String, required: true, default: '' },
    fidelityEvidence: { type: String, required: true, default: '' },
    testabilityEvidence: { type: String, required: true, default: '' },
  },
  { _id: false },
)

const CandidateScoreSchema = new Schema<ICandidateScore>(
  {
    _id: { type: String, required: true },

    proposalId: { type: String, required: true },
    candidateOrdinal: { type: Number, required: true, min: 0 },
    pass: { type: String, required: true, enum: ['proposer', 'refiner'] },

    // Nullable soft FK — null (not absent) when the test was not saved,
    // so a read can tell "not saved" from "not yet stamped".
    candidateTestId: { type: String, default: null },
    // why a test with no id was not saved. Optional, no default:
    // absent means "not recorded", which old rows must keep saying.
    notSavedBy: { type: String, enum: [...CANDIDATE_NOT_SAVED_BY] },
    notSavedReason: String,

    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: String,

    candidateName: { type: String, required: true },
    intent: { type: String, required: true },
    producedByModel: String,

    evidence: { type: EvidenceSchema, required: true, default: () => ({}) },

    // Optional since `notGraded` rows carry no scores. Every graded row still
    // has all three: the writer sets them together.
    requirementsFidelity: { type: Number, min: 0, max: 4 },
    testability: { type: Number, min: 0, max: 4 },
    cqi: { type: Number, min: 0, max: 100 },
    notGraded: { type: Boolean },
    sameGrade: { type: Boolean },
    sourceTooLong: { type: Boolean },

    // Per-proposal, per-pass tokens + cost (repeated across
    // the proposal's candidate rows, divided at read time), mirroring
    // RunPlanScore.planningTokens / planningCostCents.
    proposalPassTokens: { type: ArtifactTokenUsageSchema },
    proposalPassCostCents: { type: Number },

    schemaVersion: { type: Number, required: true, default: 1 },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'candidateScore' },
)

// One document per (proposal, candidate, pass). A re-score of the same
// pass is an upsert (best-effort scoring; a retry overwrites the prior
// partial write) — same posture as RunPlanScore's per-run uniqueness.
CandidateScoreSchema.index(
  { proposalId: 1, candidateOrdinal: 1, pass: 1 },
  { unique: true },
)

// Time-series indexes drive the "mean CQI over time for my workspace"
// read and the scoped drill-downs — same shape as RunPlanScore.
CandidateScoreSchema.index({ workspaceId: 1, createdAt: -1 })
scopedTrendIndex(CandidateScoreSchema, 'applicationId')
scopedTrendIndex(CandidateScoreSchema, 'variantId')

// The per-test Cost report looks a surviving candidate up by its
// `candidateTestId` (`$in` on the tests in scope) to find its proposal.
// Partial on `$type: 'string'` indexes only survivor rows; dropped
// candidates carry an explicit `null`, which a plain sparse index would
// still index (sparse skips missing, not null).
CandidateScoreSchema.index(
  { candidateTestId: 1 },
  { partialFilterExpression: { candidateTestId: { $type: 'string' } } },
)

/** The score fields a graded row is guaranteed to carry. */
type CandidateGradeFields = {
  notGraded?: boolean
  requirementsFidelity?: number
  testability?: number
  cqi?: number
}

/** True when a proposal score holds a real grade: not marked `notGraded`,
 * with all three numbers present. Every quality average, band and chart
 * reads only these; cost and token counts read every row, because the
 * proposal cost the same whether or not its grade could be read. */
export function isGradedCandidateScore<T extends CandidateGradeFields>(
  s: T,
): s is T & { requirementsFidelity: number; testability: number; cqi: number } {
  return (
    s.notGraded !== true &&
    typeof s.requirementsFidelity === 'number' &&
    typeof s.testability === 'number' &&
    typeof s.cqi === 'number'
  )
}

let _model: Model<ICandidateScore> | null = null

export function getCandidateScoreModel(): Model<ICandidateScore> {
  if (!_model) {
    _model = getBiConnection().model<ICandidateScore>('CandidateScore', CandidateScoreSchema)
  }
  return _model
}
