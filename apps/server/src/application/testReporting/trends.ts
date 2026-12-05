/**
 * Trends query — pass-rate + duration trend over the recent N runs
 * for a given `(workspaceId, variantId)`.
 *
 * Reads `RunExecutionSummary` for the per-run rollup, then resolves
 * run tags from `TestRun` via the testRuns repository — tags are
 * authoritative on `TestRun`, not on the summary projection.
 *
 * Index usage:
 *   `RunExecutionSummary { workspaceId: 1, variantId: 1, createdAt: -1 }`
 *
 *   The first `$match` stage filters by `workspaceId + variantId +
 *   createdAt >= windowStart`, then `$sort: { createdAt: -1 }` rides
 *   the same index in reverse order. `explain()` should report
 *   `IXSCAN` with `keyPattern: { workspaceId: 1, variantId: 1,
 *   createdAt: -1 }` and no in-memory sort. The `$limit` is pushed
 *   down into the index scan.
 *
 * Workspace scoping: enforced at the FIRST `$match` stage so the
 * index prefix can prune before any other work happens. The
 * `workspaceId` param is required (no default) — the route handler
 * pulls it from `req.workspaceId` after `requireWorkspaceMember`.
 */

import type { RunType } from '@server/db/models/TestExecution.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import {
  DEFAULT_RUN_TYPE_FILTER,
  DEFAULT_TRENDS_LIMIT,
  DEFAULT_TRENDS_WINDOW_MS,
  MAX_TRENDS_LIMIT,
  type RunTypeFilter,
  type TrendsResponse,
  type TrendsRunEntry,
} from './types.js'

export interface GetRunTrendsOptions {
  workspaceId: string
  variantId: string
  /** Time window in milliseconds (`Date.now() - windowMs` is the
   * cutoff). Defaults to 30 days. Zero / negative is treated as the
   * default to avoid `$gte: futureDate` query shapes. */
  windowMs?: number
  /** Maximum number of runs to return, newest-first. Defaults to 50.
   * Clamped to `MAX_TRENDS_LIMIT` (200) — a `?limit=10000` won't
   * blow up the query. */
  limit?: number
  /** Discovery vs replay filter. Defaults to `'replay'` — the
   * customer-facing primary use case for the dashboard. `'all'`
   * (operator escape hatch) skips the runType $match. */
  runType?: RunTypeFilter
  /** Optional suite filter — when set, only runs
   * that replayed this `testSuiteId` are counted. */
  suiteId?: string
  /** Optional `Date` override for "now". Tests use this to make the
   * `windowStart` calculation deterministic. Production callers leave
   * this unset and get `new Date()`. */
  now?: Date
}

/**
 * Compute the trend window for a variant.
 *
 * Returns an empty `runs` array (not an error) when the variant has
 * no runs in the window — the dashboard renders "no data yet" rather
 * than a 404. `windowStart` / `windowEnd` are echoed as ISO strings
 * for the frontend's x-axis labels.
 */
export async function getRunTrends(
  opts: GetRunTrendsOptions,
): Promise<TrendsResponse> {
  const { workspaceId, variantId } = opts
  const now = opts.now ?? new Date()
  const windowMs = opts.windowMs && opts.windowMs > 0
    ? opts.windowMs
    : DEFAULT_TRENDS_WINDOW_MS
  const windowStart = new Date(now.getTime() - windowMs)

  const limit = Math.min(
    Math.max(1, Math.floor(opts.limit ?? DEFAULT_TRENDS_LIMIT)),
    MAX_TRENDS_LIMIT,
  )

  // Default to `'replay'`. The dashboard's homepage shows the
  // regression-health trend by default; mixing discovery runs in would
  // muddle "is the AUT regressing?" with "what new tests did the
  // planner emit?". `'all'` is the operator escape hatch.
  const runTypeFilter: RunTypeFilter = opts.runType ?? DEFAULT_RUN_TYPE_FILTER

  // Suite filter — resolve the suite's runIds and
  // constrain on `runId ∈ {…}`. An empty set means the suite has no
  // runs: return an empty trend, same shape as no-runs-in-window.
  let suiteRunIds: string[] | null = null
  if (opts.suiteId) {
    suiteRunIds = await runRepo.findRunIdsBySuite(workspaceId, variantId, opts.suiteId, limit)
    if (suiteRunIds.length === 0) {
      return {
        variantId,
        windowStart: windowStart.toISOString(),
        windowEnd: now.toISOString(),
        runType: runTypeFilter,
        runs: [],
      }
    }
  }

  // The `runType` $match condition is part of the SAME first $match
  // stage as workspaceId so index pruning still happens before any
  // other work. Mongo's index intersection over the workspace prefix
  // handles the additional equality cheaply; no new index needed.
  const baseMatch: Record<string, unknown> = {
    workspaceId,
    variantId,
    createdAt: { $gte: windowStart, $lte: now },
  }
  if (runTypeFilter !== 'all') {
    baseMatch.runType = runTypeFilter
  }
  if (suiteRunIds) {
    baseMatch.runId = { $in: suiteRunIds }
  }

  // `passRate` is computed in JS after the aggregation rather than via
  // `$divide` in the pipeline — Mongo's `$divide` errors on zero, and
  // the `$cond` workaround reads worse than the one-line JS guard
  // below (`totalTests > 0 ? passed/totalTests : 0`).
  const rows = await RunExecutionSummary.aggregate<{
    runId: string
    createdAt: Date
    runType: RunType
    totalTests: number
    passed: number
    failed: number
    skipped: number
    flaky: number
    durationMs: number
  }>([
    { $match: baseMatch },
    { $sort: { createdAt: -1 } },
    { $limit: limit },
    {
      $project: {
        _id: 0,
        runId: 1,
        createdAt: 1,
        runType: 1,
        totalTests: 1,
        passed: 1,
        failed: 1,
        skipped: 1,
        flaky: 1,
        durationMs: 1,
      },
    },
  ])

  // Run tags live on TestRun. Fetch them for the runs we kept
  // and pass the map through untranslated — the response carries each
  // run's actual tags (`release`, …), not renamed `buildTag` keys.
  const tagsByRun = await runRepo.findTagsByRunIds(rows.map(r => r.runId))

  const runs: TrendsRunEntry[] = rows.map(r => ({
    runId: r.runId,
    createdAt: r.createdAt.toISOString(),
    tags: tagsByRun.get(r.runId) ?? {},
    runType: r.runType,
    totalTests: r.totalTests,
    passed: r.passed,
    failed: r.failed,
    skipped: r.skipped,
    flaky: r.flaky,
    durationMs: r.durationMs,
    passRate: r.totalTests > 0 ? r.passed / r.totalTests : 0,
  }))

  // `runs` is newest-first. Report windowStart/windowEnd straight from
  // the request window — the frontend wants a fixed x-axis even when
  // no runs landed inside it. (Some dashboards prefer "actual extent
  // of data"; we choose "requested window" so empty windows still
  // draw a meaningful axis.)
  return {
    variantId,
    windowStart: windowStart.toISOString(),
    windowEnd: now.toISOString(),
    runType: runTypeFilter,
    runs,
  }
}
