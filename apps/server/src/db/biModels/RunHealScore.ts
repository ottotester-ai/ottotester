/**
 * RunHealScore — per-(run, test) healer-stage audit result.
 *
 * One document per healed test the auditor judges, keyed `(runId,
 * testName)` — the same grain as `RunScore`. A test healed several
 * times in one run gets ONE HQI: the judge diffs the test as it
 * entered this run's healer against the healer's final output, so
 * cumulative erosion across all of the run's heal attempts lands in
 * one end-to-end score (see ADR 0014 §"Healer stage").
 *
 * The five HQI dimensions, the composite, the evidence section, the
 * deterministic delta-flags, and the heal provenance all live on the
 * same document — the shape mirrors the auditor's healer-stage result
 * verbatim so the audit path (slices 2/3) can write the result it
 * already constructed without a translation layer.
 *
 * Replaces Phoenix annotations as the **canonical** source of healer-
 * stage scores; Phoenix still receives a best-effort mirror via
 * `postScores` so the trace UI keeps showing scores at the span level,
 * but reads come from Mongo.
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in the
 * `ottotester_bi` database alongside `runMetrics`, `runScore`, and
 * `runPlanScore`. Callers go through `MetricsRepository`; they do NOT
 * import this model directly.
 *
 * Lazy registration: matches the RunScore + RunPlanScore pattern — the
 * model isn't materialized until first access, so tests that don't
 * touch the BI store don't pay the connection cost.
 *
 * Shape parallel to but distinct from RunScore: the healer audit
 * dimension set (intentPreservation / repairCorrectness /
 * oraclePreservation / patchMinimality — consolidated to 4)
 * does not overlap with the generator audit dimension set. Two clean
 * collections beat one wide nullable schema — same reasoning as the
 * RunScore / RunPlanScore split.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { scopedTrendIndex } from './indexHelpers.js'
import { ArtifactTokenUsageSchema, type ArtifactTokenUsage } from './tokenUsage.js'

/** Per-test healer-stage evidence (four dimensions) — five
 * required string fields (one context + four dimension-grounding) plus
 * the optional post-heal-failure diagnosis. The judge emits this BEFORE
 * assigning any score (ADR 0014 principle 2); stored verbatim so a read
 * of `runHealScore` reconstructs the auditor's full reasoning trail
 * without joining elsewhere. `failureContext` is context (the failure
 * the heal responds to); `repairEvidence` / `intentEvidence` /
 * `oracleEvidence` / `patchEvidence` each ground one scored dimension —
 * see the ADR's healer-stage rubric. */
export interface RunHealScoreEvidence {
  /** Context — the failure the heal responds to. */
  failureContext: string
  /** Grounds `repairCorrectness` — the manner of the fix
   * (addressed the cause vs masked it); replaces `robustnessEvidence`. */
  repairEvidence: string
  intentEvidence: string
  oracleEvidence: string
  patchEvidence: string
  /** Diagnosis of the post-heal re-run failure — the actual
   * error and its likely cause — written when the heal's verification
   * re-run FAILED. Null when the re-run passed (no new failure to
   * diagnose). Not a scored dimension: a forensic field that explains
   * *why* a failed heal stayed broken, which the `repairCorrectness`
   * score (pre-scan-capped to 0 in that case) does not convey on its
   * own. Optional on the type — older rows have no value. */
  postHealFailureDiagnosis?: string | null
}

/** Deterministic delta-scan facts from the healer-stage pre-scan
 * (ADR 0014 §"Pre-scan" for the healer). The script content checks run
 * against BOTH the original and the healed source; each `introduced*`
 * flag is true when some test holds more of its pattern in the healed
 * script than in the original, counted test by test (schema v3; before
 * that, when the pattern was in the healed script and nowhere in the
 * original). They stay booleans. The remaining facts are heal-
 * specific: whether the test was removed/skipped, the assertion-count
 * delta, and the re-execution pass/fail result. Stored on the score
 * doc because they cap dimension scores (and the composite) — see the
 * ADR's healer caps. */
export interface RunHealScoreDeltaFlags {
  introducedEmptyAssertion: boolean
  introducedUrlRegexOr: boolean
  introducedSilentSkipGuard: boolean
  /** The heal added a whole-page visible check to a test.
   * Added after the first three, so older rows have no value; the
   * metrics repository reads a missing one as false. */
  introducedWholePageVisible: boolean
  /** The heal added a check that can't fail, one whose failure is caught,
   * or one on the sign-in page. Added later, so older rows have no value;
   * the metrics repository reads a missing one as false. */
  introducedCantFail: boolean
  introducedCaughtCheck: boolean
  introducedSignInPageCheck: boolean
  /** The heal added a yes-or-no check around the script's own function
   * that can't say what it saw. Added later still; read missing as false
   * the same way. */
  introducedYesNoCheck: boolean
  testRemovedOrSkipped: boolean
  assertionCountDelta: number
  healedTestPassed: boolean
  /** Oracle-conformance result — the deterministic
   * complement to the LLM judge's `oraclePreservation` dimension. Lists
   * the plan-declared typed-assertion *kinds* that have NO corresponding
   * Playwright matcher in the healed script: a heal that dropped a
   * planned check. The kind→matcher mapping is approximate, so this caps
   * `oraclePreservation` low rather than hard-rejecting the heal. Absent
   * (undefined) when there was no plan, or the plan carried only
   * unmappable `freeform` clauses — a plan-less or older test is never
   * penalized. */
  oracleConformance?: OracleConformanceResult

  /** Upstream-edit heuristic — did the heal's earliest change
   * land ABOVE the recorded failing line? Supporting evidence for the
   * judge's `repairCorrectness` scoring (upstream-cause vs downstream-
   * symptom), NOT a cap and NOT a verdict. Explicitly a HEURISTIC: a
   * correct heal can fix a shared helper / page object / locator utility
   * that lives above OR below the failing line, and a bad heal can touch
   * an unrelated earlier line — so the judge weighs it alongside the
   * trace neighborhood, never trusts it alone. Absent (undefined) when
   * the failing line was not reported (nothing to measure against). */
  upstreamEdit?: UpstreamEditResult
}

/** Result of the deterministic upstream-edit heuristic.
 * Measures where the heal's FIRST divergence from the pre-heal source
 * sits relative to the recorded failing line — the cheapest structural
 * signal for "did the heal reach upstream of the symptom?" It is a
 * heuristic, not proof (see `RunHealScoreDeltaFlags.upstreamEdit`); the
 * raw line numbers are carried so a reviewer can judge it themselves. */
export interface UpstreamEditResult {
  /** 1-indexed failing line (in the pre-heal source) the edit position
   * was measured against — the line the failure was reported on. */
  failingLine: number
  /** 1-indexed line of the heal's FIRST divergence from the pre-heal
   * source, in pre-heal coordinates (the common-prefix boundary). 0 when
   * the healed source is byte-identical to the pre-heal source (no edit
   * — defensive; a real heal always changes something). */
  firstEditedLine: number
  /** `firstEditedLine < failingLine` — the heal's earliest change is
   * ABOVE the recorded failing line, i.e. it reached upstream of the
   * symptom. HEURISTIC (see the field docs above). */
  editedAboveFailingLine: boolean
}

/** Result of the deterministic oracle-conformance check.
 * Produced only when the audited test has a plan with at least one
 * MAPPABLE typed-assertion kind (`freeform` is unmappable and excluded).
 * `missingKinds` lists every plan-declared mappable kind whose Playwright
 * matcher family is absent from the healed script — empty when every
 * planned kind is still represented (a conformant heal). */
export interface OracleConformanceResult {
  /** Plan-declared mappable assertion kinds with no corresponding
   * matcher in the healed script, and the words of each planned check that
   * had a step of its own and lost it. Empty iff the heal is conformant. */
  missingKinds: string[]
  /** The full set of mappable kinds the plan declared — the universe
   * `missingKinds` is a subset of. Carried for evidence rendering so a
   * reviewer sees "2 of 3 planned kinds present" without re-deriving. */
  checkedKinds: string[]
}

export interface IRunHealScore extends Document<string> {
  _id: string

  /** Identity / scope — denormalized at write time for filterable BI
   * queries. Same shape as RunScore so cross-stage queries (e.g. "HQI
   * trend for workspace X") can use a shared filter cake. */
  runId: string
  workspaceId: string
  applicationId?: string
  variantId?: string

  /** Test name as the auditor saw it (matches what the generator
   * emitted in the script's `test('<name>', ...)` block). Combined
   * with `runId` this is the natural primary key — unique constraint
   * below enforces it. */
  testName: string

  /** Soft FK to the TestCase this heal-score belongs to. Stamped
   * forward from the id the healer audit already holds (the hint-adoption
   * stage reads the same value); the `(runId, testName)` pair stays the
   * natural key. Lets the per-test Cost report join heal cost to a test
   * by id, not the collision-prone name match. Optional — absent on
   * older rows, which the report skips. */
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
  /** The heal audit's own `originalSource`: the code as it was before this
   * run's repair, masked when it was saved. The Tests page shows the lines
   * the repair changed from it, so the diff is the change this review
   * judged, across retries and test blocks. */
  sourceBeforeHeal?: string

  /** Auditor's evidence section — five required string fields (one
   * context + four dimension-grounding) plus an optional
   * `postHealFailureDiagnosis` (set only when the re-run failed). */
  evidence: RunHealScoreEvidence

  /** Four HQI dimensions — 0–4 integers. `intentPreservation` is
   * the validation dimension; the other three are verification. */
  intentPreservation: number
  repairCorrectness: number
  oraclePreservation: number
  patchMinimality: number

  /** Composite HQI computed server-side via the fixed integer-weighted
   * formula (no N/A reweighting — no nullable dimension remains)
   * plus the oraclePreservation composite cap. Persisted at write time
   * rather than recomputed on read so historical figures stay stable
   * across formula changes. 0–100 integer. */
  hqi: number

  /** Deterministic delta-scan flags from the healer-stage pre-scan. */
  deltaFlags: RunHealScoreDeltaFlags

  /** Healer's model spec that produced this heal (e.g.
   * `anthropic:claude-3-5-sonnet-20241022`). Populated when available;
   * optional because older rows have no value. Named
   * `healedByModel` — same convention as RunScore.generatedByModel. */
  healedByModel?: string

  /** LLM tokens the healer spent producing this test's heal —
   * captured by snapshotting the run's TokenTracker around the healer
   * firing. Optional: rows audited before per-artifact token capture
   * shipped have no value, and the report renders those as "—".
   * Reuses the single `ArtifactTokenUsage` type RunScore and
   * RunPlanScore embed so the three collections cannot drift. */
  healingTokens?: ArtifactTokenUsage

  /** Wall-clock milliseconds spent healing this test — the SUM
   * across every attempt the run made on it, matching how `healingTokens`
   * is already summed. This row is one healed test end-to-end, not one
   * attempt, so a per-attempt figure would have nowhere to live. */
  healingDurationMs?: number

  /** What healing this test actually cost, in cents, priced at the rates
   * in force WHEN IT WAS AUDITED. Summed across every attempt,
   * matching how `healingTokens` is summed.
   *
   * Stamped rather than recomputed on read: the quality report used to
   * reprice old rows at today's catalog rates, and prices generally fall,
   * so historical heals claimed to be cheaper than they were. See
   * `RunScore.generationCostCents` for the full reasoning.
   *
   * Optional; absent means the row predates this field, the model had no
   * rate card at audit time, or no tokens were captured. All render "—". */
  healingCostCents?: number

  /** Soft FK to the AgentExecution row for the auditor that produced
   * this audit. The audit's source-agent context (the healer
   * that produced the heal the auditor scored) is found by `(runId,
   * agent='healer')` tuple lookup — no second FK needed. Optional for
   * older rows where the auditor didn't write an AgentExecution
   * row. */
  auditorExecutionId?: string

  /** Audit-schema version. Tracks the dimension set / ranges /
   * composite formula — NOT the write destination. v1 = the original
   * set; v2 = the 4-dimension consolidation (`robustnessImprovement` removed). */
  schemaVersion: number

  /** When the auditor wrote this score (not when the run started).
   * Eval-harness time series sorts on this descending. */
  createdAt: Date
}

const EvidenceSchema = new Schema<RunHealScoreEvidence>(
  {
    failureContext: { type: String, required: true },
    // Required on new writes; `default: ''` so reads of older rows
    // (which carried `robustnessEvidence`, no `repairEvidence`) don't
    // surface undefined on hydrated reads. Repository reads use `.lean()`,
    // so the reader coalesces.
    repairEvidence: { type: String, required: true, default: '' },
    intentEvidence: { type: String, required: true },
    oracleEvidence: { type: String, required: true },
    patchEvidence: { type: String, required: true },
    // Post-heal re-run diagnosis. Not `required` — the judge
    // emits null when the re-run passed, and older rows have no
    // value at all. `default: null` keeps a passed-re-run heal's row
    // explicit about "no new failure" rather than leaving the field
    // absent. No schemaVersion bump: it is forensic context, not a
    // scoring dimension — same precedent as `healingTokens`.
    postHealFailureDiagnosis: { type: String, default: null },
  },
  { _id: false },
)

/** Oracle-conformance subdoc. Optional on the parent —
 * absent for a plan-less / older / all-`freeform` heal where no
 * conformance check ran. No schemaVersion bump: it is a deterministic
 * pre-scan fact, not a new scoring dimension — same precedent as the
 * `introduced*` flags and `assertionCountDelta`. */
const OracleConformanceSchema = new Schema<OracleConformanceResult>(
  {
    missingKinds: { type: [String], required: true, default: [] },
    checkedKinds: { type: [String], required: true, default: [] },
  },
  { _id: false },
)

/** Upstream-edit heuristic subdoc. Optional on the parent —
 * absent when the failure carried no line number (nothing to measure
 * the edit position against). No schemaVersion bump: it is a
 * deterministic pre-scan fact used as supporting evidence, not a new
 * scoring dimension — same precedent as the `introduced*` flags and
 * `oracleConformance`. */
const UpstreamEditSchema = new Schema<UpstreamEditResult>(
  {
    failingLine: { type: Number, required: true },
    firstEditedLine: { type: Number, required: true },
    editedAboveFailingLine: { type: Boolean, required: true },
  },
  { _id: false },
)

const DeltaFlagsSchema = new Schema<RunHealScoreDeltaFlags>(
  {
    introducedEmptyAssertion: { type: Boolean, required: true, default: false },
    introducedUrlRegexOr: { type: Boolean, required: true, default: false },
    introducedSilentSkipGuard: { type: Boolean, required: true, default: false },
    introducedWholePageVisible: { type: Boolean, required: true, default: false },
    introducedCantFail: { type: Boolean, required: true, default: false },
    introducedCaughtCheck: { type: Boolean, required: true, default: false },
    introducedSignInPageCheck: { type: Boolean, required: true, default: false },
    introducedYesNoCheck: { type: Boolean, required: true, default: false },
    testRemovedOrSkipped: { type: Boolean, required: true, default: false },
    assertionCountDelta: { type: Number, required: true, default: 0 },
    healedTestPassed: { type: Boolean, required: true, default: false },
    // Optional: only present when a conformance check actually ran (the
    // heal had a plan with at least one mappable kind). A plan-less heal
    // leaves this absent, NOT an empty result — "no check" and "checked,
    // nothing missing" are distinct and the report should tell them apart.
    oracleConformance: { type: OracleConformanceSchema, required: false },
    // Optional: only present when the failure carried a line number.
    // Absent means "not measured," distinct from a measured
    // `editedAboveFailingLine: false`.
    upstreamEdit: { type: UpstreamEditSchema, required: false },
  },
  { _id: false },
)

const RunHealScoreSchema = new Schema<IRunHealScore>(
  {
    _id: { type: String, required: true },

    // No inline `index: true` on these — the compound indexes below
    // cover every query path: { runId, testName } serves bare `runId`
    // lookups via prefix, and the workspace / application / variant
    // compounds cover their respective scope queries. Extra single-
    // field indexes would pay write cost without adding read benefit.
    runId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: String,

    testName: { type: String, required: true },

    // Soft FK to TestCase. No dedicated index, same reasoning as
    // RunScore: the Cost report groups by testCaseId after a scope+window
    // match, so the existing scope indexes serve.
    testCaseId: String,
    scriptFingerprint: String,
    testIndex: Number,
    sourceBeforeHeal: String,

    evidence: { type: EvidenceSchema, required: true },

    intentPreservation: { type: Number, required: true, min: 0, max: 4 },
    repairCorrectness: { type: Number, required: true, min: 0, max: 4 },
    oraclePreservation: { type: Number, required: true, min: 0, max: 4 },
    patchMinimality: { type: Number, required: true, min: 0, max: 4 },

    hqi: { type: Number, required: true, min: 0, max: 100 },

    deltaFlags: { type: DeltaFlagsSchema, required: true, default: () => ({}) },

    healedByModel: String,

    // Per-artifact token capture. Optional — absent on rows
    // audited before the capture shipped. No schemaVersion bump:
    // tokens are not a scoring dimension — same precedent as
    // RunScore.generationTokens / RunPlanScore.planningTokens.
    healingTokens: { type: ArtifactTokenUsageSchema },
    healingDurationMs: { type: Number },
    // Per-artifact cost at audit time — same optional,
    // no-schemaVersion-bump treatment as the two fields above.
    healingCostCents: { type: Number },

    auditorExecutionId: String,

    schemaVersion: { type: Number, required: true, default: 1 },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'runHealScore' },
)

// Unique compound: one score per (run, test). A test healed several
// times in one run still gets ONE document — the auditor diffs the
// test end-to-end and writes a single HQI. A retry of the audit on
// the same run is an upsert (last writer wins — matches the RunScore +
// Phoenix score-name-overwrite semantics).
RunHealScoreSchema.index({ runId: 1, testName: 1 }, { unique: true })

// Eval-harness time series — "heal-score history for test X in
// workspace W, newest first." Same load-bearing compound as RunScore.
RunHealScoreSchema.index({ workspaceId: 1, testName: 1, createdAt: -1 })

// Trend views — per-application / per-variant aggregations. The
// `scopedTrendIndex` helper encapsulates the partialFilterExpression
// idiom (see indexHelpers.ts for the sparse-vs-partial subtlety on
// compound indexes).
scopedTrendIndex(RunHealScoreSchema, 'applicationId')
scopedTrendIndex(RunHealScoreSchema, 'variantId')

let _model: Model<IRunHealScore> | null = null

export function getRunHealScoreModel(): Model<IRunHealScore> {
  if (!_model) {
    _model = getBiConnection().model<IRunHealScore>('RunHealScore', RunHealScoreSchema)
  }
  return _model
}
