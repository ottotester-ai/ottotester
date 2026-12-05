/**
 * Public response shapes for the test-reporting aggregation API.
 *
 * These types are the contract between the testReporting module's pure
 * query functions and the dashboard frontend. They're
 * re-exported from `application/testReporting/index.ts`.
 *
 * Convention:
 *  - `ISO8601` timestamps are serialized as strings by Express's JSON
 *    encoder; we type them as `string` here even though internally we
 *    pass `Date` objects through the aggregation. The route handler
 *    relies on the default `Date.prototype.toJSON()` serialization.
 *  - Numeric counts are integers. `passRate` and `failureRate` are
 *    floats in `[0, 1]`.
 *  - `errorType` matches `ErrorType` from `failureCategorizer.ts`
 *    (`'selector-not-found' | 'timeout' | 'assertion-failure' |
 *    'navigation-error' | 'network-error' | 'unknown'`) plus the
 *    string `'uncategorized'` we synthesize when a test failed without
 *    a recorded `errorType`. We type it as `string` here so the
 *    frontend isn't forced to recompile every time the categorizer
 *    grows a new bucket.
 */

import type { TestExecutionStatus, RunType } from '@server/db/models/TestExecution.js'
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'

// ── Shared filter type ─────────────────────────────────────────────

/**
 * Run-type filter shared by the trend / flaky endpoints. The
 * dashboard's default view of regression health is `'replay'` — discovery
 * runs would otherwise pollute the comparison baseline. `'all'`
 * is the operator escape hatch for "show me everything" debugging.
 */
export type RunTypeFilter = RunType | 'all'

/** Default filter for trend / flaky reads. `'replay'` is the customer's
 * primary use case; the dashboard's homepage view depends on this. */
export const DEFAULT_RUN_TYPE_FILTER: RunTypeFilter = 'replay'

/** Set of valid `runType` query-param string values. Route handlers
 * validate the incoming raw string against this and 400 on mismatch. */
export const VALID_RUN_TYPE_FILTERS: ReadonlySet<RunTypeFilter> = new Set([
  'discovery',
  'replay',
  'all',
])

// ── /trends ─────────────────────────────────────────────────────────

export interface TrendsRunEntry {
  runId: string
  /** ISO 8601 — serialized from `Date` by the JSON encoder. */
  createdAt: string
  /** Run-level tags — e.g. `{ release: 'v2.3' }`. The map the
   * run carries, passed through verbatim; `{}` when untagged. Keys are
   * what the user set — no `buildTag` rename. */
  tags: Record<string, string>
  /** Discovery vs replay. Echoed on every row so the frontend
   * can render mixed-mode runs (when `runType: 'all'` is requested)
   * with distinct affordances per kind. */
  runType: RunType
  totalTests: number
  passed: number
  failed: number
  skipped: number
  flaky: number
  durationMs: number
  /** `passed / totalTests`, in `[0, 1]`. Zero when `totalTests === 0`. */
  passRate: number
}

export interface TrendsResponse {
  variantId: string
  /** ISO 8601 — the earliest `createdAt` in `runs`, or `windowStart`
   * input when `runs` is empty. */
  windowStart: string
  /** ISO 8601 — the latest `createdAt` in `runs`, or `windowEnd` input
   * when `runs` is empty. */
  windowEnd: string
  /** Resolved filter applied to this response. `'replay'` is the
   * default; the route handler honors `?runType=discovery|replay|all`. */
  runType: RunTypeFilter
  /** Newest-first. */
  runs: TrendsRunEntry[]
}

// ── /regression-delta ───────────────────────────────────────────────

export interface NewlyFailingTest {
  testName: string
  currentStatus: TestExecutionStatus
  errorType?: string
  /** Always `'passed'` — this bucket is "passed → failed" transitions. */
  priorStatus: 'passed'
}

export interface NewlyPassingTest {
  testName: string
  /** Always `'passed'`. */
  currentStatus: 'passed'
  priorStatus: TestExecutionStatus
  priorErrorType?: string
}

export interface PersistentlyFailingTest {
  testName: string
  errorType?: string
  /** Number of consecutive runs (counting this one) where the test
   * was failing. Capped at the lookback budget (20 runs in v1) — a
   * test that's been failing for 50 consecutive runs reports `20`. */
  runsFailedInARow: number
}

export interface FlippedTest {
  testName: string
  currentStatus: TestExecutionStatus
  priorStatus: TestExecutionStatus
}

export interface RegressionDeltaResponse {
  runId: string
  /** Discovery vs replay. Discovery runs cannot have a meaningful
   * regression delta — the planner emits different test sets each run
   * so cross-run delta is ill-defined. The route rejects those with
   * HTTP 400; this field is populated for the route's typed-error path. */
  runType: RunType
  /** `null` when this is the first run on the variant. */
  priorRunId: string | null
  newlyFailing: NewlyFailingTest[]
  newlyPassing: NewlyPassingTest[]
  persistentlyFailing: PersistentlyFailingTest[]
  flipped: FlippedTest[]
}

// ── /failure-summary ────────────────────────────────────────────────

export interface FailureSummaryTest {
  testName: string
  /** Truncated to `FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS` (~200) chars,
   * with `'... [truncated]'` suffix when truncated. */
  errorMessage: string
}

export interface FailureSummaryCategory {
  /** `ErrorType` enum value, or `'uncategorized'` for failed tests
   * without a recorded `errorType` (e.g. the categorizer returned
   * `'unknown'` but the field was elided, or the doc predates the
   * categorizer). */
  errorType: string
  count: number
  /** Sample tests. Capped at `FAILURE_SUMMARY_TESTS_PER_CATEGORY`. */
  tests: FailureSummaryTest[]
  /** True when `count > tests.length` — there were more failures than
   * the cap. */
  truncated: boolean
}

export interface FailureSummaryResponse {
  runId: string
  /** Discovery vs replay. Echoed for context — the frontend
   * uses it to label the failure-summary panel ("Discovery run failures"
   * vs "Regression failures") so users don't conflate the two. */
  runType: RunType
  /** Sum of `count` across all categories. */
  totalFailures: number
  /** Sorted by `count` descending. */
  byCategory: FailureSummaryCategory[]
}

// ── Tuning constants ────────────────────────────────────────────────

/** Maximum tests per category in the failure-summary response.
 * A category with 500 failing tests reports the first 20 + truncated=true. */
export const FAILURE_SUMMARY_TESTS_PER_CATEGORY = 20

/** Maximum length of the `errorMessage` preview embedded in
 * failure-summary results. Reduces the payload by orders of magnitude
 * for runs full of long-stack-trace failures. The TestExecution doc
 * stores up to ~2KB; we surface the first 200 chars for quick scanning. */
export const FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS = 200

/** Default trend window in milliseconds — 30 days. */
export const DEFAULT_TRENDS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

/** Default trend `limit` (max runs returned). */
export const DEFAULT_TRENDS_LIMIT = 50

/** Hard cap on trend `limit` so a `?limit=10000` doesn't OOM the query. */
export const MAX_TRENDS_LIMIT = 200

/** Hard cap on the consecutive-failure lookback for `runsFailedInARow`.
 * A test that's been failing for >20 runs is "obviously broken" not
 * "intermittent" — reporting `20` is enough signal. */
export const PERSISTENT_FAILURE_LOOKBACK = 20

// ── /triage ─────────────────────────────────────────────────────────

/**
 * One row of the triage partition. The `testCaseId` is the stable
 * logical identity surviving healer rewrites and file renames; it
 * comes from `TestExecution.testScriptId → TestScript.testCaseId`
 * joined at query time. Legacy docs where the backfill couldn't
 * resolve `testScriptId` (null) fall back to `(testFile, testName)`
 * identity and carry `identityFallback: 'name'`; `testCaseId` is
 * `null` in that case.
 *
 * Bucket-specific fields:
 *   - `firstFailedRunIndex` / `firstFailedRunId` are populated for
 *     New / Persistent / Flaky (newest-first index of the first
 *     failure in the window). Undefined when the test is currently
 *     passing and never failed in the window.
 *   - `streakLength` = consecutive failing runs from `run[0]`
 *     backward (Persistent); consecutive passing runs from `run[0]`
 *     backward (Resolved). Defaults to 0 for buckets where the
 *     concept doesn't apply.
 *   - `flakeRate` is populated only when the test is in the Flaky
 *     bucket (or its candidacy is being shown in `all`).
 *   - `scriptRewrites` counts distinct `testScriptId` values seen in
 *     window for this `testCaseId` (>1 when the healer rewrote the
 *     script — useful signal).
 */
export interface TriageEntry {
  /** `null` when `identityFallback === 'name'`. */
  testCaseId: string | null
  /** TestScript id from `run[0]` — the script that produced the
   * latest TestExecution row for this case. Omitted when the
   * latest row has `testScriptId: null` (legacy doc). */
  testScriptId?: string
  testName: string
  testFile?: string
  /** Present only when `testCaseId` could not be resolved and we
   * fell back to `(testFile, testName)` grouping. */
  identityFallback?: 'name'
  /** Latest run's status — same enum as TestExecution.status. */
  status: TestExecutionStatus
  errorType?: ErrorType
  /** Truncated to `FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS` with
   * `'... [truncated]'` suffix (same constant the failure-summary
   * endpoint uses). Populated only when `run[0]` is failing. */
  errorPreview?: string
  /** 0-based index into the run window, newest-first. `0` = latest
   * run failed; `5` = first failure in window was 5 runs ago. */
  firstFailedRunIndex?: number
  firstFailedRunId?: string
  /** Persistent: consecutive failing runs from latest backward.
   * Resolved: consecutive passing runs from latest backward.
   * Other buckets: 0 (concept doesn't apply, but the field is
   * present so the frontend can render uniformly). */
  streakLength: number
  /** Outcomes over the last 12 runs the test appeared in, newest-
   * last. Sparse-tolerant: omits runs where the test was absent. */
  last12Outcomes: ('pass' | 'fail' | 'skip')[]
  /** RunIds aligned 1:1 with `last12Outcomes` — same length, same
   * order. The frontend uses these to make each sparkline cell
   * deep-link to its corresponding run. Newest-last per the
   * outcomes convention. */
  last12RunIds: string[]
  /** `failures / (failures + passes)` over the window. Skipped
   * runs are excluded from the denominator (skip is muting, not
   * a signal). Populated for Flaky entries; omitted otherwise. */
  flakeRate?: number
  /** Distinct `testScriptId` values seen in window for this
   * testCaseId. `1` = no rewrites; `>1` = healer rewrote the
   * script that many times. Always present. */
  scriptRewrites?: number
}

/**
 * The triage partition's six buckets. A test lands in exactly one
 * active bucket (New / Persistent / Flaky / Skipped / Resolved) per
 * the precedence rules in `triage.ts`. Every test seen in window
 * also appears in `all` regardless of active-bucket placement —
 * `all` is the catch-all the dashboard uses for the "All" tab.
 */
export interface TriageBuckets {
  newFailures: TriageEntry[]
  persistentFailures: TriageEntry[]
  flaky: TriageEntry[]
  skipped: TriageEntry[]
  resolved: TriageEntry[]
  all: TriageEntry[]
}

/** Bucket key — the keys of TriageBuckets. */
export type TriageBucketKey = keyof TriageBuckets

/**
 * Set of valid `bucket` query-param string values. Route handlers
 * validate the incoming raw string against this and 400 on mismatch.
 */
export const VALID_TRIAGE_BUCKETS: ReadonlySet<TriageBucketKey> = new Set([
  'newFailures',
  'persistentFailures',
  'flaky',
  'skipped',
  'resolved',
  'all',
])

export interface TriageBucketMeta {
  /** Total entries in this bucket before pagination. */
  total: number
  /** Number of entries actually returned in this response. */
  returned: number
  /** Opaque base64-encoded cursor for fetching the next page.
   * Present iff `returned < total`. */
  nextCursor?: string
}

export interface TriageResponse {
  variantId: string
  windowMs: number
  /** Resolved filter applied to this response. */
  runType: RunTypeFilter
  /** Distinct runIds in window after filters. */
  runsConsidered: number
  /** The anchor run for partition placement (`run[0]`). `null`
   * when no runs in window. */
  latestRunId: string | null
  buckets: TriageBuckets
  bucketMeta: Record<TriageBucketKey, TriageBucketMeta>
}

/** Minimum failure rate for a test to land in the Flaky bucket.
 * Prevents a single old failure in a 200-run window from polluting
 * the dashboard (`1/200 = 0.5%` — well below the 5% floor). */
export const TRIAGE_FLAKE_RATE_FLOOR = 0.05

/** Consecutive passing-run count required for the Resolved bucket.
 * Three is enough to signal "the fix held across a couple of
 * cycles" without being so high that recently-fixed regressions
 * stay in Persistent forever. */
export const TRIAGE_RESOLVED_STREAK_K = 3

/** Default time window for triage queries — same 30 days as trends. */
export const DEFAULT_TRIAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

/** Default `limit` — max distinct runIds to examine. 200 covers
 * ~6 months of daily runs, which is well beyond the partition's
 * useful horizon. Bounds RUN COUNT, not row count; see
 * `triage.ts`'s two-stage query for the implementation. */
export const DEFAULT_TRIAGE_RUN_LIMIT = 200

/** Hard cap on `limit` — distinct runIds, not rows. Beyond this
 * we're aggregating "lifetime data" and the partition's K=3 streak
 * rule starts to lose meaning. */
export const MAX_TRIAGE_RUN_LIMIT = 500

/** Default page size per bucket. Most buckets fit in a single page;
 * `all` is the one that routinely paginates. */
export const DEFAULT_TRIAGE_BUCKET_LIMIT = 100

/** Hard cap on per-bucket page size. */
export const MAX_TRIAGE_BUCKET_LIMIT = 500

// ── /comparison ─────────────────────────────────────────────────────

/**
 * The axis a comparison's two buckets differ on:
 *   - `release` — bucket A and B are two distinct `tags.release` values.
 *   - `date`    — bucket A and B are two date windows over `startedAt`.
 *
 * `suite` is deliberately NOT an axis — it is an optional FILTER applied
 * equally to both buckets. Suite-vs-suite is degenerate (the test sets
 * would barely overlap), so the comparison always diffs the SAME suite
 * (or all suites) across the chosen axis.
 */
export type ComparisonAxis = 'release' | 'date'

/** Valid `axis` query-param values — the route validates the raw string
 * against this and 400s on a miss. */
export const VALID_COMPARISON_AXES: ReadonlySet<ComparisonAxis> = new Set([
  'release',
  'date',
])

/**
 * The six mutually-exclusive diff classes. Every `testScriptId` present
 * in either bucket lands in exactly one. "Failing" is decided by
 * `isFailing` (status ∈ `{failed, timedOut, interrupted}`) — `passed`
 * and `skipped` are both treated as not-failing (see `comparison.ts`).
 *
 *   regressions  — not-failing in A, failing in B   (the headline class)
 *   fixes        — failing in A, not-failing in B
 *   stablePass   — not-failing in both
 *   stableFail   — failing in both
 *   added        — present in B only (new test, or newly run)
 *   removed      — present in A only (deleted, or no longer run)
 */
export type ComparisonClass =
  | 'regressions'
  | 'fixes'
  | 'stablePass'
  | 'stableFail'
  | 'added'
  | 'removed'

/** The diff classes in canonical display order. Iterated by the engine
 * when building `counts` / `rows` so both objects carry every key. */
export const COMPARISON_CLASSES: readonly ComparisonClass[] = [
  'regressions',
  'fixes',
  'stablePass',
  'stableFail',
  'added',
  'removed',
]

/**
 * One test's row in a comparison diff class. Identity is `testScriptId`
 * — the stable per-test UUID that survives renames and healer rewrites.
 * See `comparison.ts`'s header for why not `testName` / `testCaseId`.
 */
export interface ComparisonTestRow {
  testScriptId: string
  /** Display name — the last-run-wins `testName` from bucket B when the
   * test is in B, else from A. A renamed test shows its latest name. */
  testName: string
  /** Last-run-wins status in bucket A; `null` when the test is absent
   * from A (the `added` class). */
  aStatus: TestExecutionStatus | null
  /** Last-run-wins status in bucket B; `null` when absent from B (the
   * `removed` class). */
  bStatus: TestExecutionStatus | null
  /** True when the test was observed both passing and failing across
   * bucket A's runs — a flake signal that qualifies the A status. */
  flakeA: boolean
  /** True when the test both passed and failed across bucket B's runs. */
  flakeB: boolean
}

/** Resolved run-set metadata for one comparison bucket. */
export interface ComparisonBucketMeta {
  /** `release` axis — the `tags.release` value this bucket matched.
   * Absent for the `date` axis. */
  release?: string
  /** `date` axis — the ISO 8601 window the caller requested. Absent for
   * the `release` axis. The ACTUAL run span is `oldest/newestIncludedAt`
   * — these two echo the request so the frontend can label the bucket. */
  windowFrom?: string
  windowTo?: string
  /** Distinct runs aggregated into this bucket (after the cap). */
  runCount: number
  /** Distinct `testScriptId`s observed in this bucket. */
  testCount: number
  /** True when more runs matched than `limit` — the oldest were dropped.
   * The diff still reflects the newest `limit` runs. */
  capped: boolean
  /** The run cap applied (`COMPARISON_RUN_CAP`). */
  limit: number
  /** ISO 8601 — `startedAt` of the oldest run included in this bucket. */
  oldestIncludedAt: string
  /** ISO 8601 — `startedAt` of the newest run included. */
  newestIncludedAt: string
}

export interface ComparisonResponse {
  variantId: string
  axis: ComparisonAxis
  /** Suite filter applied to both buckets, or `null` when unfiltered. */
  suiteId: string | null
  /** Bucket A — the baseline / "from" side. */
  a: ComparisonBucketMeta
  /** Bucket B — the target / "to" side. A `regression` is A-not-failing
   * → B-failing, so B is "where you are now". */
  b: ComparisonBucketMeta
  /** Exact test count per diff class — never capped. Sums to the total
   * distinct `testScriptId`s across both buckets. */
  counts: Record<ComparisonClass, number>
  /** Per-class rows, each capped at `MAX_COMPARISON_ROWS_PER_CLASS`.
   * `counts[c] > rows[c].length` ⟺ that class was truncated. */
  rows: Record<ComparisonClass, ComparisonTestRow[]>
}

/** Max runs aggregated into a single comparison bucket. When more runs
 * match, the bucket keeps the newest `COMPARISON_RUN_CAP` and reports
 * `capped: true`. 100 runs is a deep enough sample for last-run-wins +
 * flake detection without an unbounded row pull. */
export const COMPARISON_RUN_CAP = 100

/** Max rows returned per diff class. `counts` still reports the exact
 * total; the frontend renders "showing N of M". A class like
 * `stablePass` routinely exceeds this on a large suite. */
export const MAX_COMPARISON_ROWS_PER_CLASS = 200
