/**
 * Test-reporting aggregation API — public surface.
 *
 * The `testReporting` module owns the read-side queries that power the
 * customer "Reports" menu — the per-variant AUT regression dashboard.
 * Named `testReporting` (not `bi`) because it serves the customer
 * test-report surface; cross-org operator BI/analytics is the
 * separate `application/bi/` module. Its inputs are the
 * `TestExecution` and `RunExecutionSummary` collections written by the
 * results reporter. Its outputs are the response shapes in
 * `types.ts` — these are the contract the frontend imports.
 *
 * Coverage (how many test ideas and requirements a variant's tests cover,
 * and its trend) lives in `coverage/`. It says how well an application is
 * tested, so it belongs here, not in `application/bi/`, which only
 * answers questions about the agents and runs (cost, models, quality). Its trend snapshots still sit in the
 * analytics database; only the code moved. Callers import the coverage
 * modules directly.
 *
 * Architectural boundaries:
 *   - Pure functions over `{TestExecution, RunExecutionSummary}`. No
 *     HTTP, no Express, no auth. The HTTP surface is `routes/testReporting.ts`,
 *     which does auth + workspace scoping, then calls into here.
 *   - Every query takes `workspaceId` as a required first-arg field.
 *     The first `$match` stage of every aggregation pipeline filters
 *     by `workspaceId` so the compound indexes from Phase A prune
 *     before any other work — and so a misconfigured route handler
 *     can never cross workspaces.
 *   - No new indexes added here. Every query maps to an existing
 *     index. Each query module's file header documents which one
 *     and why.
 *
 * Out-of-scope (deferred to follow-ups):
 *   - Frontend rendering (the frontend dashboard does it)
 *   - Real-time / WebSocket trend updates
 *   - Cross-run statistical analysis (significance tests)
 *   - Step-level aggregation (test-level only in v1; step granularity
 *     is available on the parent `TestExecution.steps[]` but not yet
 *     surfaced as its own aggregation)
 *   - In-memory caching layer (naive queries against indexed
 *     collections are sub-100ms at our current scale; add cache later
 *     if measured slow)
 */

// ── Query functions ─────────────────────────────────────────────────

export { getRunTrends, type GetRunTrendsOptions } from './trends.js'
export {
  getRegressionDelta,
  RegressionDeltaNotApplicableError,
  type GetRegressionDeltaOptions,
  FAILING_STATUSES,
  isFailing,
} from './regressionDelta.js'
export {
  getDetailedRunTests,
  RunTypeIndeterminateError,
  type GetDetailedRunTestsOptions,
  type DetailedRunResponse,
  type DetailedRunTest,
  type DetailedRunTestAttachment,
} from './detailedRun.js'
export {
  getRunIssueEntries,
  type GetRunIssueEntriesOptions,
  type RunIssuesResponse,
  type RunIssueTest,
} from './runIssues.js'
export {
  getFailureSummary,
  type GetFailureSummaryOptions,
} from './failureSummary.js'
export {
  getTriage,
  TriageInvalidCursorError,
  TriageInvalidBucketError,
  type GetTriageOptions,
} from './triage.js'
export {
  getComparison,
  ComparisonEmptyBucketError,
  type GetComparisonOptions,
  type ComparisonInput,
  type DateWindow,
} from './comparison.js'

// ── Response types ──────────────────────────────────────────────────

export type {
  TrendsResponse,
  TrendsRunEntry,
  RegressionDeltaResponse,
  NewlyFailingTest,
  NewlyPassingTest,
  PersistentlyFailingTest,
  FlippedTest,
  FailureSummaryResponse,
  FailureSummaryCategory,
  FailureSummaryTest,
  TriageEntry,
  TriageBuckets,
  TriageBucketKey,
  TriageBucketMeta,
  TriageResponse,
  ComparisonAxis,
  ComparisonClass,
  ComparisonTestRow,
  ComparisonBucketMeta,
  ComparisonResponse,
} from './types.js'

export type { RunTypeFilter } from './types.js'

// ── Tuning constants ────────────────────────────────────────────────

export {
  FAILURE_SUMMARY_TESTS_PER_CATEGORY,
  FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS,
  DEFAULT_TRENDS_WINDOW_MS,
  DEFAULT_TRENDS_LIMIT,
  MAX_TRENDS_LIMIT,
  PERSISTENT_FAILURE_LOOKBACK,
  DEFAULT_RUN_TYPE_FILTER,
  VALID_RUN_TYPE_FILTERS,
  TRIAGE_FLAKE_RATE_FLOOR,
  TRIAGE_RESOLVED_STREAK_K,
  DEFAULT_TRIAGE_WINDOW_MS,
  DEFAULT_TRIAGE_RUN_LIMIT,
  MAX_TRIAGE_RUN_LIMIT,
  DEFAULT_TRIAGE_BUCKET_LIMIT,
  MAX_TRIAGE_BUCKET_LIMIT,
  VALID_TRIAGE_BUCKETS,
  COMPARISON_RUN_CAP,
  MAX_COMPARISON_ROWS_PER_CLASS,
  VALID_COMPARISON_AXES,
  COMPARISON_CLASSES,
} from './types.js'
