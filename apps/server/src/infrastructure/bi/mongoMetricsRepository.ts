/**
 * Mongo-backed `MetricsRepository` implementation.
 *
 * Owns the only references to `biModels/RunMetrics` and
 * `biModels/ModelPricing` outside the model files themselves. All
 * other callers (the materialization helper, the sync script, future
 * route handlers and dashboards) talk to this module's interface.
 *
 * Singleton via `getMetricsRepository()` — the module-level repo
 * instance is built on first access and reused thereafter. The
 * Mongoose models it depends on are themselves lazy
 * (`getRunMetricsModel()` / `getModelPricingModel()`), so this
 * module-load order is safe: importing this file before
 * `connectBiDB()` is fine — model registration only fires when a
 * repo method actually runs.
 */
import {
  getRunMetricsModel,
  type IRunMetrics,
  type RunMetricsLateCharge,
} from '@server/db/biModels/RunMetrics.js'
import {
  getModelPricingModel,
  type IModelPricing,
} from '@server/db/biModels/ModelPricing.js'
import {
  getRunScoreModel,
  type IRunScore,
} from '@server/db/biModels/RunScore.js'
import {
  getRunPlanScoreModel,
  type IRunPlanScore,
  type RunPlanScoreTest,
} from '@server/db/biModels/RunPlanScore.js'
import {
  getRunHealScoreModel,
  type IRunHealScore,
} from '@server/db/biModels/RunHealScore.js'
import {
  getCandidateScoreModel,
  type ICandidateScore,
} from '@server/db/biModels/CandidateScore.js'
import {
  getAgentExecutionModel,
  type IAgentExecution,
} from '@server/db/biModels/AgentExecution.js'
import { randomUUID } from 'node:crypto'
import { isExcludedOrigin, originOf, EXCLUDED_COUNTRIES } from './modelVendorOrigin.js'
import { isOriginPolicyActive } from './originPolicyConfig.js'
import type { CatalogSourceId } from '@server/db/biModels/ModelPricing.js'
import {
  getSupplierListingModel,
  type ISupplierListing,
  type SupplierListingOutcome,
} from '@server/db/biModels/SupplierListing.js'

/**
 * Internal sentinel: the policy blocked an insert.
 *
 * Thrown so the blocked case rejoins the existing duplicate-key fall-through
 * into the conditional-update arm, rather than duplicating that control flow.
 * Never escapes this module.
 */
class OriginPolicyInsertBlocked extends Error {}

/** How many model names the boot purge names in its log line. */
const PURGE_SAMPLE_SIZE = 10

/** What one boot purge removed, split by why. The two reasons are
 * reported separately because they call for different follow-up: a designated
 * country is the policy working, while an unplaceable maker may mean the alias
 * map is behind and a legitimate model is being kept out. */
export interface ExcludedOriginPurgeResult {
  removedExcludedCountry: number
  removedUnknownOrigin: number
  /** Up to `PURGE_SAMPLE_SIZE` model names, so an operator can see what went
   * without the log carrying every id. */
  sample: string[]
}

/** Coerce a composite quality index (PQI / TQI / HQI) to a finite
 * integer in [0,100] before persistence. A non-finite composite throws
 * a Mongoose Number CastError on the write, and — because the auditor
 * write is best-effort and its caller swallows the throw — that would
 * silently DROP the entire audit row (a judge that omits a score
 * field makes the upstream composite math produce NaN). Clamp instead of
 * throw, and log loudly so a regression in the composite math surfaces
 * rather than vanishing. Defense in depth — the composite functions are
 * themselves finite-guarded; this is the last line before Mongo.
 * Exported for unit testing. */
export function sanitizeCompositeScore(value: number, label: string): number {
  if (Number.isFinite(value)) return Math.max(0, Math.min(100, Math.round(value)))
  console.error(
    `[bi] non-finite ${label} (${String(value)}) clamped to 0 before persistence — upstream composite produced a bad value`,
  )
  return 0
}

/** True for an auditor dimension score that can be saved: a whole number
 * from 0 to 4. `runJudge` returns the model's answer even when it failed
 * validation, so a score can be missing or invalid here. Such a score was
 * once saved as 0, which reads as a real, very low score (a judge once
 * nested its scores inside `evidence`, and a review it scored 3 was saved
 * as 0). The audit stages skip those reviews with their own check; this
 * one is the last layer before Mongo, since infrastructure can't import
 * the auditor's. It also keeps NaN out of the analytics sums
 * (`oqSum += t.oracleQuality`). Exported for unit testing. */
export function isStorableScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4
}

/** True for a composite (TQI, PQI, HQI, CQI) that can be saved: a finite
 * number from 0 to 100. A suggestion with an unreadable CQI is saved as
 * not graded, like one with unreadable scores. */
export function isStorableComposite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

/** Thrown when a review reaches a write with a score that can't be saved.
 * The message names the field, never the value. */
export class UnreadableScoreError extends Error {}

/** The score itself, or a refusal to save the review. */
function storableScore(value: unknown, field: string): number {
  if (!isStorableScore(value)) throw new UnreadableScoreError(`[bi] unreadable ${field} score; the review is not saved`)
  return value
}

/** The five scores a script review row carries. */
const RUN_SCORE_FIELDS = ['behaviorCorrectness', 'assertionQuality', 'flakeResistance', 'locatorStrategy', 'maintainability'] as const

// No persisted dimension is nullable: the planner's `instructionAdherence`
// and the healer's `robustnessImprovement`, the last N/A-able ones, were
// folded away. Add a nullable check (and its test) if a future rubric
// brings one back.

/** Input shape for `writeRunMetrics`. Same as `IRunMetrics` minus
 * the fields the repo fills in itself (`_id`, `createdAt`, `costRevision`),
 * and minus `lateCharges`, which only `addRunMetricsLateCharge` writes.
 * Leaving it out of the `$set` is what keeps a rewrite from erasing it. */
export type RunMetricsInput = Omit<
  IRunMetrics,
  '_id' | 'createdAt' | 'lateCharges' | 'costRevision' | keyof import('mongoose').Document
>

/** The cost fields a late charge changes, as the caller's fold returns
 * them. Everything else on the doc is left as it was. */
export type RunMetricsCostFields = Pick<
  IRunMetrics,
  'byAgent' | 'byModel' | 'totalCostCents' | 'modelSpecs' | 'runAgents'
>

/** What became of one late charge. `already`: this call id was added
 * before. `missing`: the run has no `RunMetrics`. `contended`: other
 * cost writes kept landing first, and the caller should try again later. */
export type LateChargeOutcome = 'added' | 'already' | 'missing' | 'contended'

/** How many times to re-read and re-fold when another write of the same
 * run's cost lands in between. Two or three at once is the realistic worst. */
const COST_WRITE_TRIES = 5

/** The filter clause that matches a doc still at the cost revision we read.
 * Absent and 0 both mean "never written with a revision". */
function atCostRevision(revision: number): number | { $in: (number | null)[] } {
  return revision === 0 ? { $in: [null, 0] } : revision
}

/** Recognize the driver's duplicate-key error, which is how a guarded
 * upsert reports that the doc exists at a newer revision than we read. */
function isDuplicateKey(err: unknown): boolean {
  const e = err as { code?: number; cause?: { code?: number } } | null
  return e?.code === 11000 || e?.cause?.code === 11000
}

/** Input shape for `writeRunScore`. Same as `IRunScore` minus the
 * fields the repo fills in itself. Identity (`runId` + `testName`)
 * is required for the upsert match. */
export type RunScoreInput = Omit<IRunScore, '_id' | 'createdAt' | keyof import('mongoose').Document>

/** Input shape for `writeRunPlanScore`. Same as
 * `IRunPlanScore` minus the fields the repo fills in itself. Identity
 * (`runId`) is required for the upsert match. */
export type RunPlanScoreInput = Omit<IRunPlanScore, '_id' | 'createdAt' | 'objectiveCompletion' | 'tests' | keyof import('mongoose').Document> & (
  | {
      /** A review scores the objective per test (audit schema v5). */
      tests: Array<RunPlanScoreTest & { objectiveCompletion: number }>
      planWideObjective?: undefined
    }
  | {
      /** An answer the judge gave in the older shape, from instructions an
       * admin edited before the objective was per test: one score for the
       * whole plan and its words, saved at the top as older reviews have
       * them, and none on its tests. */
      planWideObjective: { score: number; evidence?: string }
      tests: RunPlanScoreTest[]
    }
)

/** The first audit schema version that scores `objectiveCompletion` per
 * test. Mirrors `AUDITOR_PLANNER_SCHEMA_VERSION` in the planner stage,
 * which this layer can't import. */
const PER_TEST_OBJECTIVE_SINCE = 5

type PlanObjectiveShape = { schemaVersion?: number; objectiveCompletion?: unknown; evidence?: { objectiveEvidence?: unknown } }
type TestObjectiveShape = { objectiveCompletion?: unknown; evidence?: { objectiveEvidence?: unknown } }

const finiteOrUndefined = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const textOrUndefined = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

/** Whether a plan review scored "Covers test objective" per test. Older
 * rows scored it once for the whole plan. */
export function scoresObjectivePerTest(plan: PlanObjectiveShape): boolean {
  return (plan.schemaVersion ?? 0) >= PER_TEST_OBJECTIVE_SINCE
}

/**
 * One test's "Covers test objective" score and its words, for a reader
 * that shows a row per test (the plan report, its CSV). On a row scored
 * per test it is the test's own; on an older row it is the plan's one
 * score, which every test of that plan repeats. Every reader goes
 * through this, so they all fall back the same way.
 */
export function planObjectiveOf(plan: PlanObjectiveShape, test: TestObjectiveShape | undefined): { score?: number; evidence?: string; planWide: boolean } {
  const perTest = scoresObjectivePerTest(plan)
  const source = perTest ? test : plan
  const score = finiteOrUndefined(source?.objectiveCompletion)
  const evidence = textOrUndefined(source?.evidence?.objectiveEvidence)
  return { ...(score !== undefined ? { score } : {}), ...(evidence !== undefined ? { evidence } : {}), planWide: !perTest }
}

/**
 * The "Covers test objective" samples a plan review adds to an average:
 * one per test on a row scored per test, and the plan's one score on an
 * older row, so each counts the way it was scored. A per-test plan with
 * no tests adds none. Unreadable values are left out.
 */
export function planObjectiveSamples(plan: PlanObjectiveShape & { tests?: TestObjectiveShape[] }): number[] {
  const values = scoresObjectivePerTest(plan)
    ? (plan.tests ?? []).map(t => t.objectiveCompletion)
    : [plan.objectiveCompletion]
  return values.flatMap(v => (finiteOrUndefined(v) !== undefined ? [v as number] : []))
}

/** Input shape for `writeRunHealScore`. Same as `IRunHealScore`
 * minus the fields the repo fills in itself. Identity (`runId` +
 * `testName`) is required for the upsert match. */
export type RunHealScoreInput = Omit<IRunHealScore, '_id' | 'createdAt' | keyof import('mongoose').Document>

/**
 * A test's newest review of its script: one run's rows from one audit, the
 * generator's (`written`) or the heal audit's (`repair`). A row per test
 * block of the script.
 */
export type ScriptReviewGroup =
  | { source: 'written'; runId: string; createdAt: Date; rows: IRunScore[] }
  | { source: 'repair'; runId: string; createdAt: Date; rows: IRunHealScore[] }

/** A test's newest review of its plan: its row in one run's plan score. */
export interface PlanReviewRow {
  runId: string
  createdAt: Date
  /** The test's own row. Its `objectiveCompletion` is present on rows
   * from audit schema v5 on. Older rows scored that once for the whole
   * plan, which the Tests page doesn't show. */
  row: RunPlanScoreTest
}

/** What `findReviewsForTests` reads for each test, by `testCaseId`. */
export interface TestReviews {
  script?: ScriptReviewGroup
  plan?: PlanReviewRow
}

/** Input shape for `writeCandidateScores`. Same as
 * `ICandidateScore` minus the fields the repo fills in itself. Identity
 * (`proposalId` + `candidateOrdinal` + `pass`) is required for the upsert
 * match. */
export type CandidateScoreInput = Omit<ICandidateScore, '_id' | 'createdAt' | keyof import('mongoose').Document>

/** Input shape for `writeAgentExecution`. Same as
 * `IAgentExecution` minus the fields the repo fills in itself.
 * Identity (`runId + agent + stage`) is required for the upsert match. */
export type AgentExecutionInput = Omit<IAgentExecution, '_id' | 'createdAt' | keyof import('mongoose').Document>

/** Input shape for `upsertModelPricing`. The repo fills in `_id`,
 * `createdAt`, and `updatedAt`.
 *
 * The provenance / discovery fields are optional. The LiteLLM
 * seeder/refresh passes `_source: 'litellm'`; the OpenRouter refresh
 * passes `_source: 'openrouter'`; the discovery helper passes
 * `_source: 'discovery'`. Nothing writes `'override'` any more;
 * the route that did is gone. The refresh upsert's conditional update is
 * gated on this `_source` so each source only updates its own rows (see
 * `refreshModelPricingFromUpstream`). */
export interface ModelPricingUpsert {
  namePattern: string
  provider: string | null
  inputCentsPer1M: number
  outputCentsPer1M: number
  cacheWriteCentsPer1M?: number
  cacheReadCentsPer1M?: number
  effectiveFrom?: Date
  _source?: CatalogSourceId | 'discovery'
  _unpriced?: boolean
  discoveredAt?: Date
  discoveredSource?: string
  /** Model image-input capability, populated by the sync. Not
   * settable by hand: the route that allowed it is gone. */
  imageInput?: boolean
  /** Derived-Frontier inputs, populated by the sync alongside
   * `imageInput`. Not admin-editable. */
  reasoning?: boolean
  deprecationDate?: string
  maxInputTokens?: number
  /** Tool-calling and related capabilities, populated by both syncs.
   * Tri-state: leave undefined when the upstream was silent — a fabricated
   * `false` would read as "known unsupported" and the agent capability gate
   * blocks on exactly that. `toolCallingOverride` is
   * NOT here on purpose: an operator override is written by its own path
   * (`setModelPricingCapabilityOverride`) so it can never be confused with a
   * sync-supplied value. */
  toolCallingUpstream?: boolean
  structuredOutputUpstream?: boolean
  /** OpenRouter-only listing date. See `IModelPricing.listedAt`. */
  listedAt?: Date
  reasoningEffortReducibleUpstream?: boolean
  /** Set ONLY by the authoritative live LiteLLM refresh (never by the
   * boot seeder). When true, the refresh UNSETS any capability field the
   * upstream omits, so a value the provider dropped can't linger and, e.g.,
   * keep a model wrongly in Frontier via a stale `maxInputTokens`. The seeder
   * writes the capabilities its file carries and never unsets one. */
  _authoritativeCapabilities?: boolean
}

/** Input shape for `ensureModelPriced` placeholder upserts.
 * Smaller surface than `ModelPricingUpsert` because the rates are
 * always 0 and the source is always `'discovery'`. */
export interface ModelPricingDiscoveryInput {
  namePattern: string
  provider: string | null
  discoveredSource: string
}

/** A retired row, reduced to what an operator-facing screen needs. */
export interface RetiredModelSummary {
  namePattern: string
  reason: 'delisted' | 'noFixedPrice'
  retiredAt: Date
}

/** Which models to retire and which to bring back, in one pass.
 *
 * Both arms in one call because a single reconcile decides both, and doing
 * them as two round trips would leave a window where a model is neither. */
export interface ModelPricingRetirementInput {
  /** `namePattern`s to stamp retired, with the reason to record. */
  retire: ReadonlyArray<{ namePattern: string; reason: 'delisted' | 'noFixedPrice' }>
  /** `namePattern`s to un-retire — a model that reappeared upstream with a
   * usable price. Clears the retirement stamp and the miss counter. */
  restore: readonly string[]
  when: Date
}

/** The capabilities an operator may correct by hand.
 *
 * An allowlist, not a string, because the value becomes a `$set` path. It
 * is the type seam behind the route's own check: two layers, so a bad key
 * has to get past both to reach Mongo.
 *
 * `imageInput` joined `toolCalling` later. The price edit used to carry
 * the vision flag as a passenger, and removing that edit would otherwise
 * have removed the only way to correct a model the catalog describes
 * wrongly. */
export type OverridableCapability = 'toolCalling' | 'imageInput'

/** Which rows one refresh pass saw upstream. */
export interface ModelPricingCheckedInput {
  /** Every `namePattern` upstream listed this pass, priced or not. */
  namePatterns: readonly string[]
  /** The source that did the looking. Only its own rows are stamped. */
  source: CatalogSourceId
  when: Date
}

/** A supplier prefix as a Mongo regex. Prefixes are supplier ids plus a
 * colon, so the shape is checked rather than escaped: anything else is a
 * programming error, and refusing it beats matching the wrong rows. */
function prefixPattern(prefix: string): string {
  if (!/^[a-z]+:$/.test(prefix)) throw new Error(`not a supplier prefix: ${prefix}`)
  return `^${prefix}`
}

/** One supplier's complete model list, as listed to this install. */
export interface ModelPricingListedInput {
  /** The name prefix the supplier's rows carry, e.g. `openai:`. Only rows
   * under it are stamped or cleared. */
  prefix: string
  /** Every `namePattern` the supplier listed, prefix included. */
  namePatterns: readonly string[]
  /** Listed names with no fixed price, such as a router. Still listed, but
   * never given a placeholder row. */
  noFixedPrice?: readonly string[]
  when: Date
}

/** One row's community details, in full. A field left out is cleared. */
export interface ModelPricingCommunityWrite {
  /** The row's `_id`: one name can carry two rows, and each is written. */
  id: string
  toolCallingCommunity?: boolean
  reasoningCommunity?: boolean
  imageInputCommunity?: boolean
  maxInputTokensCommunity?: number
}

/** The four community fields, the only ones the community write touches. */
export const COMMUNITY_DETAIL_FIELDS = [
  'toolCallingCommunity',
  'reasoningCommunity',
  'imageInputCommunity',
  'maxInputTokensCommunity',
] as const

/** The sighting bookkeeping for one complete refresh. */
export interface ModelPricingSightingInput {
  /** Seen upstream this pass: miss counter cleared. */
  present: readonly string[]
  /** Absent this pass: miss counter set to the given value. Passed as an
   * explicit number rather than incremented in the query, so a circuit-broken
   * pass can decline to call this at all and leave every counter untouched. */
  missed: ReadonlyArray<{ namePattern: string; missedRefreshes: number }>
  when: Date
}


/** Filter shape for run-metrics queries. All fields optional —
 * dashboards build the filter from URL params. `limit` defaults to
 * 50 to bound unbounded list requests; pass an explicit value when a
 * different bound is wanted. */
/** One row of the in-use-model aggregation that
 * `aggregateInUseModels()` returns. Sums `byModel.<spec>.totalTokens`
 * across runs and surfaces the latest `completedAt` so callers can
 * see recency. */
export interface InUseModelRow {
  /** `provider:model` spec, verbatim — the key `runMetrics.byModel`
   * stored. Matches `ModelPricing.namePattern`. */
  modelSpec: string
  /** Sum of `totalTokens` this model contributed across every run. */
  totalTokens: number
  /** Number of distinct runs that used this model. */
  runCount: number
  /** When this model last appeared in a finalized run. */
  lastSeenAt: Date
}

/** One run's outcome, as {@link MetricsRepository.findRunOutcomes}
 * returns it. */
export interface RunOutcome {
  runId: string
  /** The run's mean TQI, or null when it has none. */
  tqiMean: number | null
  testsPassed: number
  testCaseCount: number
}

export interface RunMetricsFilter {
  workspaceId?: string
  /** Cross-workspace filter. Empty array → no docs (the
   * caller asked for "any of these workspaces" and supplied none —
   * same semantics as `runIds: []`). Set this OR `workspaceId`, not
   * both — when both are present `workspaceIds` wins because it's
   * the explicit-multi case. */
  workspaceIds?: readonly string[]
  /** Owning-org filter. `RunMetrics` carries a denormalized `orgId`; the
   * billing usage-recompute repair action filters on it to rebuild an org's
   * `(orgId, period)` usage doc from the authoritative rollups. */
  orgId?: string
  applicationId?: string
  variantId?: string
  runType?: string
  /** Discovery-fresh vs discovery-resume. Only meaningful with
   * `runType: 'discovery'`; matched exactly when set. */
  isResume?: boolean
  /** "Runs where this agent fired" — matches against the
   * indexed `runAgents` array (array-contains). */
  agent?: string
  /** "Runs that used this model spec" — matches against the
   * indexed `modelSpecs` array (array-contains). */
  modelSpec?: string
  /** Inclusive lower bound on `completedAt`. */
  completedAfter?: Date
  /** Inclusive upper bound on `completedAt`. Optional —
   * absence means "no upper bound." Lets the admin Analytics
   * surface express a custom from/to range. */
  completedBefore?: Date
  /** Maximum docs to return. Defaults to 50. */
  limit?: number
  /** When set, restricts the result to runs whose `runId` is in this
   * list. Used by joining surfaces (e.g. the model-comparison
   * dashboard) that need to look up cost data for an
   * arbitrary set of runs without imposing a time-window filter that
   * could drop runs whose audit emitted scores inside the window but
   * whose `completedAt` is just outside it. The
   * dashboardService also uses this to resolve `testCaseId` —
   * `RunMetrics` has no testCaseId column, so per-test scoping
   * fans out via `RunScore.runId IN (...) for testCaseId = X` then
   * passes those runIds here.  */
  runIds?: readonly string[]
}

/** Filter shape for run-score cross-run queries (eval-harness time
 * series, dashboard trend cards). All fields optional; `limit`
 * defaults to 100 since per-test history can need a longer window
 * than the run-level list. */
export interface RunScoreFilter {
  workspaceId?: string
  /** Cross-workspace filter. Same semantics as
   * `RunMetricsFilter.workspaceIds`. */
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  testName?: string
  /** Inclusive lower bound on `createdAt`. */
  createdAfter?: Date
  /** Inclusive upper bound on `createdAt`. */
  createdBefore?: Date
  /** Maximum docs to return. Defaults to 100. */
  limit?: number
  /** When `true`, restrict to scores carrying a non-empty
   * `generatedByModel` field. Lets dashboards that depend on model
   * attribution (the model-comparison surface) push the
   * filter server-side so the `limit` cap is spent on rows that
   * will actually be rendered, not on legacy unattributed rows that
   * get filtered out in memory anyway. */
  hasGeneratedByModel?: boolean
  /** Exact generator model spec. The generator stamps
   * `generatedByModel` on each score, so the row-level Model filter on
   * the Test-quality surface pushes down to the DB — cap-safe, no
   * in-memory truncation risk. Rows with no `generatedByModel` (legacy)
   * are excluded by a concrete selection, which is the intended
   * "Unknown excluded" behavior. */
  generatedByModel?: string
}

/** Filter shape for `findRunPlanScores`. Same scope facets as
 * `RunScoreFilter` minus `testName` and `hasGeneratedByModel` — the
 * planner audit is per-run not per-test, so testName doesn't apply,
 * and `generatedByModel` is generator-stage specific. */
export interface RunPlanScoreFilter {
  workspaceId?: string
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  createdAfter?: Date
  createdBefore?: Date
  limit?: number
  /** Restrict to these run ids. The planner model lives on
   * `AgentExecution`, not the plan-score doc, so the row-level Model
   * filter can't be a plan-score field predicate — the caller resolves
   * the runs that used the model and passes them here to pre-narrow the
   * fetch BEFORE the cap; the exact planner-model filter then runs in
   * memory. Empty array → no docs (mirrors `findRunMetrics`). */
  runIds?: readonly string[]
}

/** Filter shape for `findRunHealScores`. Per-(run, test) grain
 * like `RunScoreFilter`, so `testName` applies; `hasGeneratedByModel`
 * is generator-stage specific and omitted. */
export interface RunHealScoreFilter {
  workspaceId?: string
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  testName?: string
  createdAfter?: Date
  createdBefore?: Date
  limit?: number
  /** Exact healer model spec. The healer stamps `healedByModel`
   * on each heal score, so the row-level Model filter on the Heal-quality
   * surface pushes down to the DB (cap-safe). See `RunScoreFilter.generatedByModel`. */
  healedByModel?: string
}

/** Filter shape for `findCandidateScores`. Per-(proposal,
 * candidate, pass) grain. Unlike the plan filter, the producing model is
 * stamped ON the row (`producedByModel`), so the Model filter pushes down to
 * the DB (cap-safe) — no AgentExecution join. `pass` narrows to one pass;
 * the charts pass `'refiner'` for the after-refiner (final) metric while the
 * report reads both passes and groups them per candidate. */
export interface CandidateScoreFilter {
  workspaceId?: string
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  createdAfter?: Date
  createdBefore?: Date
  limit?: number
  /** Exact producing-model spec — the model that produced the pass on the
   * row (proposer model for proposer rows, refiner model for refiner rows). */
  producedByModel?: string
  /** Restrict to one pass. Charts pass `'refiner'`; the report omits it. */
  pass?: 'proposer' | 'refiner'
  /** Restrict to these proposals — the report's cap-safe two-stage Model
   * filter: stage 1 narrows to the matching refiner rows, then
   * stage 2 fetches the paired proposer rows for their proposals. Empty array
   * → no docs (mirrors `findRunPlanScores.runIds`). */
  proposalIds?: readonly string[]
  /** Restrict to surviving candidates by their persisted `candidateTestId`.
   * The per-test Cost report has a set of test ids and needs the
   * proposals they came from; this finds the survivor rows (dropped
   * candidates carry a null id and never match). Empty array → no docs. */
  candidateTestIds?: readonly string[]
}

/** One proposal pass's candidate count + cost — the exact divisor
 * the Cost report uses to turn a whole-proposal cost into a per-candidate
 * share. `costCents` is null when the pass's model was unpriced. */
export interface CandidatePassStat {
  proposalId: string
  pass: 'proposer' | 'refiner'
  count: number
  costCents: number | null
}

export interface MetricsRepository {
  /**
   * Idempotent — upserts by `runId`. Materialization runs at
   * finalize and may be retried in the future; treating writes as
   * idempotent guards against duplicate inserts if a retry slips
   * through.
   *
   * `withStoredCharges` rebuilds `input` with the late charges already
   * on this run folded in. The repository reads them as part of the write
   * and calls it when there are any, so a rewrite never replaces the
   * totals with ones that leave a stored charge out. The write lands only
   * if no other cost write landed since that read; otherwise it reads and
   * rebuilds again. A failed read fails the write, leaving the stored doc
   * as it was, rather than treating an unread doc as empty.
   */
  writeRunMetrics(
    input: RunMetricsInput,
    withStoredCharges: (stored: readonly RunMetricsLateCharge[]) => RunMetricsInput,
  ): Promise<void>

  /**
   * Add one charge for a call the run gave up on.
   *
   * `fold` takes the doc as it stands and returns its cost fields with the
   * charge added; it is the caller's so the calculation stays in one place,
   * beside materialization. Written only if no other cost write landed
   * since the read, and re-read and re-folded if one did. A call id already in
   * `lateCharges` is a no-op, so a retry after a crash adds nothing.
   *
   * A read-then-write rather than a `$inc`, because model keys hold dots
   * and a dotted `$inc` path cannot address them.
   */
  addRunMetricsLateCharge(
    runId: string,
    charge: RunMetricsLateCharge,
    fold: (doc: IRunMetrics) => RunMetricsCostFields,
  ): Promise<LateChargeOutcome>

  findRunMetricsByRunId(runId: string): Promise<IRunMetrics | null>
  findRunMetrics(filter: RunMetricsFilter): Promise<IRunMetrics[]>
  /** The outcome of EVERY run matching `filter`, with no cap: run id,
   * mean TQI and pass counts only, so a long window stays small (about
   * 100 bytes a run). `filter.limit` is ignored. For readers that average
   * over a whole window, such as the Agent Memory tab. */
  findRunOutcomes(filter: RunMetricsFilter): Promise<RunOutcome[]>
  /** Distinct `modelSpecs` across runs matching `filter`. Powers
   * the Analytics Model picker; the caller passes the active filter sans
   * `modelSpec` so the dropdown doesn't trap to its own selection. */
  distinctModelSpecs(filter: RunMetricsFilter): Promise<string[]>

  /** Run ids of runs that USED `filter.modelSpec`, in scope + window.
   * Pre-narrows the capped score fetch on the row-level quality
   * surfaces so the cap can't truncate away a selected model's rows. */
  distinctRunIdsForModel(filter: RunMetricsFilter): Promise<string[]>

  /** Idempotent upsert. Updates the existing row when
   * `(namePattern, provider)` matches; inserts otherwise. Updates
   * stamp `updatedAt`. */
  upsertModelPricing(entry: ModelPricingUpsert): Promise<void>
  /** Upstream-refresh-flavored upsert. Inserts a row with
   * `_source: 'litellm'` when no `(namePattern, provider)` row
   * exists; updates rates IFF the existing row has `_source:
   * 'litellm'`. Rows inserted via discovery (`_source: 'discovery'`)
   * are left untouched. Nothing else is: no row can be
   * pinned against its own source's refresh.
   *
   * Returns `'inserted' | 'updated' | 'skipped'` so the boot
   * seeder can surface a "5 inserted, 12 updated, 3 skipped"
   * summary in the log. */
  refreshModelPricingFromUpstream(entry: ModelPricingUpsert): Promise<'inserted' | 'updated' | 'skipped'>
  /** Swing-review variant of `refreshModelPricingFromUpstream`.
   * Called by the refresh path INSTEAD of the regular upsert when the
   * extreme-swing guard flagged this row. Stashes the proposed values
   * in the `pending*` fields on the existing row so an admin can
   * review and approve / reject from the admin pricing page. The
   * live rates stay untouched until the admin acts. Subject to the
   * same `_source` gate as the regular refresh. Returns
   * `'stashed'` when pending was written, `'skipped'` when gates
   * filtered the row out. */
  setModelPricingPendingSwing(entry: ModelPricingUpsert): Promise<'stashed' | 'skipped'>
  /** Admin approve: copy the row's `pending*` fields to the live
   * rate fields, clear the pending fields, stamp `updatedAt`. Returns
   * the post-write row, or `null` when no row matched the id or the
   * row had no pending values (idempotent — a second approve is a
   * no-op). */
  approveModelPricingPendingSwing(id: string): Promise<IModelPricing | null>
  /** Admin reject: clear the row's `pending*` fields, stamp
   * `updatedAt`. The live rates are left untouched. Returns the
   * post-write row, or `null` when no row matched the id. */
  rejectModelPricingPendingSwing(id: string): Promise<IModelPricing | null>
  /** One-time idempotent migration: re-stamp `openrouter:*`
   * rows that LiteLLM previously owned (`_source: 'litellm'`) to
   * `_source: 'openrouter'`, now that OpenRouter has its own source and
   * was dropped from the LiteLLM converter. Without this the orphaned
   * litellm-sourced rows would never match either source's `_source`
   * gate again. Skips operator overrides and discovery rows (different
   * `_source`). Returns the count re-stamped; safe to run on every boot
   * — after the first pass there are no `litellm` openrouter rows left
   * to match. */
  restampLegacyCatalogProvenance(): Promise<number>
  /** Discovery-flavored placeholder upsert. Inserts a row
   * with `_source: 'discovery'`, `_unpriced: true`, and zero
   * rates IFF no `(namePattern, provider: null)` row already
   * exists. Idempotent and race-safe via the unique
   * `(namePattern, provider)` index — concurrent callers from
   * agent boot resolve to a single insert.
   *
   * Does NOT touch an existing row (whether priced or unpriced).
   * If a `_source: 'litellm'` row already covers the model, the
   * discovery call is a no-op. */
  /** `'refused'` when the origin policy keeps this model out of the catalog
   * entirely — distinct from `'exists'`, which means a row is there. */
  ensureModelPricingDiscovered(
    entry: ModelPricingDiscoveryInput,
  ): Promise<'inserted' | 'exists' | 'refused'>
  /** Remove every catalog row the origin policy excludes. No-op when
   * no policy is set. Returns what went, split by reason. */
  purgeExcludedOriginModelPricing(): Promise<ExcludedOriginPurgeResult>
  getModelPricing(namePattern: string, provider: string | null): Promise<IModelPricing | null>
  /**
   * EVERY pricing row, retired ones included.
   *
   * Deliberately unchanged when retirement was added, because most of its
   * nineteen callers are not the catalog: run-end materialization, both
   * orchestrator cost
   * summaries, out-of-run billing, the quality reports, the token tracker,
   * capability lookup, and the refresh's own read of current rows. All of them
   * must keep seeing retired rows — a run that used a since-delisted model
   * still needs that model's price to compute its cost, and
   * `anthropic/claude-haiku-4-5` is already both delisted and carrying
   * recorded spend.
   *
   * Use {@link listLiveModelPricing} for anything an operator PICKS from.
   */
  listModelPricing(): Promise<IModelPricing[]>
  /**
   * Only rows still offered upstream — what the catalog shows.
   *
   * A separate method rather than a flag on `listModelPricing`, because the
   * failure mode of getting it backwards is silent: a retired row missing from
   * a cost lookup makes the model read as unpriced, which still costs $0 but
   * by a different path, so nothing announces the regression. One caller opts
   * in here; eighteen keep the safe default.
   */
  listLiveModelPricing(): Promise<IModelPricing[]>
  /**
   * Just enough about the retired rows to explain them.
   *
   * The catalog does not show these, but the assignment screens must: an agent
   * already pointed at a retired model keeps running, and the operator
   * deserves to be told which of the two things happened rather than the
   * generic "not in the model catalog". Identity and reason only — nobody
   * needs the rates of a model they can no longer pick.
   */
  listRetiredModelPricing(): Promise<RetiredModelSummary[]>
  /**
   * Mark models retired, or bring them back.
   *
   * `retire` stamps `_retiredAt` / `_retiredReason`; `restore` clears both
   * along with the miss counter. Nothing is deleted either way. Returns how
   * many rows each arm actually changed, so the caller can log what it did
   * rather than what it intended.
   */
  applyModelPricingRetirement(input: ModelPricingRetirementInput): Promise<{ retired: number; restored: number }>
  /** Set each named row's consecutive-miss counter.
   *
   * It used to stamp a second date on the present rows as well. That date
   * and the refresh's own freshness stamp were the same fact written by two
   * paths with different coverage, so they were folded into `lastCheckedAt`,
   * which got its own method. This one counts misses. */
  recordModelPricingSightings(input: ModelPricingSightingInput): Promise<void>

  /** Stamp `lastCheckedAt` on every row this pass saw upstream.
   *
   * Scoped to one source, because a LiteLLM pass says nothing about an
   * OpenRouter row and stamping it would claim a check that never happened.
   *
   * Takes the names upstream LISTED, not the names that produced a usable
   * price. A model listed with no price was still checked; that is a check
   * with an empty answer. The row keeps whatever rate it already had and
   * honestly reports when somebody last looked.
   *
   * Returns how many rows it stamped. */
  recordModelPricingChecked(input: ModelPricingCheckedInput): Promise<number>
  /** Record one supplier's complete model list in `listedBySupplierAt`.
   *
   * First, a listed name with no row at all, retired or not, gets an unpriced
   * placeholder through `ensureModelPricingDiscovered`, so a model listed
   * before anyone prices it still shows on the Pricing page. A name in
   * `noFixedPrice` never does, and neither does one the origin policy
   * excludes. Then rows under the prefix that the list names get the date,
   * and rows under it that the list omits lose it.
   *
   * The one step every listing path calls. Call only after a complete,
   * successful listing, an empty one included: a failed listing must leave
   * every date as it was. Never sets a price. Returns how many rows are
   * listed. */
  recordModelPricingListed(input: ModelPricingListedInput): Promise<number>
  /** Set each row's community details in full: present fields are set and
   * absent ones cleared. Touches those four fields and nothing else, so a
   * price, its owner and its own capabilities never move. Returns how many
   * rows changed. */
  writeModelPricingCommunityDetails(writes: readonly ModelPricingCommunityWrite[]): Promise<number>
  /** Save how one supplier's latest listing went. A failed or rejected
   * listing keeps the count and date of the last one that worked. */
  recordSupplierListing(input: {
    supplier: string
    outcome: SupplierListingOutcome
    /** The names listed. Required for a `listed` outcome. */
    ids?: readonly string[]
    at: Date
  }): Promise<void>
  /** Every supplier's latest listing, for the availability snapshot. */
  listSupplierListings(): Promise<ISupplierListing[]>
  /**
   * Give each supplier that has listing dates on its price rows but no
   * listing record one, built from those dates. For an install that listed
   * before the records existed, so its list carries over instead of the
   * supplier reading as never listed. Idempotent: a supplier with a record
   * is never touched. Returns how many records it made.
   */
  backfillSupplierListingsFromDates(): Promise<number>
  countModelPricing(): Promise<number>
  /** Aggregate distinct models that have appeared in any run's
   * `byModel` map across the corpus, with total tokens, run count,
   * and last-seen timestamp. Powers the admin pricing-coverage audit
   * (`application/bi/pricingCoverage.ts`). Application-layer callers
   * MUST go through this repo seam rather than importing the
   * `runMetrics` model directly — keeps the BI model layer
   * encapsulated for the future storage swap. */
  aggregateInUseModels(): Promise<InUseModelRow[]>
  /** Targeted update by `_id`, used by the admin pricing route. `set`
   * carries the partial field overrides the caller wants applied; the repo
   * always stamps `updatedAt: now`.
   *
   * The route uses this (rather than `upsertModelPricing`) for two
   * reasons:
   *   1. `_id` is the natural primary key for an admin edit — the
   *      operator is editing a row they already see in the table, not
   *      composing a `(namePattern, provider)` key by hand.
   *   2. `findOneAndUpdate` with a `_id` filter is naturally race-safe
   *      (no upsert path, no duplicate-key window).
   *
   * Returns the updated row (post-write, `.lean()`) for the route to
   * echo back, or `null` when no row matched the id. */

  /** Write an operator's capability correction WITHOUT disturbing the row's
   * source.
   *
   * This writes ONLY the field-level capability override. The row keeps its
   * `_source` and keeps receiving refreshes, which is what makes "a refresh
   * never clobbers a capability override" and "refresh keeps upstream
   * current" both true at once.
   *
   * The route this backs is the one surviving write on the admin pricing
   * screen. No path there sets a price at all any more, so there is no
   * longer a rate-shaped sibling to confuse this with.
   *
   * Pass `null` to clear the override and fall back to the upstream value. */
  setModelPricingCapabilityOverride(
    id: string,
    capability: OverridableCapability,
    value: boolean | null,
  ): Promise<IModelPricing | null>

  /** Idempotent upsert by `(runId, testName)`. Called inline from the
   * auditor's per-script loop. Re-running the audit on the same run
   * overwrites — last writer wins (matches Phoenix's
   * score-name-overwrite semantics). */
  writeRunScore(input: RunScoreInput): Promise<void>
  /** Convenience batch helper — emits one `writeRunScore` per input.
   * Sequential rather than `insertMany` because each row uses the
   * idempotent upsert path. Latency cost is small at audit scale
   * (~5 scores/run). */
  writeRunScores(inputs: RunScoreInput[]): Promise<void>
  /** Read all scores for a run, sorted by testName. Used by the
   * orchestrator's TQI rollup and the run-detail UI's drill-down. */
  findRunScoresByRunId(runId: string): Promise<IRunScore[]>
  /** Cross-run query for eval-harness time series and dashboard
   * trend cards. Sorted by `createdAt` descending. */
  findRunScores(filter: RunScoreFilter): Promise<IRunScore[]>

  /** Idempotent bulk upsert by `(proposalId, candidateOrdinal, pass)`.
   * Called by the proposer transport after upsert with
   * the CQI scores for both passes; re-scoring the same proposal overwrites,
   * last writer wins — matching the RunScore/RunPlanScore posture. */
  writeCandidateScores(inputs: CandidateScoreInput[]): Promise<void>
  /** Cross-proposal query for the CQI report + charts.
   * Sorted by `createdAt` descending. Same scope-filter shape as
   * `findRunPlanScores`, plus the row-level `producedByModel` / `pass`
   * predicates. */
  findCandidateScores(filter: CandidateScoreFilter): Promise<ICandidateScore[]>
  /** Exact candidate count + per-pass cost per proposal. The Cost
   * report divides a proposal's cost by its candidate count, so the count
   * must be exact — a capped `find` could truncate a proposal's rows and
   * undercount it. This groups server-side (one row per `(proposalId,
   * pass)`), so it is cap-free. `costCents` is null when the pass's model
   * was unpriced (every row carries the same value; `$max` ignores nulls). */
  aggregateCandidatePassStats(proposalIds: readonly string[]): Promise<CandidatePassStat[]>

  /** Idempotent upsert by `runId`. Called inline from
   * `auditPlannerBatch`. One document per audited run; re-running the
   * audit on the same run overwrites — last writer wins, matching the
   * RunScore + Phoenix overwrite semantics. */
  writeRunPlanScore(input: RunPlanScoreInput): Promise<void>
  /** Read the planner-stage audit for a run (returns null when no
   * planner audit was recorded — disabled stages, runs from before the
   * planner audit existed, or planner-failure paths that skipped the
   * audit). */
  findRunPlanScoreByRunId(runId: string): Promise<IRunPlanScore | null>
  /** Cross-run bulk query for the Plan Quality dashboard.
   * Sorted by `createdAt` descending. Same scope-filter pattern as
   * `findRunScores`. Default limit 100; callers needing wider windows
   * (the radar/distribution aggs in `getPlanQualityCharts`) raise it
   * explicitly. */
  findRunPlanScores(filter: RunPlanScoreFilter): Promise<IRunPlanScore[]>

  /** Idempotent upsert by `(runId, testName)`. Called inline
   * from the healer-stage auditor. One document per healed test;
   * re-running the audit on the same run overwrites — last writer
   * wins, matching the RunScore + Phoenix overwrite semantics. */
  writeRunHealScore(input: RunHealScoreInput): Promise<void>
  /** Read all healer-stage scores for a run, sorted by testName. Used
   * by the orchestrator's HQI rollup and the run-detail UI drilldown. */
  findRunHealScoresByRunId(runId: string): Promise<IRunHealScore[]>
  /** Cross-run query for eval-harness time series and dashboard trend
   * cards. Sorted by `createdAt` descending. Same scope-filter pattern
   * as `findRunScores`. */
  findRunHealScores(filter: RunHealScoreFilter): Promise<IRunHealScore[]>
  /** Each test's newest script review group, across the generator and heal
   * audits, and its newest plan review row, by `testCaseId`, within one
   * workspace and variant. Newest by first write (`createdAt`). Tests with
   * no review are absent. */
  findReviewsForTests(scope: { workspaceId: string; variantId: string; testCaseIds: readonly string[] }): Promise<Map<string, TestReviews>>

  /** Idempotent upsert by `(runId, agent, stage)`. Called inline
   * from each agent runner + each auditor stage at end-of-execution.
   * Throws when `agent === 'auditor'` and `stage` is missing, or when
   * `agent !== 'auditor'` and `stage` is set — the discriminator
   * invariant the unique index relies on. */
  writeAgentExecution(input: AgentExecutionInput): Promise<IAgentExecution>
  /** Read all agent execution rows for a run (returns one row per
   * agent that fired — 0 rows when the run had no audited stages or
   * predates these rows). Sorted by `startedAt` ascending so the natural
   * read order matches the agent firing order. */
  findAgentExecutionsByRunId(runId: string): Promise<IAgentExecution[]>
  /** Bulk read of agent execution rows across many runs. Used
   * by the plan-quality detail report to resolve each plan's planner
   * model in one query rather than one-per-run. Empty input → []. */
  findAgentExecutionsByRunIds(runIds: readonly string[]): Promise<IAgentExecution[]>
}

class MongoMetricsRepository implements MetricsRepository {
  async writeRunMetrics(
    input: RunMetricsInput,
    withStoredCharges: (stored: readonly RunMetricsLateCharge[]) => RunMetricsInput,
  ): Promise<void> {
    const RunMetrics = getRunMetricsModel()
    for (let attempt = 0; attempt < COST_WRITE_TRIES; attempt++) {
      const existing = await RunMetrics.findOne({ runId: input.runId })
        .select({ lateCharges: 1, costRevision: 1 })
        .lean<Pick<IRunMetrics, 'lateCharges' | 'costRevision'> | null>()
        .exec()
      const stored = existing?.lateCharges ?? []
      const toWrite = stored.length > 0 ? withStoredCharges(stored) : input
      const revision = existing?.costRevision ?? 0
      try {
        // Upsert by runId so a retry of the same materialization is a
        // no-op rather than a duplicate-key error. `$setOnInsert` carries
        // the immutable identity fields; `$set` carries the run-end
        // values that the caller may have refined between attempts.
        //
        // Guarded by the revision we read. A doc that moved on since does
        // not match, so the upsert tries to insert a second doc for the
        // run and the unique `runId` index refuses it: read again.
        await RunMetrics.updateOne(
          { runId: input.runId, costRevision: atCostRevision(revision) },
          {
            $set: { ...toWrite, costRevision: revision + 1 },
            $setOnInsert: {
              _id: randomUUID(),
              createdAt: new Date(),
            },
          },
          { upsert: true },
        )
        return
      } catch (err) {
        if (!isDuplicateKey(err)) throw err
      }
    }
    throw new Error(`RunMetrics for ${input.runId} kept changing while it was being written`)
  }

  async addRunMetricsLateCharge(
    runId: string,
    charge: RunMetricsLateCharge,
    fold: (doc: IRunMetrics) => RunMetricsCostFields,
  ): Promise<LateChargeOutcome> {
    const RunMetrics = getRunMetricsModel()
    for (let attempt = 0; attempt < COST_WRITE_TRIES; attempt++) {
      const doc = await RunMetrics.findOne({ runId }).lean<IRunMetrics | null>().exec()
      if (!doc) return 'missing'
      if (doc.lateCharges?.some((c) => c.callId === charge.callId)) return 'already'
      const revision = doc.costRevision ?? 0
      // The revision is the guard: any cost write that landed after our
      // read (another charge, or a rewrite) bumped it, so this write
      // matches nothing and we fold again.
      const result = await RunMetrics.updateOne(
        {
          runId,
          costRevision: atCostRevision(revision),
          'lateCharges.callId': { $ne: charge.callId },
        },
        {
          $set: { ...fold(doc), costRevision: revision + 1 },
          $push: { lateCharges: charge },
        },
      )
      if (result.modifiedCount === 1) return 'added'
    }
    return 'contended'
  }

  async findRunMetricsByRunId(runId: string): Promise<IRunMetrics | null> {
    const RunMetrics = getRunMetricsModel()
    return RunMetrics.findOne({ runId }).lean<IRunMetrics>().exec()
  }

  /** Build the Mongo match for the scope + date + run/agent/model
   * filters shared by `findRunMetrics` and `distinctModelSpecs`. Returns
   * `null` when the filter is provably empty (a `workspaceIds: []` "any
   * of none" request), which the callers translate to "no docs." Does
   * NOT handle `runIds` — that's `findRunMetrics`-specific. */
  private buildScopeMatch(filter: RunMetricsFilter): Record<string, unknown> | null {
    const query: Record<string, unknown> = {}
    // workspaceIds (plural, cross-org) wins over workspaceId (singular)
    // when both are supplied. Empty plural array → no docs.
    if (filter.workspaceIds) {
      if (filter.workspaceIds.length === 0) return null
      query.workspaceId = { $in: [...filter.workspaceIds] }
    } else if (filter.workspaceId) {
      query.workspaceId = filter.workspaceId
    }
    if (filter.orgId) query.orgId = filter.orgId
    if (filter.applicationId) query.applicationId = filter.applicationId
    if (filter.variantId) query.variantId = filter.variantId
    if (filter.runType) query.runType = filter.runType
    if (filter.isResume !== undefined) query.isResume = filter.isResume
    // Array-contains against the indexed key-set mirrors.
    if (filter.agent) query.runAgents = filter.agent
    if (filter.modelSpec) query.modelSpecs = filter.modelSpec
    if (filter.completedAfter || filter.completedBefore) {
      const range: Record<string, Date> = {}
      if (filter.completedAfter) range.$gte = filter.completedAfter
      if (filter.completedBefore) range.$lte = filter.completedBefore
      query.completedAt = range
    }
    return query
  }

  async findRunMetrics(filter: RunMetricsFilter): Promise<IRunMetrics[]> {
    const RunMetrics = getRunMetricsModel()
    const query = this.buildScopeMatch(filter)
    if (query === null) return []
    if (filter.runIds) {
      // Empty `runIds` should return no docs (the caller asked for a
      // specific set and that set is empty), not silently fall through
      // to "every run in workspace" via a missing predicate.
      if (filter.runIds.length === 0) return []
      query.runId = { $in: [...filter.runIds] }
    }
    const limit = filter.limit ?? 50
    return RunMetrics.find(query).sort({ completedAt: -1 }).limit(limit).lean<IRunMetrics[]>().exec()
  }

  /**
   * Every run in scope and window, with no cap, projected to four fields.
   * The same scope query as {@link findRunMetrics}, so it rides the
   * `(workspaceId | applicationId | variantId, completedAt)` indexes. A
   * year of a busy workspace (about 20,000 runs) is about 2 MB on the
   * wire. Unsorted: readers key the result by run id.
   */
  async findRunOutcomes(filter: RunMetricsFilter): Promise<RunOutcome[]> {
    const RunMetrics = getRunMetricsModel()
    const query = this.buildScopeMatch(filter)
    if (query === null) return []
    if (filter.runIds) {
      if (filter.runIds.length === 0) return []
      query.runId = { $in: [...filter.runIds] }
    }
    const rows = await RunMetrics.find(query, { _id: 0, runId: 1, 'tqi.mean': 1, testsPassed: 1, testCaseCount: 1 })
      .lean<Array<{ runId: string; tqi?: { mean?: unknown }; testsPassed?: number; testCaseCount?: number }>>()
      .exec()
    return rows.map(r => ({
      runId: r.runId,
      tqiMean: typeof r.tqi?.mean === 'number' ? r.tqi.mean : null,
      testsPassed: r.testsPassed ?? 0,
      testCaseCount: r.testCaseCount ?? 0,
    }))
  }

  async distinctModelSpecs(filter: RunMetricsFilter): Promise<string[]> {
    const RunMetrics = getRunMetricsModel()
    const query = this.buildScopeMatch(filter)
    if (query === null) return []
    // `distinct` on the indexed `modelSpecs` array — returns the set of
    // model specs across runs matching the (caller-supplied, modelSpec-
    // EXCLUDED) scope, so the Model picker never traps to its own value.
    const specs = await RunMetrics.distinct('modelSpecs', query).exec()
    return (specs as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0).sort()
  }

  async distinctRunIdsForModel(filter: RunMetricsFilter): Promise<string[]> {
    const RunMetrics = getRunMetricsModel()
    // Reuses the SAME scope match the charts use, WITH `modelSpec` applied
    // (`buildScopeMatch` maps it to the indexed `modelSpecs` array-contains).
    // So this returns the run ids of runs that USED the model, in scope +
    // window. Used by the score-based surfaces to pre-narrow the
    // capped score fetch to those runs BEFORE the cap, so a model whose
    // rows sit in the truncated tail is never falsely dropped. A run that
    // used the model is a superset of the rows PRODUCED by it, so no
    // matching row is lost; the exact row-level filter runs downstream.
    const query = this.buildScopeMatch(filter)
    if (query === null) return []
    const ids = await RunMetrics.distinct('runId', query).exec()
    return (ids as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
  }

  /**
   * Would the active policy keep this model out of the catalog?
   *
   * False whenever no policy is set, which is every deployment by default —
   * one env read and a map lookup, no I/O.
   *
   * Unknown origin counts as excluded, matching `isExcludedOrigin` and the
   * runtime refusal: a maker nobody has classified is not evidence of safety.
   */
  private policyExcludes(namePattern: string): boolean {
    return isOriginPolicyActive() && isExcludedOrigin(namePattern)
  }

  async upsertModelPricing(entry: ModelPricingUpsert): Promise<void> {
    const ModelPricing = getModelPricingModel()
    // A single upsert, so the guard has to be narrower than "refuse the call":
    // a row that survived the purge is by definition allowed and must stay
    // updatable. Refuse only the insert half — when nothing is there yet.
    if (this.policyExcludes(entry.namePattern)) {
      const existing = await ModelPricing.exists({
        namePattern: entry.namePattern,
        provider: entry.provider ?? null,
      })
      if (!existing) return
    }
    const now = new Date()
    const set: Record<string, unknown> = {
      inputCentsPer1M: entry.inputCentsPer1M,
      outputCentsPer1M: entry.outputCentsPer1M,
      effectiveFrom: entry.effectiveFrom ?? now,
      updatedAt: now,
    }
    if (entry.cacheWriteCentsPer1M !== undefined) set.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) set.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
    if (entry._source !== undefined) set._source = entry._source
    if (entry._unpriced !== undefined) set._unpriced = entry._unpriced
    if (entry.imageInput !== undefined) set.imageInput = entry.imageInput
    if (entry.reasoning !== undefined) set.reasoning = entry.reasoning
    if (entry.deprecationDate !== undefined) set.deprecationDate = entry.deprecationDate
    if (entry.maxInputTokens !== undefined) set.maxInputTokens = entry.maxInputTokens
    if (entry.discoveredAt !== undefined) set.discoveredAt = entry.discoveredAt
    if (entry.discoveredSource !== undefined) set.discoveredSource = entry.discoveredSource
    await ModelPricing.updateOne(
      { namePattern: entry.namePattern, provider: entry.provider },
      {
        $set: set,
        $setOnInsert: {
          _id: randomUUID(),
          namePattern: entry.namePattern,
          provider: entry.provider,
          createdAt: now,
        },
      },
      { upsert: true },
    )
  }

  async refreshModelPricingFromUpstream(entry: ModelPricingUpsert): Promise<'inserted' | 'updated' | 'skipped'> {
    const ModelPricing = getModelPricingModel()
    const now = new Date()
    // Step 1: try to insert. The unique index on (namePattern,
    // provider) makes this race-safe — if two boot paths run the
    // seeder concurrently, one inserts and the other gets a benign
    // duplicate-key error which we catch and treat as "row already
    // existed, fall through to step 2".
    // With the policy on, an excluded model never gets inserted. The
    // conditional update below is left alone on purpose: it only touches rows
    // that already exist, and a row that survived the purge is allowed.
    const insertBlocked = this.policyExcludes(entry.namePattern)
    const insertFields: Record<string, unknown> = {
      _id: randomUUID(),
      namePattern: entry.namePattern,
      provider: entry.provider,
      inputCentsPer1M: entry.inputCentsPer1M,
      outputCentsPer1M: entry.outputCentsPer1M,
      effectiveFrom: entry.effectiveFrom ?? now,
      _source: entry._source ?? 'litellm',
      _unpriced: false,
      createdAt: now,
      updatedAt: now,
    }
    if (entry.cacheWriteCentsPer1M !== undefined) insertFields.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) insertFields.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
    if (entry.imageInput !== undefined) insertFields.imageInput = entry.imageInput
    if (entry.reasoning !== undefined) insertFields.reasoning = entry.reasoning
    if (entry.deprecationDate !== undefined) insertFields.deprecationDate = entry.deprecationDate
    if (entry.maxInputTokens !== undefined) insertFields.maxInputTokens = entry.maxInputTokens
    if (entry.listedAt !== undefined) insertFields.listedAt = entry.listedAt
    if (entry.toolCallingUpstream !== undefined) insertFields.toolCallingUpstream = entry.toolCallingUpstream
    if (entry.structuredOutputUpstream !== undefined) insertFields.structuredOutputUpstream = entry.structuredOutputUpstream
    if (entry.reasoningEffortReducibleUpstream !== undefined)
      insertFields.reasoningEffortReducibleUpstream = entry.reasoningEffortReducibleUpstream
    // Row-level freshness stamp: set on EVERY successful refresh write, from
    // either source. Not gated on `_authoritativeCapabilities` — that flag
    // governs whether omitted fields get UNSET, which is a different question
    // from whether upstream was observed. Gating on it would leave every
    // `openrouter:*` row permanently unstamped (OpenRouter does not set the
    // flag), which is precisely the deployment whose models we care about, and
    // would defeat the point of telling "never observed" from "observed but
    // silent".
    //
    // The second writer is `recordModelPricingChecked`, which stamps the whole
    // pass at once and so also reaches rows upstream listed without a price.
    // This one stays because it is atomic with the write, and because the boot
    // seeder calls this method directly without going through a runner.
    insertFields.lastCheckedAt = now
    try {
      if (insertBlocked) throw new OriginPolicyInsertBlocked()
      await ModelPricing.create(insertFields)
      return 'inserted'
    } catch (err: unknown) {
      // Blocked by policy: fall through to the update arm exactly as a
      // duplicate-key error does. If no row exists the update matches nothing
      // and the method reports 'skipped', which is the truth.
      // Two ways to reach the conditional update below. E11000 duplicate key
      // means the row already exists; `OriginPolicyInsertBlocked` means the
      // origin policy refused the insert. Everything else is real.
      const blockedByPolicy = err instanceof OriginPolicyInsertBlocked
      if (!blockedByPolicy && !isDuplicateKeyError(err)) throw err
    }

    // Step 2: conditional update — only touch rows owned by THIS source
    // AND not pinned by an operator. `_source` defaults to 'litellm' for
    // back-compat; the OpenRouter refresh passes 'openrouter' so
    // each source updates only its own rows and never clobbers the
    // other's or a discovery placeholder. The updateOne filter encodes
    // that gate so the rate change is atomic with the read of `_source`.
    const source = entry._source ?? 'litellm'
    const updateSet: Record<string, unknown> = {
      inputCentsPer1M: entry.inputCentsPer1M,
      outputCentsPer1M: entry.outputCentsPer1M,
      effectiveFrom: entry.effectiveFrom ?? now,
      _source: source,
      _unpriced: false,
      updatedAt: now,
    }
    if (entry.cacheWriteCentsPer1M !== undefined) updateSet.cacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    if (entry.cacheReadCentsPer1M !== undefined) updateSet.cacheReadCentsPer1M = entry.cacheReadCentsPer1M
    if (entry.imageInput !== undefined) updateSet.imageInput = entry.imageInput
    if (entry.reasoning !== undefined) updateSet.reasoning = entry.reasoning
    if (entry.deprecationDate !== undefined) updateSet.deprecationDate = entry.deprecationDate
    if (entry.maxInputTokens !== undefined) updateSet.maxInputTokens = entry.maxInputTokens
    // Deliberately NOT in the `$unset` list below. That list exists so an
    // authoritative sync can retract a capability it stops reporting. A
    // listing date does not get retracted — and if a model is delisted we
    // want to keep knowing when it appeared, not erase it.
    if (entry.listedAt !== undefined) updateSet.listedAt = entry.listedAt
    if (entry.toolCallingUpstream !== undefined) updateSet.toolCallingUpstream = entry.toolCallingUpstream
    if (entry.structuredOutputUpstream !== undefined) updateSet.structuredOutputUpstream = entry.structuredOutputUpstream
    if (entry.reasoningEffortReducibleUpstream !== undefined)
      updateSet.reasoningEffortReducibleUpstream = entry.reasoningEffortReducibleUpstream
    // Freshness stamp — see the insert arm above for why it is unconditional.
    updateSet.lastCheckedAt = now
    // The authoritative live sync owns the capability fields: a field
    // the upstream OMITS is UNSET, so a dropped value can't linger and keep a
    // model wrongly classified (e.g. stale `maxInputTokens` → Frontier). The
    // boot seeder never sets `_authoritativeCapabilities`, so a capability its
    // file leaves out is left alone.
    const updateDoc: Record<string, unknown> = { $set: updateSet }
    if (entry._authoritativeCapabilities) {
      const unset: Record<string, ''> = {}
      // The tool-calling, structured-output and reasoning-effort capabilities
      // join this list so a dropped value can't linger. `toolCallingOverride`
      // is deliberately ABSENT: it is the operator's assertion, not the
      // upstream's, and a refresh must never
      // clear it. `lastCheckedAt` is absent too — it is always set above on
      // an authoritative pass, never unset.
      for (const f of [
        'imageInput', 'reasoning', 'deprecationDate', 'maxInputTokens',
        'toolCallingUpstream', 'structuredOutputUpstream', 'reasoningEffortReducibleUpstream',
      ] as const) {
        if (entry[f] === undefined) unset[f] = ''
      }
      if (Object.keys(unset).length > 0) updateDoc.$unset = unset
    }
    // A discovery placeholder that never got a price is fair game too: it
    // holds no rate anyone chose, and a model with no price is not offered,
    // so leaving it would hide the model for good once a source prices it.
    // A placeholder an operator has since priced is no longer `_unpriced`
    // and stays protected like any other source's row.
    const result = await ModelPricing.updateOne(
      {
        namePattern: entry.namePattern,
        provider: entry.provider,
        $or: [{ _source: source }, { _source: 'discovery', _unpriced: true }],
      },
      updateDoc,
    )
    if (result.matchedCount > 0) return 'updated'
    return 'skipped'
  }

  async setModelPricingPendingSwing(entry: ModelPricingUpsert): Promise<'stashed' | 'skipped'> {
    const ModelPricing = getModelPricingModel()
    const now = new Date()
    const source = entry._source ?? 'litellm'
    // Same gates as `refreshModelPricingFromUpstream`: only this source's
    // rows, never an operator-pinned row. A row that doesn't exist yet
    // can't be a swing (the detector doesn't flag brand-new rows), so
    // there is no insert branch here — only the conditional update.
    const pendingSet: Record<string, unknown> = {
      pendingInputCentsPer1M: entry.inputCentsPer1M,
      pendingOutputCentsPer1M: entry.outputCentsPer1M,
      pendingProposedAt: now,
      updatedAt: now,
    }
    // `imageInput` is a capability, not a rate under swing review,
    // so it writes LIVE here (not stashed) even while the suspect rates
    // are held pending; keeps capability fresh on a perpetually-swinging row.
    if (entry.imageInput !== undefined) pendingSet.imageInput = entry.imageInput
    if (entry.reasoning !== undefined) pendingSet.reasoning = entry.reasoning
    if (entry.deprecationDate !== undefined) pendingSet.deprecationDate = entry.deprecationDate
    if (entry.maxInputTokens !== undefined) pendingSet.maxInputTokens = entry.maxInputTokens
    // A row held for review was still checked. Without this the one
    // kind of row an admin is most likely to be looking at would be the one
    // showing the oldest check date.
    pendingSet.lastCheckedAt = now
    // Cache fields: $set when present in the upstream entry, $unset
    // when absent so a subsequent refresh that omits a cache rate
    // doesn't leave stale pending cache values on the row. Without
    // this branch, approve would later apply a stale pending cache
    // rate that upstream stopped reporting. (Copilot review.)
    const pendingUnset: Record<string, ''> = {}
    if (entry.cacheWriteCentsPer1M !== undefined) {
      pendingSet.pendingCacheWriteCentsPer1M = entry.cacheWriteCentsPer1M
    } else {
      pendingUnset.pendingCacheWriteCentsPer1M = ''
    }
    if (entry.cacheReadCentsPer1M !== undefined) {
      pendingSet.pendingCacheReadCentsPer1M = entry.cacheReadCentsPer1M
    } else {
      pendingUnset.pendingCacheReadCentsPer1M = ''
    }
    const update: Record<string, unknown> = { $set: pendingSet }
    if (Object.keys(pendingUnset).length > 0) update.$unset = pendingUnset
    const result = await ModelPricing.updateOne(
      {
        namePattern: entry.namePattern,
        provider: entry.provider,
        _source: source,
      },
      update,
    )
    return result.matchedCount > 0 ? 'stashed' : 'skipped'
  }

  async approveModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    const ModelPricing = getModelPricingModel()
    const now = new Date()
    // Atomic copy-pending-to-live + clear-pending via an aggregation
    // pipeline update. Without the pipeline shape, a read-then-write
    // pair races against any concurrent refresh tick that overwrites
    // pending — approve would apply the stale read AND `$unset` the
    // newer pending values, losing them silently. The pipeline reads
    // the row's CURRENT pending values inside Mongo and writes them in
    // the same operation, so a concurrent refresh either lands fully
    // before our op (we read the new values) or fully after (it
    // overwrites our $unset with fresh pending). No interleaving.
    // (Copilot review.)
    return ModelPricing.findOneAndUpdate(
      { _id: id, pendingProposedAt: { $exists: true } },
      [
        {
          $set: {
            inputCentsPer1M: {
              $ifNull: ['$pendingInputCentsPer1M', '$inputCentsPer1M'],
            },
            outputCentsPer1M: {
              $ifNull: ['$pendingOutputCentsPer1M', '$outputCentsPer1M'],
            },
            cacheReadCentsPer1M: {
              $ifNull: ['$pendingCacheReadCentsPer1M', '$cacheReadCentsPer1M'],
            },
            cacheWriteCentsPer1M: {
              $ifNull: ['$pendingCacheWriteCentsPer1M', '$cacheWriteCentsPer1M'],
            },
            effectiveFrom: now,
            updatedAt: now,
          },
        },
        {
          $unset: [
            'pendingInputCentsPer1M',
            'pendingOutputCentsPer1M',
            'pendingCacheReadCentsPer1M',
            'pendingCacheWriteCentsPer1M',
            'pendingProposedAt',
          ],
        },
      ],
      { new: true, lean: true },
    )
  }

  async rejectModelPricingPendingSwing(id: string): Promise<IModelPricing | null> {
    const ModelPricing = getModelPricingModel()
    const now = new Date()
    return ModelPricing.findByIdAndUpdate(
      id,
      {
        $set: { updatedAt: now },
        $unset: {
          pendingInputCentsPer1M: '',
          pendingOutputCentsPer1M: '',
          pendingCacheReadCentsPer1M: '',
          pendingCacheWriteCentsPer1M: '',
          pendingProposedAt: '',
        },
      },
      { new: true, lean: true },
    )
  }

  async restampLegacyCatalogProvenance(): Promise<number> {
    const ModelPricing = getModelPricingModel()
    // Target only the rows LiteLLM used to own for the OpenRouter
    // namespace. `_source: 'litellm'` excludes discovery placeholders by
    // construction; the `^openrouter:` anchor scopes it to the namespace
    // the dedicated source now owns. Idempotent: after the first pass no
    // matching rows remain, so re-runs update zero.
    const result = await ModelPricing.updateMany(
      { namePattern: { $regex: /^openrouter:/ }, _source: 'litellm' },
      { $set: { _source: 'openrouter', updatedAt: new Date() } },
    )
    return result.modifiedCount
  }

  /**
   * Delete every catalog row the active policy excludes.
   *
   * Deleting rather than retiring. Retirement exists and was the
   * obvious reuse, but a retired row is still in the database and still comes
   * back from `listModelPricing()` — only the admin GET uses the live-only
   * reader. That satisfies "hidden" and fails "not present", which is the
   * whole requirement here.
   *
   * Also not routed through `applyModelPricingRetirement`: its caller guards a
   * sweep with a 10% circuit breaker, and excluded rows are far more than a
   * tenth of the OpenRouter catalog, so that guard would abort exactly the
   * sweep this is for.
   *
   * Classifies in memory rather than in the query because origin is a name
   * lookup over a static map, not a stored field — there is nothing to match
   * on server-side.
   */
  async purgeExcludedOriginModelPricing(): Promise<ExcludedOriginPurgeResult> {
    const empty: ExcludedOriginPurgeResult = {
      removedExcludedCountry: 0,
      removedUnknownOrigin: 0,
      sample: [],
    }
    if (!isOriginPolicyActive()) return empty

    const ModelPricing = getModelPricingModel()
    const rows = await ModelPricing.find({}, { _id: 1, namePattern: 1 }).lean().exec()

    const doomed: string[] = []
    const sample: string[] = []
    let removedExcludedCountry = 0
    let removedUnknownOrigin = 0

    for (const row of rows as Array<{ _id: string; namePattern: string }>) {
      const { country } = originOf(row.namePattern)
      const unknown = country === 'unknown'
      if (!unknown && !EXCLUDED_COUNTRIES.has(country)) continue
      doomed.push(row._id)
      if (unknown) removedUnknownOrigin += 1
      else removedExcludedCountry += 1
      // A bounded sample, not every id: this can be hundreds of rows, and a
      // boot log nobody can scroll past is its own problem. Same shape the
      // retirement breaker already uses when it reports an aborted sweep.
      if (sample.length < PURGE_SAMPLE_SIZE) sample.push(row.namePattern)
    }

    if (doomed.length > 0) {
      await ModelPricing.deleteMany({ _id: { $in: doomed } }).exec()
    }
    return { removedExcludedCountry, removedUnknownOrigin, sample }
  }

  async ensureModelPricingDiscovered(
    entry: ModelPricingDiscoveryInput,
  ): Promise<'inserted' | 'exists' | 'refused'> {
    const ModelPricing = getModelPricingModel()
    // Discovery is the path that used to write the very models the
    // policy refuses: `resolveAgentConfig` fired this before it checked. That
    // ordering is fixed too, but the guard stays as the layer below it.
    if (this.policyExcludes(entry.namePattern)) return 'refused'
    const now = new Date()
    // Try to insert a placeholder. The unique index makes this
    // race-safe — two concurrent agent boots resolve to one insert
    // + one benign duplicate-key error.
    try {
      await ModelPricing.create({
        _id: randomUUID(),
        namePattern: entry.namePattern,
        provider: entry.provider,
        inputCentsPer1M: 0,
        outputCentsPer1M: 0,
        effectiveFrom: now,
        _unpriced: true,
          _source: 'discovery',
        discoveredAt: now,
        discoveredSource: entry.discoveredSource,
        createdAt: now,
        updatedAt: now,
      })
      return 'inserted'
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) return 'exists'
      throw err
    }
  }

  async getModelPricing(
    namePattern: string,
    provider: string | null,
  ): Promise<IModelPricing | null> {
    const ModelPricing = getModelPricingModel()
    // Try exact `(namePattern, provider)` first; if no match and a
    // provider was supplied, fall back to the any-provider row
    // (`provider: null`). This mirrors Phoenix's blank-provider
    // semantics and lets operators publish a single rate that
    // covers every adapter for a given model.
    const exact = await ModelPricing.findOne({ namePattern, provider }).lean<IModelPricing>().exec()
    if (exact) return exact
    if (provider !== null) {
      return ModelPricing.findOne({ namePattern, provider: null }).lean<IModelPricing>().exec()
    }
    return null
  }

  async listModelPricing(): Promise<IModelPricing[]> {
    const ModelPricing = getModelPricingModel()
    return ModelPricing.find({}).lean<IModelPricing[]>().exec()
  }

  async listLiveModelPricing(): Promise<IModelPricing[]> {
    const ModelPricing = getModelPricingModel()
    // `$exists: false` rather than `{ $eq: null }`: every row from before
    // retirement existed simply has no such field, and those are live.
    return ModelPricing.find({ _retiredAt: { $exists: false } }).lean<IModelPricing[]>().exec()
  }

  async listRetiredModelPricing(): Promise<RetiredModelSummary[]> {
    const ModelPricing = getModelPricingModel()
    const docs = await ModelPricing
      .find({ _retiredAt: { $exists: true } }, { namePattern: 1, _retiredReason: 1, _retiredAt: 1 })
      .lean<Array<{ namePattern: string; _retiredReason?: 'delisted' | 'noFixedPrice'; _retiredAt: Date }>>()
      .exec()
    return docs.map(d => ({
      namePattern: d.namePattern,
      // A row retired before the reason existed reads as delisted, which is
      // the overwhelmingly common case and never claims more than it knows.
      reason: d._retiredReason ?? 'delisted',
      retiredAt: d._retiredAt,
    }))
  }

  async applyModelPricingRetirement(
    input: ModelPricingRetirementInput,
  ): Promise<{ retired: number; restored: number }> {
    const ModelPricing = getModelPricingModel()
    let retired = 0
    let restored = 0

    // Grouped by reason so each group is one query rather than one per model —
    // a delisting pass can name dozens.
    const byReason = new Map<'delisted' | 'noFixedPrice', string[]>()
    for (const r of input.retire) {
      const list = byReason.get(r.reason) ?? []
      list.push(r.namePattern)
      byReason.set(r.reason, list)
    }
    for (const [reason, names] of byReason) {
      if (names.length === 0) continue
      // `_retiredAt: { $exists: false }` in the filter makes this idempotent:
      // re-running a pass does not restamp an already-retired row with a newer
      // date, so the timestamp stays the moment it actually retired.
      const res = await ModelPricing.updateMany(
        { namePattern: { $in: names }, _retiredAt: { $exists: false } },
        { $set: { _retiredAt: input.when, _retiredReason: reason } },
      ).exec()
      retired += res.modifiedCount ?? 0
    }

    if (input.restore.length > 0) {
      const res = await ModelPricing.updateMany(
        { namePattern: { $in: [...input.restore] }, _retiredAt: { $exists: true } },
        { $unset: { _retiredAt: '', _retiredReason: '', _missedRefreshes: '' } },
      ).exec()
      restored += res.modifiedCount ?? 0
    }

    return { retired, restored }
  }

  async recordModelPricingChecked(input: ModelPricingCheckedInput): Promise<number> {
    if (input.namePatterns.length === 0) return 0
    const ModelPricing = getModelPricingModel()
    // Matched by name and source, not by name and provider. One name can
    // carry two rows priced for different adapters, and one upstream entry
    // covers both of them, so both were genuinely checked.
    const result = await ModelPricing.updateMany(
      { namePattern: { $in: [...input.namePatterns] }, _source: input.source },
      { $set: { lastCheckedAt: input.when } },
    ).exec()
    return result.matchedCount
  }

  async recordModelPricingListed(input: ModelPricingListedInput): Promise<number> {
    const ModelPricing = getModelPricingModel()
    const underPrefix = { $regex: prefixPattern(input.prefix) }
    if (input.namePatterns.length > 0) {
      const noFixedPrice = new Set(input.noFixedPrice ?? [])
      // Any row counts, retired included: a retired model stays retired.
      const existing = new Set(
        (await ModelPricing.find({ namePattern: { $in: [...input.namePatterns] } }, { namePattern: 1 })
          .lean<Array<{ namePattern: string }>>()
          .exec()).map(r => r.namePattern),
      )
      for (const namePattern of input.namePatterns) {
        if (existing.has(namePattern) || noFixedPrice.has(namePattern)) continue
        await this.ensureModelPricingDiscovered({ namePattern, provider: null, discoveredSource: 'supplierListing' })
      }
    }
    // Matched by name alone, not by source: a supplier's rows can come
    // from more than one catalog (an `openai:` row is usually the rate
    // card's), and the supplier's own list speaks for all of them.
    const listed = input.namePatterns.length === 0
      ? { matchedCount: 0 }
      : await ModelPricing.updateMany(
        { namePattern: { $in: [...input.namePatterns] } },
        { $set: { listedBySupplierAt: input.when } },
      ).exec()
    await ModelPricing.updateMany(
      {
        namePattern: { ...underPrefix, $nin: [...input.namePatterns] },
        listedBySupplierAt: { $exists: true },
      },
      { $unset: { listedBySupplierAt: '' } },
    ).exec()
    return listed.matchedCount
  }

  async writeModelPricingCommunityDetails(writes: readonly ModelPricingCommunityWrite[]): Promise<number> {
    if (writes.length === 0) return 0
    const ModelPricing = getModelPricingModel()
    const ops = writes.map(w => {
      const set: Record<string, unknown> = {}
      const unset: Record<string, ''> = {}
      for (const field of COMMUNITY_DETAIL_FIELDS) {
        if (w[field] !== undefined) set[field] = w[field]
        else unset[field] = ''
      }
      const update: Record<string, unknown> = {}
      if (Object.keys(set).length > 0) update.$set = set
      if (Object.keys(unset).length > 0) update.$unset = unset
      return { updateOne: { filter: { _id: w.id }, update } }
    })
    const result = await ModelPricing.bulkWrite(ops as Parameters<typeof ModelPricing.bulkWrite>[0], { ordered: false })
    return result.modifiedCount
  }

  async recordSupplierListing(input: {
    supplier: string
    outcome: SupplierListingOutcome
    ids?: readonly string[]
    at: Date
  }): Promise<void> {
    const set: Record<string, unknown> = { outcome: input.outcome, at: input.at }
    // A failed listing keeps the last good list: the dates on the price rows
    // stay too, and the two must agree.
    if (input.outcome === 'listed') {
      const ids = [...(input.ids ?? [])]
      set.ids = ids
      set.listedCount = ids.length
      set.listedAt = input.at
    }
    await getSupplierListingModel().updateOne(
      { _id: input.supplier },
      input.outcome === 'listed'
        ? { $set: set }
        : { $set: set, $setOnInsert: { listedCount: 0, ids: [] } },
      { upsert: true },
    ).exec()
  }

  async listSupplierListings(): Promise<ISupplierListing[]> {
    return getSupplierListingModel().find({}).lean<ISupplierListing[]>().exec()
  }

  async backfillSupplierListingsFromDates(): Promise<number> {
    const existing = new Set(
      (await getSupplierListingModel().find({}, { _id: 1 }).lean<Array<{ _id: string }>>().exec()).map(r => r._id),
    )
    const rows = await getModelPricingModel()
      .find({ listedBySupplierAt: { $exists: true } }, { namePattern: 1, listedBySupplierAt: 1 })
      .lean<Array<{ namePattern: string; listedBySupplierAt: Date }>>()
      .exec()
    const bySupplier = new Map<string, { ids: string[]; at: Date }>()
    for (const r of rows) {
      const supplier = r.namePattern.slice(0, r.namePattern.indexOf(':'))
      if (!supplier || existing.has(supplier)) continue
      const entry = bySupplier.get(supplier) ?? { ids: [], at: r.listedBySupplierAt }
      entry.ids.push(r.namePattern)
      if (r.listedBySupplierAt > entry.at) entry.at = r.listedBySupplierAt
      bySupplier.set(supplier, entry)
    }
    for (const [supplier, { ids, at }] of bySupplier) {
      // Insert only: a record written meanwhile by a real listing wins.
      await getSupplierListingModel().updateOne(
        { _id: supplier },
        { $setOnInsert: { outcome: 'listed', at, listedAt: at, ids, listedCount: ids.length } },
        { upsert: true },
      ).exec()
    }
    return bySupplier.size
  }

  async recordModelPricingSightings(input: ModelPricingSightingInput): Promise<void> {
    const ModelPricing = getModelPricingModel()

    if (input.present.length > 0) {
      await ModelPricing.updateMany(
        { namePattern: { $in: [...input.present] } },
        { $unset: { _missedRefreshes: '' } },
      ).exec()
    }

    // Grouped by count so this is one query per distinct value (in practice
    // one or two), not one per model.
    const byCount = new Map<number, string[]>()
    for (const m of input.missed) {
      const list = byCount.get(m.missedRefreshes) ?? []
      list.push(m.namePattern)
      byCount.set(m.missedRefreshes, list)
    }
    for (const [count, names] of byCount) {
      if (names.length === 0) continue
      await ModelPricing.updateMany(
        { namePattern: { $in: names } },
        { $set: { _missedRefreshes: count } },
      ).exec()
    }
  }

  async aggregateInUseModels(): Promise<InUseModelRow[]> {
    const RunMetrics = getRunMetricsModel()
    // `$ifNull` coerces a missing / null `byModel` to `{}` so legacy
    // or partial docs (e.g. a future schema change, or a manually
    // inserted row) don't crash `$objectToArray` and 500 the whole
    // coverage endpoint. `$objectToArray` on `{}` is `[]`, and
    // `$unwind` then drops the doc — same observable behavior as
    // "no models in this run."
    const rows = await RunMetrics.aggregate([
      { $project: { byModel: { $objectToArray: { $ifNull: ['$byModel', {}] } }, completedAt: 1 } },
      { $unwind: '$byModel' },
      {
        $group: {
          _id: '$byModel.k',
          totalTokens: { $sum: '$byModel.v.totalTokens' },
          runCount: { $sum: 1 },
          lastSeenAt: { $max: '$completedAt' },
        },
      },
      { $sort: { lastSeenAt: -1 } },
    ]).exec() as Array<{ _id: string; totalTokens: number; runCount: number; lastSeenAt: Date }>
    return rows.map((r) => ({
      modelSpec: r._id,
      totalTokens: r.totalTokens,
      runCount: r.runCount,
      lastSeenAt: r.lastSeenAt,
    }))
  }

  async countModelPricing(): Promise<number> {
    const ModelPricing = getModelPricingModel()
    return ModelPricing.countDocuments({})
  }


  async setModelPricingCapabilityOverride(
    id: string,
    capability: OverridableCapability,
    value: boolean | null,
  ): Promise<IModelPricing | null> {
    const ModelPricing = getModelPricingModel()
    const field = `${capability}Override`
    // Never touches `_source` — see the interface doc. A null
    // value unsets the field so the effective value falls back to upstream,
    // rather than storing `false`, which would read as "operator says no".
    const update = value === null
      ? { $unset: { [field]: '' }, $set: { updatedAt: new Date() } }
      : { $set: { [field]: value, updatedAt: new Date() } }
    return ModelPricing.findOneAndUpdate({ _id: id }, update, { returnDocument: 'after' })
      .lean<IModelPricing>()
      .exec()
  }

  async writeRunScore(input: RunScoreInput): Promise<void> {
    const RunScore = getRunScoreModel()
    await RunScore.updateOne(
      { runId: input.runId, testName: input.testName },
      buildRunScoreUpdate(input),
      { upsert: true },
    )
  }

  async writeRunScores(all: RunScoreInput[]): Promise<void> {
    // A row with a score that can't be saved is skipped, and the rest of
    // the batch still writes.
    const inputs = all.filter(i => RUN_SCORE_FIELDS.every(f => isStorableScore(i[f])))
    if (inputs.length < all.length) {
      console.warn(`[bi] skipped ${all.length - inputs.length} script review(s) with an unreadable score`)
    }
    if (inputs.length === 0) return
    const RunScore = getRunScoreModel()
    // `bulkWrite` over `updateOne` ops with `upsert: true` is the
    // idiomatic Mongo bulk path — one round trip instead of N,
    // significantly faster than awaiting `writeRunScore` per row.
    // Suitable for the auditor's per-script batches (~5 scores) and
    // for the larger backfill batches a future repair job might
    // emit.
    await RunScore.bulkWrite(
      inputs.map(input => ({
        updateOne: {
          filter: { runId: input.runId, testName: input.testName },
          update: buildRunScoreUpdate(input),
          upsert: true,
        },
      })),
    )
  }

  async writeCandidateScores(inputs: CandidateScoreInput[]): Promise<void> {
    if (inputs.length === 0) return
    const CandidateScore = getCandidateScoreModel()
    // Bulk idempotent upsert by (proposalId, candidateOrdinal, pass). Set-
    // or-unset each optional field one at a time — a field omitted from
    // this enumeration is silently never written. Present
    // scores are finite-coerced for the same reason RunPlanScore does it: a
    // persisted NaN would poison the per-dimension BI aggregations even
    // though the row writes.
    await CandidateScore.bulkWrite(
      inputs.map(input => {
        const setFields: Record<string, unknown> = {
          workspaceId: input.workspaceId,
          candidateName: input.candidateName,
          intent: input.intent,
          evidence: input.evidence,
          schemaVersion: input.schemaVersion,
        }
        const unsetFields: Record<string, unknown> = {}
        // A not-graded pass is written with its mark and NO scores. The
        // sanitizers would turn its missing numbers into 0, which reads as a
        // real, very low grade. A re-grade flips a row either way, so each
        // branch clears what the other one sets.
        // Scores that can't be saved count as not graded, never as 0.
        if (input.notGraded || !isStorableScore(input.requirementsFidelity) || !isStorableScore(input.testability) || !isStorableComposite(input.cqi)) {
          setFields.notGraded = true
          unsetFields.requirementsFidelity = ''
          unsetFields.testability = ''
          unsetFields.cqi = ''
        } else {
          setFields.requirementsFidelity = input.requirementsFidelity
          setFields.testability = input.testability
          setFields.cqi = sanitizeCompositeScore(input.cqi ?? Number.NaN, 'cqi')
          unsetFields.notGraded = ''
        }
        // A test graded again may be changed this time, or its source shown
        // whole, so a stale mark goes.
        if (input.sameGrade) setFields.sameGrade = true
        else unsetFields.sameGrade = ''
        if (input.sourceTooLong) setFields.sourceTooLong = true
        else unsetFields.sourceTooLong = ''
        // candidateTestId is a nullable soft FK: `null` (dropped) is a
        // meaningful value, so $set it whenever it is defined and only
        // $unset when the caller left it undefined.
        if (input.candidateTestId !== undefined) setFields.candidateTestId = input.candidateTestId
        else unsetFields.candidateTestId = ''
        // why a test was not saved. Unset when absent, so a regrade
        // that now saves the test, or no longer knows why, drops a stale one.
        if (input.notSavedBy !== undefined) setFields.notSavedBy = input.notSavedBy
        else unsetFields.notSavedBy = ''
        if (input.notSavedReason !== undefined) setFields.notSavedReason = input.notSavedReason
        else unsetFields.notSavedReason = ''
        if (input.applicationId !== undefined) setFields.applicationId = input.applicationId
        else unsetFields.applicationId = ''
        if (input.variantId !== undefined) setFields.variantId = input.variantId
        else unsetFields.variantId = ''
        if (input.producedByModel !== undefined) setFields.producedByModel = input.producedByModel
        else unsetFields.producedByModel = ''
        // Per-proposal, per-pass tokens + cost. Enumerated
        // here or they'd never write. `proposalPassCostCents` is
        // set-or-unset like `candidateTestId`: `null` (unpriced) is a
        // meaningful value that must not read as free, so $set it when the
        // caller provides it and only $unset when it is truly absent.
        if (input.proposalPassTokens !== undefined) setFields.proposalPassTokens = input.proposalPassTokens
        else unsetFields.proposalPassTokens = ''
        if (input.proposalPassCostCents !== undefined) setFields.proposalPassCostCents = input.proposalPassCostCents
        else unsetFields.proposalPassCostCents = ''
        const update: Record<string, unknown> = {
          $setOnInsert: {
            _id: randomUUID(),
            proposalId: input.proposalId,
            candidateOrdinal: input.candidateOrdinal,
            pass: input.pass,
            createdAt: new Date(),
          },
          $set: setFields,
        }
        if (Object.keys(unsetFields).length > 0) update.$unset = unsetFields
        return {
          updateOne: {
            filter: {
              proposalId: input.proposalId,
              candidateOrdinal: input.candidateOrdinal,
              pass: input.pass,
            },
            update,
            upsert: true,
          },
        }
      }),
    )
  }

  async findRunScoresByRunId(runId: string): Promise<IRunScore[]> {
    const RunScore = getRunScoreModel()
    const rows = await RunScore.find({ runId }).sort({ testName: 1 }).lean<IRunScore[]>().exec()
    return rows.map(withRunScoreFlagDefaults)
  }

  async findRunScores(filter: RunScoreFilter): Promise<IRunScore[]> {
    const RunScore = getRunScoreModel()
    const query: Record<string, unknown> = {}
    if (filter.workspaceIds) {
      if (filter.workspaceIds.length === 0) return []
      query.workspaceId = { $in: [...filter.workspaceIds] }
    } else if (filter.workspaceId) {
      query.workspaceId = filter.workspaceId
    }
    if (filter.applicationId) query.applicationId = filter.applicationId
    if (filter.variantId) query.variantId = filter.variantId
    if (filter.testName) query.testName = filter.testName
    if (filter.createdAfter || filter.createdBefore) {
      const range: Record<string, Date> = {}
      if (filter.createdAfter) range.$gte = filter.createdAfter
      if (filter.createdBefore) range.$lte = filter.createdBefore
      query.createdAt = range
    }
    if (filter.hasGeneratedByModel) {
      // Existence + non-empty in one clause. Legacy rows from before model
      // attribution have no `generatedByModel` field at all; rows where the
      // generator wrote it carry a non-empty `provider:slug` string.
      query.generatedByModel = { $exists: true, $ne: '' }
    }
    // Exact-model row filter pushed to the DB (overrides the
    // existence clause above when both are set; the concrete value
    // implies existence). Cap-safe: only matching rows count toward `limit`.
    if (filter.generatedByModel) query.generatedByModel = filter.generatedByModel
    const limit = filter.limit ?? 100
    const rows = await RunScore.find(query).sort({ createdAt: -1 }).limit(limit).lean<IRunScore[]>().exec()
    return rows.map(withRunScoreFlagDefaults)
  }

  async writeRunPlanScore(input: RunPlanScoreInput): Promise<void> {
    const RunPlanScore = getRunPlanScoreModel()
    // Upsert by runId — one document per audited run. A retry of the
    // same audit overwrites the prior write (matches Phoenix's score
    // overwrite semantics + the RunScore upsert pattern). $setOnInsert
    // carries the immutable identity bits; $set carries everything
    // else so a re-write picks up corrected scores end-to-end.
    const setFields: Record<string, unknown> = {
      workspaceId: input.workspaceId,
      // Only the request summary: a judge answer can still carry the old
      // plan-wide objective words, and a new review keeps them per test.
      // An older-shape answer's words go back where older reviews keep them.
      evidence: {
        requestSummary: input.evidence.requestSummary,
        ...(input.planWideObjective?.evidence ? { objectiveEvidence: input.planWideObjective.evidence } : {}),
      },
      ...(input.planWideObjective ? { objectiveCompletion: storableScore(input.planWideObjective.score, 'objectiveCompletion') } : {}),
      pqi: sanitizeCompositeScore(input.pqi, 'pqi'),
      // A test row that can't be saved refuses the whole plan: its PQI
      // arrives already computed, so dropping the row here would leave a
      // total that still counts it. The audit filters and computes first.
      tests: input.tests.map(t => ({
        ...t,
        ...(input.planWideObjective ? {} : { objectiveCompletion: storableScore(t.objectiveCompletion, 'objectiveCompletion') }),
        oracleQuality: storableScore(t.oracleQuality, 'oracleQuality'),
        stepExecutability: storableScore(t.stepExecutability, 'stepExecutability'),
      })),
      flags: input.flags,
      schemaVersion: input.schemaVersion,
    }
    // Every review now scores the objective per test, so an overwrite of an
    // older row for the same run must not leave its plan-wide score behind.
    // (`evidence` is set whole, which drops its old evidence line.)
    const unsetFields: Record<string, unknown> = input.planWideObjective ? {} : { objectiveCompletion: '' }
    if (input.applicationId !== undefined) setFields.applicationId = input.applicationId
    else unsetFields.applicationId = ''
    if (input.variantId !== undefined) setFields.variantId = input.variantId
    else unsetFields.variantId = ''
    // FK: $set when present, $unset when absent. Without the $unset,
    // a retry where the AgentExecution write failed would leave the
    // old FK in place — producing a stale join pointing at the prior
    // attempt's auditor row.
    if (input.auditorExecutionId !== undefined) setFields.auditorExecutionId = input.auditorExecutionId
    else unsetFields.auditorExecutionId = ''
    if (input.planningTokens !== undefined) setFields.planningTokens = input.planningTokens
    else unsetFields.planningTokens = ''
    // Set-or-unset, matching the token field above. These builders
    // enumerate optional fields one at a time, so a field omitted here is
    // silently never written no matter how correct the model and the
    // auditor stage are.
    if (input.planningDurationMs !== undefined) setFields.planningDurationMs = input.planningDurationMs
    else unsetFields.planningDurationMs = ''
    // Per-artifact cost stamped at audit time. Enumerated here like
    // every other optional field — a field left out of this list is silently
    // never written, and nothing fails.
    if (input.planningCostCents !== undefined) setFields.planningCostCents = input.planningCostCents
    else unsetFields.planningCostCents = ''
    const updateDoc: Record<string, unknown> = {
      $setOnInsert: { _id: randomUUID(), runId: input.runId, createdAt: new Date() },
      $set: setFields,
    }
    if (Object.keys(unsetFields).length > 0) updateDoc.$unset = unsetFields
    await RunPlanScore.updateOne({ runId: input.runId }, updateDoc, { upsert: true })
  }

  async findRunPlanScoreByRunId(runId: string): Promise<IRunPlanScore | null> {
    const RunPlanScore = getRunPlanScoreModel()
    return RunPlanScore.findOne({ runId }).lean<IRunPlanScore | null>().exec()
  }

  async findRunPlanScores(filter: RunPlanScoreFilter): Promise<IRunPlanScore[]> {
    const RunPlanScore = getRunPlanScoreModel()
    const query: Record<string, unknown> = {}
    if (filter.workspaceIds) {
      if (filter.workspaceIds.length === 0) return []
      query.workspaceId = { $in: [...filter.workspaceIds] }
    } else if (filter.workspaceId) {
      query.workspaceId = filter.workspaceId
    }
    if (filter.applicationId) query.applicationId = filter.applicationId
    if (filter.variantId) query.variantId = filter.variantId
    if (filter.createdAfter || filter.createdBefore) {
      const range: Record<string, Date> = {}
      if (filter.createdAfter) range.$gte = filter.createdAfter
      if (filter.createdBefore) range.$lte = filter.createdBefore
      query.createdAt = range
    }
    // Pre-narrow to the runs that used the selected model (the
    // planner model lives on AgentExecution, not here). Empty → no docs.
    if (filter.runIds) {
      if (filter.runIds.length === 0) return []
      query.runId = { $in: [...filter.runIds] }
    }
    const limit = filter.limit ?? 100
    return RunPlanScore.find(query).sort({ createdAt: -1 }).limit(limit).lean<IRunPlanScore[]>().exec()
  }

  async findCandidateScores(filter: CandidateScoreFilter): Promise<ICandidateScore[]> {
    const CandidateScore = getCandidateScoreModel()
    const query: Record<string, unknown> = {}
    if (filter.workspaceIds) {
      if (filter.workspaceIds.length === 0) return []
      query.workspaceId = { $in: [...filter.workspaceIds] }
    } else if (filter.workspaceId) {
      query.workspaceId = filter.workspaceId
    }
    if (filter.applicationId) query.applicationId = filter.applicationId
    if (filter.variantId) query.variantId = filter.variantId
    if (filter.createdAfter || filter.createdBefore) {
      const range: Record<string, Date> = {}
      if (filter.createdAfter) range.$gte = filter.createdAfter
      if (filter.createdBefore) range.$lte = filter.createdBefore
      query.createdAt = range
    }
    // The producing model is stamped on the row, so this
    // pushes to the DB (cap-safe), unlike the plan filter's AgentExecution
    // pre-narrow. `pass` narrows to one pass (charts use 'refiner').
    if (filter.producedByModel) query.producedByModel = filter.producedByModel
    if (filter.pass) query.pass = filter.pass
    if (filter.proposalIds) {
      if (filter.proposalIds.length === 0) return []
      query.proposalId = { $in: [...filter.proposalIds] }
    }
    // Survivor lookup by persisted test id. The partial index on
    // candidateTestId ($type:'string') serves this; null-carrying dropped
    // rows never match, which is the intended "survivors only" behavior.
    if (filter.candidateTestIds) {
      if (filter.candidateTestIds.length === 0) return []
      query.candidateTestId = { $in: [...filter.candidateTestIds] }
    }
    const limit = filter.limit ?? 100
    return CandidateScore.find(query).sort({ createdAt: -1 }).limit(limit).lean<ICandidateScore[]>().exec()
  }

  async aggregateCandidatePassStats(proposalIds: readonly string[]): Promise<CandidatePassStat[]> {
    if (proposalIds.length === 0) return []
    const CandidateScore = getCandidateScoreModel()
    // Group per (proposalId, pass): count is the exact candidate count (the
    // divisor), costCents the pass's whole-proposal cost (identical on every
    // row, so $max just picks it — and returns null when every row is null,
    // i.e. the pass's model was unpriced). Cap-free by construction.
    const rows = (await CandidateScore.aggregate([
      { $match: { proposalId: { $in: [...proposalIds] } } },
      {
        $group: {
          _id: { proposalId: '$proposalId', pass: '$pass' },
          count: { $sum: 1 },
          costCents: { $max: '$proposalPassCostCents' },
        },
      },
    ]).exec()) as Array<{
      _id: { proposalId: string; pass: 'proposer' | 'refiner' }
      count: number
      costCents: number | null
    }>
    return rows.map(r => ({
      proposalId: r._id.proposalId,
      pass: r._id.pass,
      count: r.count,
      costCents: r.costCents ?? null,
    }))
  }

  async writeRunHealScore(input: RunHealScoreInput): Promise<void> {
    const RunHealScore = getRunHealScoreModel()
    await RunHealScore.updateOne(
      { runId: input.runId, testName: input.testName },
      buildRunHealScoreUpdate(input),
      { upsert: true },
    )
  }

  async findRunHealScoresByRunId(runId: string): Promise<IRunHealScore[]> {
    const RunHealScore = getRunHealScoreModel()
    const rows = await RunHealScore.find({ runId }).sort({ testName: 1 }).lean<IRunHealScore[]>().exec()
    return rows.map(withRunHealScoreFlagDefaults)
  }

  async findReviewsForTests(scope: { workspaceId: string; variantId: string; testCaseIds: readonly string[] }): Promise<Map<string, TestReviews>> {
    const out = new Map<string, TestReviews>()
    if (scope.testCaseIds.length === 0) return out
    const ids = [...scope.testCaseIds]
    const where = { workspaceId: scope.workspaceId, variantId: scope.variantId, testCaseId: { $in: ids } }
    // Each test's newest run is picked in the database, over its whole
    // history, then every row of that run is read. No cap: a cap on the
    // history could leave a test's newest review out, or cut a group short
    // and change the lowest score shown.
    //
    // Two runs saved in the same millisecond tie on `createdAt`, and Mongo's
    // sort keeps no order between equal keys, so the pick could change from
    // one load to the next. The lowest `runId` breaks the tie, so the same
    // run wins every time.
    const newestRuns = (model: typeof RunScoreModel | typeof RunHealScoreModel) => model.aggregate<{ _id: string; runId: string; createdAt: Date }>([
      { $match: where },
      { $sort: { createdAt: -1, runId: 1 } },
      { $group: { _id: '$testCaseId', runId: { $first: '$runId' }, createdAt: { $first: '$createdAt' } } },
    ]).exec()
    const rowsOf = async <R extends { testCaseId?: string; runId: string }>(model: typeof RunScoreModel | typeof RunHealScoreModel, runs: Array<{ _id: string; runId: string; createdAt: Date }>) => {
      if (runs.length === 0) return new Map<string, { runId: string; createdAt: Date; rows: R[] }>()
      // In no set order: the Tests page puts a script's tests in order
      // (`orderedRows` in testReviews.ts), which needs the code as it is now.
      const rows = await (model as typeof RunScoreModel).find({ workspaceId: scope.workspaceId, variantId: scope.variantId, $or: runs.map(r => ({ testCaseId: r._id, runId: r.runId })) }).lean<R[]>().exec()
      return new Map(runs.map(r => [r._id, { runId: r.runId, createdAt: r.createdAt, rows: rows.filter(row => row.testCaseId === r._id && row.runId === r.runId) }]))
    }
    const RunScoreModel = getRunScoreModel()
    const RunHealScoreModel = getRunHealScoreModel()
    const [writtenRuns, repairRuns, plans] = await Promise.all([
      newestRuns(RunScoreModel),
      newestRuns(RunHealScoreModel),
      // Each test's newest plan row, picked the same way. One plan can list
      // a test twice; then its first entry in the plan's `tests` list wins.
      getRunPlanScoreModel().aggregate<{ _id: string; runId: string; createdAt: Date; row: RunPlanScoreTest }>([
        { $match: { workspaceId: scope.workspaceId, variantId: scope.variantId, 'tests.testCaseId': { $in: ids } } },
        { $unwind: { path: '$tests', includeArrayIndex: 'testIndex' } },
        { $match: { 'tests.testCaseId': { $in: ids } } },
        { $sort: { createdAt: -1, runId: 1, testIndex: 1 } },
        { $group: { _id: '$tests.testCaseId', runId: { $first: '$runId' }, createdAt: { $first: '$createdAt' }, row: { $first: '$tests' } } },
      ]).exec(),
    ])
    const [writtenGroups, repairGroupsRaw] = await Promise.all([
      rowsOf<IRunScore>(RunScoreModel, writtenRuns),
      rowsOf<IRunHealScore>(RunHealScoreModel, repairRuns),
    ])
    const repairGroups = new Map([...repairGroupsRaw].map(([id, g]) => [id, { ...g, rows: g.rows.map(withRunHealScoreFlagDefaults) }]))
    for (const id of ids) {
      const w = writtenGroups.get(id)
      const r = repairGroups.get(id)
      // A repair saved at the same moment as a written review wins.
      const script: ScriptReviewGroup | undefined = w && (!r || w.createdAt > r.createdAt)
        ? { source: 'written', ...w }
        : r ? { source: 'repair', ...r } : undefined
      if (script) out.set(id, { script })
    }
    for (const p of plans) {
      out.set(p._id, { ...(out.get(p._id) ?? {}), plan: { runId: p.runId, createdAt: p.createdAt, row: p.row } })
    }
    return out
  }

  async findRunHealScores(filter: RunHealScoreFilter): Promise<IRunHealScore[]> {
    const RunHealScore = getRunHealScoreModel()
    const query: Record<string, unknown> = {}
    if (filter.workspaceIds) {
      if (filter.workspaceIds.length === 0) return []
      query.workspaceId = { $in: [...filter.workspaceIds] }
    } else if (filter.workspaceId) {
      query.workspaceId = filter.workspaceId
    }
    if (filter.applicationId) query.applicationId = filter.applicationId
    if (filter.variantId) query.variantId = filter.variantId
    if (filter.testName) query.testName = filter.testName
    if (filter.createdAfter || filter.createdBefore) {
      const range: Record<string, Date> = {}
      if (filter.createdAfter) range.$gte = filter.createdAfter
      if (filter.createdBefore) range.$lte = filter.createdBefore
      query.createdAt = range
    }
    // Exact healer-model row filter pushed to the DB (cap-safe).
    if (filter.healedByModel) query.healedByModel = filter.healedByModel
    const limit = filter.limit ?? 100
    const rows = await RunHealScore.find(query).sort({ createdAt: -1 }).limit(limit).lean<IRunHealScore[]>().exec()
    return rows.map(withRunHealScoreFlagDefaults)
  }

  async writeAgentExecution(input: AgentExecutionInput): Promise<IAgentExecution> {
    // Discriminator invariant: `stage` is set IFF `agent === 'auditor'`.
    // Mongoose schema can't easily express this conditional-required;
    // validate at the repo boundary so the unique index's discriminator
    // semantics stay correct (otherwise two auditor rows for different
    // stages could collapse, or a non-auditor row could carry a stage).
    if (input.agent === 'auditor' && !input.stage) {
      throw new Error("writeAgentExecution: agent='auditor' requires a `stage` value")
    }
    if (input.agent !== 'auditor' && input.stage !== undefined) {
      throw new Error(`writeAgentExecution: agent='${input.agent}' must not carry a 'stage' value (stage is for auditor only)`)
    }

    const AgentExecution = getAgentExecutionModel()
    // Upsert by (runId, agent, stage). `$setOnInsert` carries
    // immutable identity; `$set` carries the always-present fields;
    // `$unset` clears any optional field that's absent on this write
    // so a re-run with a narrower payload doesn't leave stale values
    // from a prior write.
    const setFields: Record<string, unknown> = {
      workspaceId: input.workspaceId,
      runType: input.runType,
      isResume: input.isResume,
      agentModel: input.agentModel,
      temperature: input.temperature,
      promptName: input.promptName,
      promptVersion: input.promptVersion,
      promptVersionId: input.promptVersionId,
      maxIterations: input.maxIterations,
      iterationsConsumed: input.iterationsConsumed,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      schemaVersion: input.schemaVersion,
    }
    const unsetFields: Record<string, unknown> = {}
    // Optional scope: $set when present, $unset when absent so a
    // retry doesn't inherit a stale id.
    if (input.applicationId !== undefined) setFields.applicationId = input.applicationId
    else unsetFields.applicationId = ''
    if (input.variantId !== undefined) setFields.variantId = input.variantId
    else unsetFields.variantId = ''
    // Optional hashes / spanId: same $set/$unset pattern. Without
    // this, a re-write that legitimately has no context hash (e.g. a
    // run whose applicationContext changed to empty) would leave the
    // old hash in place.
    if (input.toolCatalogHash !== undefined) setFields.toolCatalogHash = input.toolCatalogHash
    else unsetFields.toolCatalogHash = ''
    if (input.applicationContextHash !== undefined) setFields.applicationContextHash = input.applicationContextHash
    else unsetFields.applicationContextHash = ''
    if (input.requestInputsHash !== undefined) setFields.requestInputsHash = input.requestInputsHash
    else unsetFields.requestInputsHash = ''
    if (input.phoenixSpanId !== undefined) setFields.phoenixSpanId = input.phoenixSpanId
    else unsetFields.phoenixSpanId = ''
    // Reasoning-first capture. Same $set/$unset pattern as the
    // optional hashes above — an upsert retry with no reasoning
    // (e.g. agent retried after a failure and didn't re-emit
    // reasoning) clears the stale value rather than preserving it.
    if (input.reasoning !== undefined) setFields.reasoning = input.reasoning
    else unsetFields.reasoning = ''

    // Filter shape for the upsert: $exists:false on stage when the
    // agent isn't an auditor. Using `stage: null` in the filter
    // caused Mongo's upsert to set `stage: null` on the inserted doc
    // from the equality predicate, violating the discriminator
    // invariant (non-auditor rows must not carry stage at all).
    // $exists:false matches docs that lack the field entirely AND keeps
    // the upsert-insert from materializing a null value.
    const filter: Record<string, unknown> = { runId: input.runId, agent: input.agent }
    if (input.stage !== undefined) filter.stage = input.stage
    else filter.stage = { $exists: false }

    const updateDoc: Record<string, unknown> = {
      $setOnInsert: { _id: randomUUID(), runId: input.runId, agent: input.agent, ...(input.stage ? { stage: input.stage } : {}), createdAt: new Date() },
      $set: setFields,
    }
    if (Object.keys(unsetFields).length > 0) updateDoc.$unset = unsetFields

    const result = await AgentExecution.findOneAndUpdate(
      filter,
      updateDoc,
      { upsert: true, returnDocument: 'after', lean: true },
    ).exec() as IAgentExecution | null
    if (!result) {
      // findOneAndUpdate with upsert should always return; this is
      // defense in depth for a Mongo edge case.
      throw new Error(`writeAgentExecution: upsert returned null for (${input.runId}, ${input.agent}, ${input.stage ?? '-'})`)
    }
    return result
  }

  async findAgentExecutionsByRunId(runId: string): Promise<IAgentExecution[]> {
    const AgentExecution = getAgentExecutionModel()
    return AgentExecution.find({ runId }).sort({ startedAt: 1 }).lean<IAgentExecution[]>().exec()
  }

  async findAgentExecutionsByRunIds(runIds: readonly string[]): Promise<IAgentExecution[]> {
    if (runIds.length === 0) return []
    const AgentExecution = getAgentExecutionModel()
    return AgentExecution.find({ runId: { $in: [...runIds] } })
      .lean<IAgentExecution[]>()
      .exec()
  }
}

/** Build the update document for a `runScore` upsert. Centralized so
 * `writeRunScore` (single) and `writeRunScores` (bulk) produce
 * identical writes — and so the `$set` body is explicit about which
 * fields move on update vs. which fields are immutable identity.
 *
 * - `runId` + `testName` are filter fields; they DON'T appear in
 *   `$set` (Mongo would accept the redundant assignment but
 *   semantically these are immutable per-doc identity).
 * - `_id` and `createdAt` are `$setOnInsert` only — never overwritten
 *   on update.
 * - Optional scope fields (`applicationId`, `variantId`,
 *   `generatedByModel`) are spread conditionally so an explicit
 *   `undefined` doesn't get persisted as `{field: null}` in a
 *   Mongoose-version-dependent way. */
// Exported for test, matching `buildRunHealScoreUpdate`. These
// builders enumerate optional fields one at a time, so a field omitted
// here never persists — the failure is silent and survives a green model
// and a green auditor test, which is why the set/unset behavior is pinned
// directly rather than inferred from a higher layer.
export function buildRunScoreUpdate(input: RunScoreInput): Record<string, unknown> {
  const setFields: Record<string, unknown> = {
    workspaceId: input.workspaceId,
    evidence: input.evidence,
    behaviorCorrectness: storableScore(input.behaviorCorrectness, 'behaviorCorrectness'),
    assertionQuality: storableScore(input.assertionQuality, 'assertionQuality'),
    flakeResistance: storableScore(input.flakeResistance, 'flakeResistance'),
    locatorStrategy: storableScore(input.locatorStrategy, 'locatorStrategy'),
    maintainability: storableScore(input.maintainability, 'maintainability'),
    tqi: sanitizeCompositeScore(input.tqi, 'tqi'),
    antiPatterns: input.antiPatterns,
    schemaVersion: input.schemaVersion,
  }
  // Optional fields use $set when present, $unset when absent so a
  // retry doesn't inherit stale values.
  const unsetFields: Record<string, unknown> = {}
  if (input.applicationId !== undefined) setFields.applicationId = input.applicationId
  else unsetFields.applicationId = ''
  if (input.variantId !== undefined) setFields.variantId = input.variantId
  else unsetFields.variantId = ''
  if (input.generatedByModel !== undefined) setFields.generatedByModel = input.generatedByModel
  else unsetFields.generatedByModel = ''
  if (input.generationTokens !== undefined) setFields.generationTokens = input.generationTokens
  else unsetFields.generationTokens = ''
  // Set-or-unset, matching the token field above. See the note in
  // `writeRunPlanScore`: an omitted field here never persists.
  if (input.generationDurationMs !== undefined) setFields.generationDurationMs = input.generationDurationMs
  else unsetFields.generationDurationMs = ''
  // Per-artifact cost stamped at audit time. See the note above:
  // omitting a field from this enumeration loses it silently.
  if (input.generationCostCents !== undefined) setFields.generationCostCents = input.generationCostCents
  else unsetFields.generationCostCents = ''
  if (input.auditorExecutionId !== undefined) setFields.auditorExecutionId = input.auditorExecutionId
  else unsetFields.auditorExecutionId = ''
  // Soft FK to TestCase, set-or-unset like the other optionals so a
  // retry doesn't inherit a stale id. Omitting it here would silently drop
  // the id the per-test Cost report joins generation cost on.
  if (input.testCaseId !== undefined) setFields.testCaseId = input.testCaseId
  else unsetFields.testCaseId = ''
  if (input.scriptFingerprint !== undefined) setFields.scriptFingerprint = input.scriptFingerprint
  else unsetFields.scriptFingerprint = ''
  if (input.testIndex !== undefined) setFields.testIndex = input.testIndex
  else unsetFields.testIndex = ''
  const updateDoc: Record<string, unknown> = {
    $set: setFields,
    $setOnInsert: {
      _id: randomUUID(),
      runId: input.runId,
      testName: input.testName,
      createdAt: new Date(),
    },
  }
  if (Object.keys(unsetFields).length > 0) updateDoc.$unset = unsetFields
  return updateDoc
}

/** Build the update document for a `runHealScore` upsert.
 * Exported so the repository upsert can be unit-tested without a live
 * Mongo connection — the four upsert pitfalls this codebase has hit
 * (see below) are all observable in the produced document.
 *
 * - `runId` + `testName` are filter fields; they DON'T appear in
 *   `$set` — they're immutable per-doc identity (carried by
 *   `$setOnInsert`).
 * - `_id` and `createdAt` are `$setOnInsert` only — never overwritten
 *   on update.
 * - Optional fields (`applicationId`, `variantId`, `healedByModel`,
 *   `healingTokens`, `auditorExecutionId`) use `$set` when present and
 *   `$unset` when absent, so a retry with a narrower payload doesn't
 *   inherit stale values.
 * The healer is 4 dimensions (no N/A-able `robustnessImprovement`). */
export function buildRunHealScoreUpdate(input: RunHealScoreInput): Record<string, unknown> {
  const setFields: Record<string, unknown> = {
    workspaceId: input.workspaceId,
    evidence: input.evidence,
    intentPreservation: storableScore(input.intentPreservation, 'intentPreservation'),
    repairCorrectness: storableScore(input.repairCorrectness, 'repairCorrectness'),
    oraclePreservation: storableScore(input.oraclePreservation, 'oraclePreservation'),
    patchMinimality: storableScore(input.patchMinimality, 'patchMinimality'),
    hqi: sanitizeCompositeScore(input.hqi, 'hqi'),
    deltaFlags: input.deltaFlags,
    schemaVersion: input.schemaVersion,
  }
  // Optional fields use $set when present, $unset when absent so a
  // retry doesn't inherit stale values.
  const unsetFields: Record<string, unknown> = {}
  if (input.applicationId !== undefined) setFields.applicationId = input.applicationId
  else unsetFields.applicationId = ''
  if (input.variantId !== undefined) setFields.variantId = input.variantId
  else unsetFields.variantId = ''
  if (input.healedByModel !== undefined) setFields.healedByModel = input.healedByModel
  else unsetFields.healedByModel = ''
  if (input.scriptFingerprint !== undefined) setFields.scriptFingerprint = input.scriptFingerprint
  else unsetFields.scriptFingerprint = ''
  if (input.testIndex !== undefined) setFields.testIndex = input.testIndex
  else unsetFields.testIndex = ''
  if (input.sourceBeforeHeal !== undefined) setFields.sourceBeforeHeal = input.sourceBeforeHeal
  else unsetFields.sourceBeforeHeal = ''
  if (input.healingTokens !== undefined) setFields.healingTokens = input.healingTokens
  else unsetFields.healingTokens = ''
  // Set-or-unset, matching the token field above.
  if (input.healingDurationMs !== undefined) setFields.healingDurationMs = input.healingDurationMs
  else unsetFields.healingDurationMs = ''
  // Per-artifact cost stamped at audit time.
  if (input.healingCostCents !== undefined) setFields.healingCostCents = input.healingCostCents
  else unsetFields.healingCostCents = ''
  if (input.auditorExecutionId !== undefined) setFields.auditorExecutionId = input.auditorExecutionId
  else unsetFields.auditorExecutionId = ''
  // Soft FK to TestCase, set-or-unset like the other optionals.
  // Omitting it here would silently drop the id the per-test Cost report
  // joins heal cost on.
  if (input.testCaseId !== undefined) setFields.testCaseId = input.testCaseId
  else unsetFields.testCaseId = ''
  const updateDoc: Record<string, unknown> = {
    $set: setFields,
    $setOnInsert: {
      _id: randomUUID(),
      runId: input.runId,
      testName: input.testName,
      createdAt: new Date(),
    },
  }
  if (Object.keys(unsetFields).length > 0) updateDoc.$unset = unsetFields
  return updateDoc
}

/** True when the error is Mongo's duplicate-key error (code 11000).
 * Used by the race-safe upsert paths in `refreshModelPricingFromUpstream`
 * and `ensureModelPricingDiscovered` to detect "row was inserted by a
 * concurrent caller" and fall through gracefully rather than throw. */
function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; codeName?: unknown }
  return e.code === 11000 || e.codeName === 'DuplicateKey'
}

let _instance: MetricsRepository | null = null

/** Singleton factory. Same pattern as `getProvider()` in
 * `infrastructure/observability/index.ts` — the implementation is
 * an internal detail; call sites depend on the interface only. */
export function getMetricsRepository(): MetricsRepository {
  if (!_instance) _instance = new MongoMetricsRepository()
  return _instance
}

/** Test-only seam: reset the singleton so tests that swap a mock
 * implementation can do so without leaking state across cases. Not
 * exported for production callers. */
export function __resetMetricsRepositoryForTests(): void {
  _instance = null
}

/** Test-only seam: install a mock implementation. The
 * `ensureModelPriced` helper and the boot-seed flow read the
 * singleton; tests use this to swap an in-memory mock in. */
export function __setMetricsRepositoryForTests(impl: MetricsRepository): void {
  _instance = impl
}

/**
 * Fill flags a score row was saved without. `.lean()` returns the stored
 * document as it is and skips the schema's defaults, so a row written
 * before a flag existed has no value for it. Reading it as false here,
 * once, means every report and export sees a complete row, with no
 * migration of stored data. A flag added later gets its line here too.
 */
export function withRunScoreFlagDefaults(row: IRunScore): IRunScore {
  if (!row.antiPatterns) return row
  const antiPatterns = withFalse(row.antiPatterns, LATER_SCRIPT_FLAGS)
  return antiPatterns === row.antiPatterns ? row : { ...row, antiPatterns } as IRunScore
}

/** The heal-score twin of `withRunScoreFlagDefaults`. */
export function withRunHealScoreFlagDefaults(row: IRunHealScore): IRunHealScore {
  if (!row.deltaFlags) return row
  const deltaFlags = withFalse(row.deltaFlags, LATER_HEAL_FLAGS)
  return deltaFlags === row.deltaFlags ? row : { ...row, deltaFlags } as IRunHealScore
}

/** The script flags added after the first three, each of which an older
 * row may lack. */
const LATER_SCRIPT_FLAGS = ['wholePageVisible', 'cantFail', 'caughtCheck', 'signInPageCheck', 'yesNoCheck'] as const
/** The heal flags added after the first three. */
const LATER_HEAL_FLAGS = ['introducedWholePageVisible', 'introducedCantFail', 'introducedCaughtCheck', 'introducedSignInPageCheck', 'introducedYesNoCheck'] as const

/** The flags with each missing one read as false; the same object when
 * none is missing. */
function withFalse<T extends object>(flags: T, keys: readonly string[]): T {
  const missing = keys.filter(k => (flags as Record<string, unknown>)[k] === undefined)
  return missing.length === 0 ? flags : { ...flags, ...Object.fromEntries(missing.map(k => [k, false])) }
}
