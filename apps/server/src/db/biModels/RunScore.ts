/**
 * RunScore — per-(run, test) auditor result, written inline by the
 * auditor's per-script loop in `auditGeneratorBatch`.
 *
 * One document per test the auditor judges. The five TQI dimensions,
 * the composite, the evidence section, and the three anti-pattern
 * flags all live on the same document — the shape mirrors
 * `AuditTestResult` from `auditor/stages/generator.ts` verbatim so
 * the audit path can write the result it already constructed without
 * a translation layer.
 *
 * Replaces Phoenix annotations as the **canonical** source of
 * scores. Phoenix still receives a best-effort mirror via
 * `postScores` so the trace UI keeps showing scores at the span
 * level, but reads come from Mongo.
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in
 * the `ottotester_bi` database alongside `runMetrics` and
 * `modelPricing`. Callers go through `MetricsRepository`; they do
 * NOT import this model directly.
 *
 * Lazy registration: see `RunMetrics.ts` for the rationale.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { scopedTrendIndex } from './indexHelpers.js'
import { ArtifactTokenUsageSchema, type ArtifactTokenUsage } from './tokenUsage.js'

/** Per-test evidence — same six fields as the V&V-aligned schema
 * from `auditor/stages/generator.ts`. Stored verbatim so a
 * read of `runScore` reconstructs the auditor's full reasoning
 * trail without joining elsewhere. */
export interface RunScoreEvidence {
  actionPerformed: string
  strongestAssertion: string
  behaviorEvidence: string
  flakeEvidence: string
  locatorEvidence: string
  maintainabilityEvidence: string
}

/** Per-test anti-pattern flags from the deterministic pre-scan in
 * `scriptProcessing/antiPatterns.ts`. Stored as booleans on the score doc
 * because they're per-test attributes that influence the dimension
 * scoring (e.g., emptyAssertion forces assertionQuality to 0). The
 * Phoenix-side equivalent emitted these as separate 0/1 numeric
 * scores; the Mongo schema collapses them into one boolean trio for
 * dashboard convenience. */
export interface RunScoreAntiPatterns {
  emptyAssertion: boolean
  urlRegexOr: boolean
  silentSkipGuard: boolean
  /** `expect(page.locator('body')).toBeVisible()` or the same on `html`
   * / `:root`: a check that passes on any page that loads. Added after
   * the first three, so older rows have no value; the metrics
   * repository reads a missing one as false. */
  wholePageVisible: boolean
  /** A check that can't fail (`cantFail`), one whose failure is caught
   * (`caughtCheck`), and one on the sign-in page (`signInPageCheck`).
   * Added later, so older rows have no value; the metrics repository reads
   * a missing one as false. */
  cantFail: boolean
  caughtCheck: boolean
  signInPageCheck: boolean
  /** A yes-or-no check around the script's own function that can't say
   * what it saw (`yesNoCheck`). Added later still; read missing as false
   * the same way. */
  yesNoCheck: boolean
}

export interface IRunScore extends Document<string> {
  _id: string

  /** Identity / scope — denormalized at write time for filterable
   * BI queries. The eval-harness time-series view filters by
   * `(workspaceId, testName)` across runs; per-app and per-variant
   * trend views use `applicationId` / `variantId`. */
  runId: string
  workspaceId: string
  applicationId?: string
  variantId?: string

  /** Test name as the auditor saw it (matches what the generator
   * emitted in the script's `test('<name>', ...)` block). Combined
   * with `runId` this is the natural primary key — unique constraint
   * below enforces it. */
  testName: string

  /** Soft FK to the TestCase this score belongs to. Stamped
   * forward from the id the auditor already holds for its token lookup;
   * the `(runId, testName)` pair stays the natural key. Lets the per-test
   * Cost report join generation cost to a test by id, not the collision-
   * prone name match. Optional — absent on older rows, which the
   * report skips. */
  testCaseId?: string

  /** A fingerprint of the code this review judged
   * (`fingerprintScriptSource`). The Tests page shows the review only while
   * the script's code still has it. Absent on rows written before it
   * existed, which the Tests page shows as the last review, with nothing
   * to compare. */
  scriptFingerprint?: string
  /** Where the test sits in its script, from 0, by its `test('…')` call
   * (`testPositionIn`), so the Tests page lists a script's tests in their
   * order. Absent on rows written before it existed, or when the test's
   * call couldn't be found in the code. */
  testIndex?: number

  /** Auditor's evidence section. Six fields, all required. */
  evidence: RunScoreEvidence

  /** Five quality dimensions — 0–4 integers, same scale as the
   * `AuditTestResult` zod schema. */
  behaviorCorrectness: number
  assertionQuality: number
  flakeResistance: number
  locatorStrategy: number
  maintainability: number

  /** Composite TQI computed server-side via the weighted formula
   * (30/30/20/10/10). Persisted at write time rather than recomputed
   * on read so historical figures stay stable across formula
   * changes. 0–100 integer. */
  tqi: number

  /** Per-test anti-pattern flags from the deterministic pre-scan. */
  antiPatterns: RunScoreAntiPatterns

  /** Generator's model spec that produced this test's script.
   * Populated when available (model A vs B comparison
   * dashboards depend on this). Optional because older rows were
   * written before the auditor threaded the value through. */
  generatedByModel?: string

  /** LLM tokens the generator spent producing this test's script
   * — captured by snapshotting the run's TokenTracker around
   * the generator firing for this test case. Optional: rows audited
   * before per-artifact token capture shipped have no value, and the
   * report renders those as "—". Includes the cost of any
   * silent-done retries, which are genuinely part of producing the
   * script. */
  generationTokens?: ArtifactTokenUsage

  /** Wall-clock milliseconds the generator spent producing this test's
   * script — the same bracket `generationTokens` uses, so cost
   * and time describe the same work. Named for the artifact rather than
   * a bare `durationMs`: this system already records a per-agent run
   * duration and a per-test EXECUTION duration, and a generic name here
   * would read as either. Includes retries. Optional: rows audited
   * before duration capture shipped have no value and render as "—". */
  generationDurationMs?: number

  /** What producing this test's script actually cost, in cents, priced at
   * the rates in force WHEN IT WAS AUDITED.
   *
   * Stamped rather than recomputed, for the reason `ModelPricing` states
   * about the run rollup: a later price change must not rewrite history.
   * The quality report used to derive this on every read from the live
   * catalog, so a row was repriced at today's rates — and since model
   * prices generally fall, old work claimed to have been cheaper than it
   * was, which flattered its quality-per-dollar.
   *
   * Optional, and absent for three distinct reasons the report must not
   * conflate with zero: the row predates this field, the model had no
   * rate card at audit time, or no tokens were captured. All three render
   * as "—". */
  generationCostCents?: number

  /** Audit-schema version (matches `AUDIT_SCHEMA_VERSION` from the
   * generator stage). Tracks the dimension set / ranges / composite
   * formula — NOT the write destination. v2 is current.
   * Bumps move in lockstep with `AUDIT_SCHEMA_VERSION`. */
  schemaVersion: number

  /** Soft FK to the AgentExecution row for the auditor that produced
   * this audit. The audit's source-agent context (the generator
   * that produced the test the auditor scored) is found by `(runId,
   * agent='generator')` tuple lookup — no second FK needed. Optional
   * for older rows where the auditor didn't write an AgentExecution
   * row. */
  auditorExecutionId?: string

  /** When the auditor wrote this score (not when the run started).
   * Eval-harness time series sorts on this descending. */
  createdAt: Date
}

const EvidenceSchema = new Schema<RunScoreEvidence>(
  {
    actionPerformed: { type: String, required: true },
    strongestAssertion: { type: String, required: true },
    behaviorEvidence: { type: String, required: true },
    flakeEvidence: { type: String, required: true },
    locatorEvidence: { type: String, required: true },
    maintainabilityEvidence: { type: String, required: true },
  },
  { _id: false },
)

const AntiPatternsSchema = new Schema<RunScoreAntiPatterns>(
  {
    emptyAssertion: { type: Boolean, required: true, default: false },
    urlRegexOr: { type: Boolean, required: true, default: false },
    silentSkipGuard: { type: Boolean, required: true, default: false },
    wholePageVisible: { type: Boolean, required: true, default: false },
    cantFail: { type: Boolean, required: true, default: false },
    caughtCheck: { type: Boolean, required: true, default: false },
    signInPageCheck: { type: Boolean, required: true, default: false },
    yesNoCheck: { type: Boolean, required: true, default: false },
  },
  { _id: false },
)

const RunScoreSchema = new Schema<IRunScore>(
  {
    _id: { type: String, required: true },

    // No inline `index: true` on these — the compound indexes
    // below cover every query path: { runId, testName } serves bare
    // `runId` lookups via prefix, and the workspace / application /
    // variant compounds cover their respective scope queries.
    // Extra single-field indexes would pay write cost without
    // adding any read benefit.
    runId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: String,

    testName: { type: String, required: true },

    // Soft FK to TestCase. No dedicated index: the Cost report
    // groups by testCaseId only AFTER a scope+window match, so the
    // existing scope indexes serve; an index here would pay write cost
    // for a read path that never leads with testCaseId.
    testCaseId: String,
    scriptFingerprint: String,
    testIndex: Number,

    evidence: { type: EvidenceSchema, required: true },

    behaviorCorrectness: { type: Number, required: true, min: 0, max: 4 },
    assertionQuality: { type: Number, required: true, min: 0, max: 4 },
    flakeResistance: { type: Number, required: true, min: 0, max: 4 },
    locatorStrategy: { type: Number, required: true, min: 0, max: 4 },
    maintainability: { type: Number, required: true, min: 0, max: 4 },

    tqi: { type: Number, required: true, min: 0, max: 100 },

    antiPatterns: { type: AntiPatternsSchema, required: true, default: () => ({}) },

    generatedByModel: String,

    // Per-artifact token capture. Optional — absent on rows
    // audited before the capture shipped. No schemaVersion bump:
    // tokens are not a scoring dimension, and `generatedByModel` set the
    // precedent of adding an optional provenance field without bumping.
    generationTokens: { type: ArtifactTokenUsageSchema },

    // Per-artifact duration. Optional and no schemaVersion bump,
    // for the same reason as the token field above: it is a measurement
    // of the work, not a scoring dimension.
    generationDurationMs: { type: Number },

    // Per-artifact cost at audit time. Optional and no
    // schemaVersion bump, same reasoning as the two fields above: a
    // measurement of the work, not a scoring dimension.
    generationCostCents: { type: Number },

    schemaVersion: { type: Number, required: true, default: 2 },

    auditorExecutionId: String,

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'runScore' },
)

// Unique compound: one score per (run, test). The auditor's per-
// script loop processes scripts independently; if two scripts in the
// same run define `test('<same name>', ...)`, the unique constraint
// catches the conflict at write time (the second upsert wins, the
// first is lost — same as Phoenix's score-name overwrite behavior).
RunScoreSchema.index({ runId: 1, testName: 1 }, { unique: true })

// Eval-harness time series — "score history for test X in workspace W,
// newest first." The compound (workspaceId, testName, createdAt) is
// the load-bearing index for this query path.
RunScoreSchema.index({ workspaceId: 1, testName: 1, createdAt: -1 })

// Trend views — per-application / per-variant aggregations driven by
// the Slice C dashboards. `scopedTrendIndex` encapsulates the
// partialFilterExpression idiom (see indexHelpers.ts for the
// sparse-vs-partial subtlety on compound indexes).
scopedTrendIndex(RunScoreSchema, 'applicationId')
scopedTrendIndex(RunScoreSchema, 'variantId')

let _model: Model<IRunScore> | null = null

export function getRunScoreModel(): Model<IRunScore> {
  if (!_model) {
    _model = getBiConnection().model<IRunScore>('RunScore', RunScoreSchema)
  }
  return _model
}
