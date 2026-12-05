/**
 * RunPlanScore — per-run planner-stage audit result, written inline by
 * `auditPlannerBatch`.
 *
 * One document per audited run (NOT per test like RunScore). The plan-
 * level context (`evidence.requestSummary`) and `pqi` sit at the top of
 * the document; per-test scores are embedded as an array because all per-test
 * dimensions are evaluated in the same judge call and read together
 * by every consumer (the analytics dashboards, the run-detail
 * drilldown). Splitting into a separate per-(run, test) collection
 * would force a join on every read for zero independence benefit.
 *
 * Replaces Phoenix annotations as the **canonical** source of planner-
 * stage scores. Phoenix still receives a best-effort mirror via
 * `postScores` so the trace UI keeps showing the scores at span level,
 * but reads come from Mongo.
 *
 * Lives on the BI connection (`getBiConnection()`), alongside
 * `runMetrics`, `modelPricing`, and `runScore`. Callers go through
 * `MetricsRepository`; they do NOT import this model directly.
 *
 * Lazy registration: matches the RunScore + RunMetrics pattern — the
 * model isn't materialized until first access, so tests that don't
 * touch the BI store don't pay the connection cost.
 *
 * Shape parallel to but distinct from RunScore: the planner audit
 * dimension set (objectiveCompletion / oracleQuality /
 * stepExecutability — consolidated to 3) does not
 * overlap with the generator audit dimension set
 * (behaviorCorrectness / assertionQuality / etc.). Forcing both into
 * one collection would require a wide nullable schema with no shared
 * primary key (one is per-run, the other per-(run, test)). Two clean
 * collections beat one half-typed table.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { scopedTrendIndex } from './indexHelpers.js'
import { ArtifactTokenUsageSchema, type ArtifactTokenUsage } from './tokenUsage.js'

/** Per-plan evidence the judge wrote. Matches the planner-prompt zod
 * schema's `planEvidence` shape — stored as a sub-document so a read
 * reconstructs the auditor's reasoning trail without a join. */
export interface RunPlanScoreEvidence {
  /** Context: 1-line restatement of the request. */
  requestSummary: string
  /** Rows before audit schema v5 only: the evidence for the plan-wide
   * `objectiveCompletion`. From v5 each test carries its own. */
  objectiveEvidence?: string
}

/** Per-test evidence + scores embedded under `tests[]`. Mirrors the
 * planner-prompt zod schema's per-test shape. */
export interface RunPlanScoreTest {
  testName: string
  evidence: {
    /** Grounds this test's `objectiveCompletion`. From audit schema v5;
     * absent on older rows, and when the judge wrote none. */
    objectiveEvidence?: string
    representativeStep: string
    strongestExpect: string
    /** The fault the test's description names and the expect that would
     * fail under it, or "none: <fault>", which caps `oracleQuality` at 1.
     * Absent on rows written before audit schema v3. */
    faultCheck?: string
  }
  /** Does this test target part of what was asked (0–4)? From audit
   * schema v5; absent on older rows, which scored it once for the plan. */
  objectiveCompletion?: number
  oracleQuality: number
  stepExecutability: number
  /** The run's saved test this row reviewed, matched by name when the
   * review was written. Absent when no saved test had that name, or two
   * did, and on rows written before it existed. */
  testCaseId?: string
  /** A fingerprint of that test's steps as reviewed
   * (`fingerprintTestSteps`). The Tests page shows the review only while
   * the test's steps still have it. Absent on rows written before it
   * existed, which the Tests page shows as the last review, with nothing
   * to compare. */
  stepsFingerprint?: string
}

/** Deterministic pre-scan flag counts. Stored as numbers (counts of
 * offenders / locations / duplicates) rather than booleans because the
 * planner-stage pre-scan produces counts at varying grains — see
 * `planner.preScan.ts`. */
export interface RunPlanScoreFlagCounts {
  testWithNoExpects: number
  outcomeStepMissingExpect: number
  weakExpect: number
  duplicateTestNames: number
  missingFixtureForRole: number
  /** Tests the pre-scan flagged as not checking their outcome, where the
   * judge says a check catches the fault (`scoreDisagreements`). Missing
   * on rows saved before this was counted. */
  flaggedButModelCatches?: number
  /** Tests the judge says catch nothing, that the pre-scan didn't flag.
   * Missing on rows saved before this was counted. */
  modelMissesButNotFlagged?: number
  /** Plan checks on the sign-in page in a test that isn't a sign-in step.
   * A diagnostic: it caps no score. Missing on rows saved before this was
   * counted. */
  signInPageCheck?: number
}

export interface IRunPlanScore extends Document<string> {
  _id: string

  /** Identity / scope — denormalized at write time for filterable BI
   * queries. Same shape as RunScore so cross-stage queries (e.g. "PQI
   * trend for workspace X") can use a shared filter cake. */
  runId: string
  workspaceId: string
  applicationId?: string
  variantId?: string

  /** Per-plan evidence the judge emitted before scoring. */
  evidence: RunPlanScoreEvidence

  /** Rows before audit schema v5 only: the objective score given once
   * for the whole plan (0–4). From v5 each test carries its own; read
   * either through `planObjectiveOf`. */
  objectiveCompletion?: number

  /** Composite PQI computed server-side via the integer-weighted
   * formula in `computePqi`. Persisted at write time rather than
   * recomputed on read so historical figures stay stable across
   * formula changes. 0-100 integer. */
  pqi: number

  /** Per-test breakdown — one entry per test in the audited plan. */
  tests: RunPlanScoreTest[]

  /** Pre-scan flag counts. Same source as the
   * `auditor.planner.flags.*Count` Phoenix mirror rows. */
  flags: RunPlanScoreFlagCounts

  /** Audit-schema version (matches `AUDITOR_PLANNER_SCHEMA_VERSION`
   * from planner.ts). Tracks the dimension set / ranges / composite
   * formula. Bumps move in lockstep. */
  schemaVersion: number

  /** Soft FK to the AgentExecution row for the auditor that produced
   * this audit. The audit's source-agent context is found by
   * `(runId, agent='planner')` tuple lookup — no second FK needed.
   * Optional for older rows where the auditor didn't write an
   * AgentExecution row. */
  auditorExecutionId?: string

  /** LLM tokens the planner spent producing this plan —
   * captured by snapshotting the run's TokenTracker around the
   * planner firing. The planner fires once per run and emits the
   * whole plan in one exchange, so this figure is accurate at plan
   * grain; it repeats across the per-(plan, test) rows the report
   * flattens. Optional: plans audited before the capture shipped
   * have no value. */
  planningTokens?: ArtifactTokenUsage

  /** Wall-clock milliseconds the planner spent producing this plan.
   * Same bracket as `planningTokens`. See
   * `RunScore.generationDurationMs` for why the name is artifact-specific. */
  planningDurationMs?: number

  /** What producing this plan actually cost, in cents, priced at the rates
   * in force WHEN IT WAS AUDITED.
   *
   * Stamped rather than recomputed on read — see
   * `RunScore.generationCostCents` for why.
   *
   * Note this row carries the COST but not the model it was priced with:
   * the plan report resolves the planner's model from the run's
   * `AgentExecution`, and this field does not change that. The
   * model is threaded in from the orchestrator purely to price the write;
   * see `auditPlannerBatch`, which must NOT use the auditor's own model
   * for this.
   *
   * Optional; absent means the row predates this field, the planner's
   * model was unknown at audit time, the model had no rate card, or no
   * tokens were captured. All render "—". */
  planningCostCents?: number

  /** When the auditor wrote this score (not when the run started).
   * Eval-harness time series sorts on this descending. */
  createdAt: Date
}

const EvidenceSchema = new Schema<RunPlanScoreEvidence>(
  {
    requestSummary: { type: String, required: true },
    // Rows before audit schema v5 only. No default: a new row must not
    // gain an empty plan-wide evidence line.
    objectiveEvidence: { type: String },
  },
  { _id: false },
)

const PerTestEvidenceSchema = new Schema(
  {
    // Additive (schema v5): grounds the test's `objectiveCompletion`.
    objectiveEvidence: { type: String },
    representativeStep: { type: String, required: true },
    strongestExpect: { type: String, required: true },
    // Additive (schema v3): the fault the description names and the check
    // that catches it, or "none: <fault>". Absent on older rows.
    faultCheck: { type: String },
  },
  { _id: false },
)

const PerTestSchema = new Schema<RunPlanScoreTest>(
  {
    testName: { type: String, required: true },
    evidence: { type: PerTestEvidenceSchema, required: true },
    // Required by the auditor from schema v5, optional here for older rows.
    objectiveCompletion: { type: Number, min: 0, max: 4 },
    oracleQuality: { type: Number, required: true, min: 0, max: 4 },
    stepExecutability: { type: Number, required: true, min: 0, max: 4 },
    testCaseId: String,
    stepsFingerprint: String,
  },
  { _id: false },
)

const FlagCountsSchema = new Schema<RunPlanScoreFlagCounts>(
  {
    testWithNoExpects: { type: Number, required: true, default: 0 },
    outcomeStepMissingExpect: { type: Number, required: true, default: 0 },
    weakExpect: { type: Number, required: true, default: 0 },
    duplicateTestNames: { type: Number, required: true, default: 0 },
    missingFixtureForRole: { type: Number, required: true, default: 0 },
    // Optional, no default: a row saved before these were counted reads
    // as missing, not as zero disagreements. Listed here because the
    // schema drops fields it doesn't name.
    flaggedButModelCatches: { type: Number },
    modelMissesButNotFlagged: { type: Number },
    signInPageCheck: { type: Number },
  },
  { _id: false },
)

const RunPlanScoreSchema = new Schema<IRunPlanScore>(
  {
    _id: { type: String, required: true },

    // Compound indexes below cover query paths. Single-field indexes
    // on workspaceId / applicationId / variantId would pay write cost
    // without adding read benefit — same trade-off RunScore documents.
    runId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: String,

    evidence: { type: EvidenceSchema, required: true },

    // Rows before audit schema v5 only.
    objectiveCompletion: { type: Number, min: 0, max: 4 },

    pqi: { type: Number, required: true, min: 0, max: 100 },

    tests: { type: [PerTestSchema], required: true, default: [] },

    flags: { type: FlagCountsSchema, required: true, default: () => ({}) },

    schemaVersion: { type: Number, required: true, default: 1 },

    auditorExecutionId: String,

    // Per-artifact token capture. Optional — absent on plans
    // audited before the capture shipped. No schemaVersion bump:
    // tokens are not a scoring dimension.
    planningTokens: { type: ArtifactTokenUsageSchema },
    planningDurationMs: { type: Number },
    // Per-artifact cost at audit time — same optional,
    // no-schemaVersion-bump treatment as the two fields above.
    planningCostCents: { type: Number },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'runPlanScore' },
)

// One document per run — the plan-level audit lives at run-grain, not
// test-grain. A second write for the same runId is an upsert (the
// auditor is best-effort and a retry should overwrite the prior
// partial write).
RunPlanScoreSchema.index({ runId: 1 }, { unique: true })

// Time-series indexes. `workspaceId + createdAt` drives "PQI trend
// for my workspace" — the PQI dashboard's primary read path.
// Application + variant compounds drive scoped drill-downs via
// `scopedTrendIndex` (see indexHelpers.ts for why the helper exists
// and the sparse-vs-partial subtlety it codifies).
RunPlanScoreSchema.index({ workspaceId: 1, createdAt: -1 })
scopedTrendIndex(RunPlanScoreSchema, 'applicationId')
scopedTrendIndex(RunPlanScoreSchema, 'variantId')

let _model: Model<IRunPlanScore> | null = null

export function getRunPlanScoreModel(): Model<IRunPlanScore> {
  if (!_model) {
    _model = getBiConnection().model<IRunPlanScore>('RunPlanScore', RunPlanScoreSchema)
  }
  return _model
}
