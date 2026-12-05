/**
 * Failure-summary query — categorized breakdown of failures within
 * a single run.
 *
 * ── What counts as a failure ──────────────────────────────────────
 * Tests with `status ∈ {failed, timedOut, interrupted}` — same
 * "failing" definition the rest of the reporting module uses. Skips
 * and passes are not categorized (they don't have an `errorType`).
 *
 * ── Bucketing ─────────────────────────────────────────────────────
 * Groups by `errorType`. Tests whose `errorType` is unset (failed
 * before the categorizer ran, or older data) get bucketed under
 * `'uncategorized'`. We avoid `null` / `undefined` in the response
 * key so the frontend can render the bucket label without a
 * special case.
 *
 * ── Test-list cap ─────────────────────────────────────────────────
 * Each category caps at `FAILURE_SUMMARY_TESTS_PER_CATEGORY` (20)
 * sample tests. A 500-failure category reports 20 sample tests plus
 * `truncated: true` and the full `count: 500`. The frontend can
 * either paginate via a future endpoint or surface the count without
 * the test list when truncated.
 *
 * `errorMessage` previews are truncated to
 * `FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS` (200) chars with the same
 * `'... [truncated]'` suffix the reporter uses. Two-byte truncation
 * (200 chars + suffix) keeps the entire response well inside Mongo's
 * 16MB ceiling even with hundreds of failures.
 *
 * ── Index usage ───────────────────────────────────────────────────
 *   `TestExecution { runId: 1, testName: 1 }` — the unique guard
 *   index covers `{ runId }`-only queries. Workspace-scoped at the
 *   first $match for defense-in-depth (the route already verified
 *   workspace membership, but the query enforces it again so a bug
 *   in the route can't cross workspaces).
 *
 *   We don't pre-aggregate in Mongo — the test-list ordering
 *   (insertion order, capped per category) reads cleaner in JS than
 *   in a `$group` + `$slice` pipeline, and we're already pulling
 *   every failure row.
 *
 * ── Workspace scoping ─────────────────────────────────────────────
 * First $match includes `workspaceId`.
 */

import {
  TestExecution,
  type TestExecutionStatus,
  type RunType,
} from '@server/db/models/TestExecution.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import { truncateString } from '@server/infrastructure/playwright/index.js'
import { stripAnsi } from '@server/application/pipeline/ansi.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'
import {
  FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS,
  FAILURE_SUMMARY_TESTS_PER_CATEGORY,
  type FailureSummaryCategory,
  type FailureSummaryResponse,
  type FailureSummaryTest,
} from './types.js'

export interface GetFailureSummaryOptions {
  workspaceId: string
  runId: string
}

interface FailureRow {
  testName: string
  status: TestExecutionStatus
  errorType?: string
  errorMessage?: string
}

const FAILING: ReadonlySet<TestExecutionStatus> = new Set([
  'failed',
  'timedOut',
  'interrupted',
])

const UNCATEGORIZED = 'uncategorized'

/**
 * Truncate an error message for the preview field. Delegates to the
 * reporter's `truncateString` so dashboard previews use the same
 * `'... [truncated]'` suffix the rest of the data plane uses.
 * Returns empty string for missing messages.
 */
function truncatePreview(msg: string | undefined): string {
  if (!msg) return ''
  // Strip ANSI on read (defense in depth): historical TestExecution
  // rows persisted before the write-side strip landed still carry
  // raw Playwright color/cursor escapes; without this the preview
  // renders as unreadable noise in any caller that surfaces it.
  return truncateString(stripAnsi(msg), FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS)
}

/**
 * Compute the failure summary for a run.
 *
 * Returns `{ runId, totalFailures: 0, byCategory: [] }` when the run
 * has no failures or doesn't exist — same shape regardless of the
 * underlying reason (no signal to differentiate "all passed" from
 * "no such run"). Authorization is the route's job; the query just
 * reads.
 */
export async function getFailureSummary(
  opts: GetFailureSummaryOptions,
): Promise<FailureSummaryResponse> {
  const { workspaceId, runId } = opts

  // Resolve the run's `runType` for the response. The frontend
  // labels the panel differently for discovery vs replay — users
  // shouldn't conflate "tests the planner wrote that didn't pass" with
  // "regression breakage of stable tests".
  //
  // Resolution order:
  //   1. RunExecutionSummary.runType — written at onEnd, the canonical
  //      record.
  //   2. TestExecution.runType (any row for this run) — covers runs
  //      that crashed before onEnd fired but had per-test writes. Every
  //      newer TestExecution row carries runType, so any matching
  //      row's value is authoritative.
  //   3. `'replay'` — final fallback when no executions exist at all
  //      (very-early crash). Matches the dashboard's default filter so
  //      the (empty) response is at least labeled consistently.
  const summary = await RunExecutionSummary.findOne(
    { workspaceId, runId },
    { _id: 0, runType: 1 },
  ).lean<{ runType: RunType } | null>()
  let runType: RunType
  if (summary?.runType) {
    runType = summary.runType
  } else {
    const probe = await TestExecution.findOne(
      { workspaceId, runId },
      { _id: 0, runType: 1 },
    ).lean<{ runType: RunType } | null>()
    runType = probe?.runType ?? 'replay'
  }

  // Pull every failing test for the run. Three fields:
  //   - testName for the bucket entry
  //   - errorType for the category key (defaults to 'uncategorized')
  //   - errorMessage for the truncated preview
  //
  // We filter status in the $match so non-failures don't make the
  // wire — most runs have far more passes than failures.
  const rows = await TestExecution.aggregate<FailureRow>([
    {
      $match: {
        workspaceId,
        runId,
        status: { $in: ['failed', 'timedOut', 'interrupted'] },
        // Defense-in-depth: ResultsReporter skips fixture writes, but
        // catch any legacy rows from before that fix landed.
        testFile: { $not: FIXTURE_PATH_REGEX },
      },
    },
    {
      $project: {
        _id: 0,
        testName: 1,
        status: 1,
        errorType: 1,
        errorMessage: 1,
      },
    },
  ])

  // Bucket by errorType.
  const buckets = new Map<string, { count: number; tests: FailureSummaryTest[] }>()
  let totalFailures = 0

  for (const row of rows) {
    if (!FAILING.has(row.status)) continue // defense against pipeline drift
    totalFailures++
    const key = row.errorType ?? UNCATEGORIZED
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { count: 0, tests: [] }
      buckets.set(key, bucket)
    }
    bucket.count++
    if (bucket.tests.length < FAILURE_SUMMARY_TESTS_PER_CATEGORY) {
      bucket.tests.push({
        testName: row.testName,
        errorMessage: truncatePreview(row.errorMessage),
      })
    }
  }

  // Materialize + sort by count descending. Stable secondary sort by
  // errorType (alphabetical) so ties render deterministically — the
  // frontend doesn't have to deal with row-order jitter across reloads.
  const byCategory: FailureSummaryCategory[] = Array.from(buckets, ([errorType, b]) => ({
    errorType,
    count: b.count,
    tests: b.tests,
    truncated: b.count > b.tests.length,
  }))
  byCategory.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.errorType.localeCompare(b.errorType)
  })

  return { runId, runType, totalFailures, byCategory }
}
