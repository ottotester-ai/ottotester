/**
 * Translate an internal `ITestRun` document into the CI-friendly
 * shape `/api/v1/runs/:id` returns.
 *
 * Goals:
 *   - Stable contract (the v1 surface should change rarely; internal
 *     `ITestRun` may evolve freely).
 *   - Compact (a CI build doesn't want the full result + step trees
 *     in the polling response; failing tests are what an engineer
 *     reads in the log, summaries are what they pipe to the next
 *     step).
 *   - Status names a CI engineer expects: `passed` / `failed` map
 *     cleanly to exit codes 0 / 1, `errored` is for the run-itself-
 *     failed case (internal `failed`), `canceled` is its own
 *     terminal state (user / system canceled the run), `queued` /
 *     `running` are mid-flight.
 *
 * Artifact URLs are returned as RELATIVE paths from `/api/`. The
 * caller can resolve against the host they hit, and the response is
 * the same in every environment.
 *
 * The run's page link, `runUrl`, is the one absolute address. It points
 * at the web app, which is not always served from the API host, and it
 * goes into places outside OttoTester (a CI log, a pull request), so it
 * comes from `runPageUrl()`, like the GitHub check's link.
 */
import type { ITestRun, ITestResult } from '@server/db/models/TestRun.js'
import { runSummaryHasFailure } from '@ottotester/shared-types'
import { runPageUrl } from '@server/infrastructure/web/frontendUrl.js'

export type CiRunStatus =
  | 'queued'
  | 'running'
  | 'passed'
  | 'failed'
  | 'errored'
  | 'cancelled'

export interface CiFailingTest {
  id: string
  name: string
  category: string
  durationMs: number
  error?: string
}

export interface CiRunSummary {
  runId: string
  /** The run's page in the web app, absolute. Absent only for a run
   * saved without its workspace or variant. */
  runUrl?: string
  status: CiRunStatus
  startedAt: string
  completedAt?: string
  durationMs?: number
  summary: { passed: number; failed: number; skipped: number; total: number }
  failingTests: CiFailingTest[]
  /** Why the run stopped or couldn't run its tests, when it says: the same
   * reason the run's page shows in its red box. For a test file that won't
   * compile it ends with the file, the line and the compiler's message.
   * Saved masked, as the run log is. Absent for a run that ran normally. */
  errorReason?: string
  // The raw per-run cost (formerly `costCents`) was removed from
  // this contract: OttoTester no longer exposes the underlying cent cost to
  // customers (the product measures usage in AI credits). Deliberately NOT
  // replaced with a credits field — that would be an additive change to make
  // on request, not part of stopping the cost leak.
  artifacts: {
    /** Relative path; resolve against the API host. The exact route
     * is owned by the artifacts serving layer; if it changes we
     * need to update this transformer in lockstep — that's the
     * point of having a versioned surface. */
    htmlReportUrl?: string
    // There is no trace download. A `tracesZipUrl` was sent here for a
    // route that never existed, so every CI job that followed it got a
    // 404. Traces are served one test at a time under
    // `/api/runs/:id/artifacts/`. A whole-run zip would be a feature of
    // its own (runs with no traces, what goes in it, broken downloads).
  }
}

/** Map the internal run.status onto the CI vocabulary. Splits our
 * `completed` into `passed` / `failed` based on the summary so a CI
 * caller doesn't have to compute that themselves. `canceled` is its
 * own terminal state; only the internal `failed` (run-itself-errored)
 * maps to the external `errored`. */
function mapStatus(run: Pick<ITestRun, 'status' | 'summary'>): CiRunStatus {
  switch (run.status) {
    case 'pending':   return 'queued'
    case 'running':   return 'running'
    case 'cancelled': return 'cancelled'
    case 'failed':    return 'errored'  // run itself errored, distinct from "some tests failed"
    // A failed setup step counts: its tests were skipped, so `failed`
    // alone would call a run whose sign-in failed passed.
    case 'completed': return runSummaryHasFailure(run.summary) ? 'failed' : 'passed'
    default:          return 'errored'
  }
}

function isFailingResult(r: ITestResult): boolean {
  return r.status === 'failed'
}

export function toCiSummary(run: ITestRun): CiRunSummary {
  const summary = run.summary ?? { total: 0, passed: 0, failed: 0, skipped: 0 }
  const failingTests: CiFailingTest[] = (run.results ?? [])
    .filter(isFailingResult)
    .map(r => ({
      id: r.id,
      name: r.name,
      category: r.category,
      durationMs: r.duration,
      error: r.error,
    }))

  return {
    runId: run._id,
    ...(run.workspaceId && run.variantId ? { runUrl: runPageUrl(run.workspaceId, run.variantId, run._id) } : {}),
    status: mapStatus(run),
    startedAt: new Date(run.startedAt).toISOString(),
    completedAt: run.completedAt ? new Date(run.completedAt).toISOString() : undefined,
    durationMs: run.duration,
    summary: {
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      total: summary.total,
    },
    failingTests,
    ...(run.errorReason ? { errorReason: run.errorReason } : {}),
    artifacts: {
      // The report route (`/api/runs/:runId/report/*file` in index.ts)
      // needs a file name: a bare `report/` matches nothing there and
      // answers 404. It answers 410 once the run's files were cleaned up.
      htmlReportUrl: `/api/runs/${run._id}/report/index.html`,
    },
  }
}
