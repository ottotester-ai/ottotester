/**
 * `getDetailedRunTests` — the per-test detail query that powers
 * the detailed-test-results PDF (and a future native screen view —
 * the function is mode-agnostic by design).
 *
 * Returns every `TestExecution` row for a run, with the fields the
 * customer-facing detailed report needs: name, status, duration,
 * error chain, attachments, AND the per-step breakdown
 * (`steps[]` — name + status + duration per Playwright step,
 * added for the Rich-tier render the user requested as a
 * follow-up).
 *
 * Sort order is deterministic and read-only: spec file ascending,
 * then status (failing → skipped → passing — chosen so the eye
 * lands on the actionable items when scanning a file's section),
 * then test name. The same snapshot picks the same row order on
 * re-render — important for archived PDFs to remain identical
 * across reloads.
 *
 * Workspace-scoped at the first $match for defense in depth (the
 * route already enforced workspace membership; the query enforces
 * it again so a bug in the route can't cross workspaces).
 *
 * Index usage: `TestExecution { workspaceId: 1, runId: 1 }`
 * — declared in the model. The compound index covers
 * the lookup; no new index needed.
 *
 * Architectural boundary: this is a pure data function in
 * `application/testReporting/`. It knows nothing about PDFs,
 * snapshots, RunArtifactStore, or HTTP. The caller (PDF
 * orchestrator today, JSON endpoint tomorrow) layers presentation
 * concerns on top.
 */

import {
  TestExecution,
  type TestExecutionStatus,
  type RunType,
  type IssuesSummary,
} from '@server/db/models/TestExecution.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'

/** Typed error thrown when the run's type can't be determined from
 * any source. The route layer maps this to 422 — we won't generate
 * a replay-gated report for a run we can't classify. Carries the
 * runId so route-layer error responses can include it. */
export class RunTypeIndeterminateError extends Error {
  readonly code = 'RUN_TYPE_INDETERMINATE'
  readonly runId: string
  constructor(runId: string) {
    super(
      `Cannot determine runType for run ${runId} — both ` +
        `RunExecutionSummary and TestExecution.runType are absent ` +
        `(likely a very-early crash before any test ran).`,
    )
    this.runId = runId
    this.name = 'RunTypeIndeterminateError'
  }
}

/** One attachment row carried through verbatim from the
 * `TestExecution.attachments[]` schema. The orchestrator's
 * `artifactResolver` reads `path` to fetch the bytes or build a
 * URL; the query doesn't touch the storage layer. */
export interface DetailedRunTestAttachment {
  name: string
  /** Absolute filesystem path Playwright wrote. The orchestrator
   * passes this to `attachmentRelPath()` to derive a run-relative
   * locator the artifact store can read. */
  path: string
  contentType: string
}

/** One per-step row carried through verbatim from the
 * `TestExecution.steps[]` schema. Mirrors Playwright's `TestStep`
 * after the reporter flattens the nested tree (`parentStepIndex`
 * points at the enclosing step in this same array). The PDF
 * layout renders these inside the failing-test card so a reader
 * can see WHERE in the test the failure occurred without opening
 * the live trace viewer. */
export interface DetailedRunTestStep {
  name: string
  category: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  /** ISO 8601 — step start time, serialized for snapshot persistence. */
  startedAt: string
  errorMessage?: string
  parentStepIndex?: number
}

/** One test in the detailed-report response. Field names mirror
 * `TestExecution`'s schema 1:1 — the consumer (PDF orchestrator)
 * doesn't have to re-translate. */
export interface DetailedRunTest {
  /** Stable `TestExecution._id` for deep-linking back to the live
   * Playwright report URL pattern (`#?testId=…`). */
  testId: string
  /** Spec-relative test name (e.g. `'cart > checkout flow loads'`). */
  testName: string
  /** Spec file path the test came from. `null` for the rare
   * legacy row that has no `testFile` attribution. */
  testFile: string | null
  /** Resolved TestCase id. Resolved via a single batched
   * `TestScript.find({_id: {$in: scriptIds}})` join — every
   * TestExecution carries a `testScriptId` which lives one hop from
   * the stable `testCaseId`. Absent when the source TestScript was
   * deleted (cascade-orphan history); the consumer treats absent as
   * "not attributable to a workflow member" and renders accordingly. */
  testCaseId?: string
  /** The data row, counted from 0, of a later row's result in a run that
   * used every row of its Set (`TestExecution.dataRowIndex`). Absent on
   * the first row and on every other run, so a view that shows one result
   * per test, such as the workflow card, keeps to the first row. */
  dataRowIndex?: number
  status: TestExecutionStatus
  durationMs: number
  retryCount: number
  errorType?: string
  errorMessage?: string
  errorStack?: string
  attachments: DetailedRunTestAttachment[]
  /** Per-step rows (Playwright's flattened `test.step()` tree).
   * Empty array when the test produced no steps. Always present
   * (even as `[]`) so consumers don't need an optional-field guard. */
  steps: DetailedRunTestStep[]
  /** Aggregate counts of run-health signals captured during this
   * test's execution. Populated
   * by the post-Playwright `computeIssuesSummaryForRun` step on the
   * underlying TestExecution; this field passes it through verbatim
   * to the run-report consumer (row pill). Absent for:
   *   - Runs that completed before this summary existed (no
   *     `issuesSummary` on the TestExecution doc)
   *   - Tests run from a template with both reporting flags off
   *   - Tests with no trace.zip (capture trace off, or failure
   *     before any browser context launched)
   * The row pill renders nothing when the field is absent — which
   * is the right surface, "no signal captured." */
  issuesSummary?: IssuesSummary
}

/** The query's full response. `runType` is the run-level kind
 * (replay vs discovery); the route layer enforces "this report is
 * replay-only", but echoing the value lets the caller make
 * informed decisions without a second lookup. */
export interface DetailedRunResponse {
  runId: string
  runType: RunType
  tests: DetailedRunTest[]
  /** Run-level aggregate of every test's `issuesSummary` for this
   * run. Powers the
   * fifth tile on the run-report header (alongside Pass rate /
   * Total / Duration / Flaky). Computed server-side from the
   * per-test summaries so the consumer doesn't have to walk the
   * tests array to render the headline number.
   *
   * Absent only when NO test in the run carries an
   * `issuesSummary` — i.e. every test was either legacy (older
   * than the summary), disabled by template flags, or had no
   * trace.zip. In that case the tile reads as "no signal,"
   * matching the row pill's silence-on-absence rule. */
  runIssuesSummary?: IssuesSummary
}

export interface GetDetailedRunTestsOptions {
  workspaceId: string
  runId: string
}

/**
 * Status sort priority: failing first (so triage attention lands
 * where it matters), then skipped, then passing. Within each
 * priority bucket the secondary sort is alphabetical by testName
 * for stable ordering.
 */
export const STATUS_PRIORITY: Record<TestExecutionStatus, number> = {
  failed: 0,
  timedOut: 0,
  interrupted: 0,
  skipped: 1,
  passed: 2,
}

/**
 * Deterministic run-test ordering shared by every per-test list in
 * `testReporting/` (the detailed run, the issues card): spec file
 * ascending, then status priority (failing → skipped → passing), then
 * test name. Exported so a second consumer can't drift from this order
 * — an archived PDF and the live screen must show rows the same way.
 * Numbers in names compare by value, so a test's `[row 2]` comes before
 * its `[row 10]`.
 */
export function compareByFileStatusName(
  a: { testFile: string | null; status: TestExecutionStatus; testName: string },
  b: { testFile: string | null; status: TestExecutionStatus; testName: string },
): number {
  const fileCmp = (a.testFile ?? '').localeCompare(b.testFile ?? '')
  if (fileCmp !== 0) return fileCmp
  const statusCmp = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
  if (statusCmp !== 0) return statusCmp
  return a.testName.localeCompare(b.testName, undefined, { numeric: true })
}

/**
 * Pull every test row for a run, sorted deterministically. Returns
 * `{ runId, runType, tests: [] }` for a run with no executions
 * (or a run that doesn't exist) — same shape regardless of cause,
 * matching the rest of `testReporting/`. Authorization is the
 * caller's job; this just reads.
 */
export async function getDetailedRunTests(
  opts: GetDetailedRunTestsOptions,
): Promise<DetailedRunResponse> {
  const { workspaceId, runId } = opts

  // Resolve runType from the canonical source FIRST, then fall
  // back to a TestExecution row, then fail closed. Mirrors
  // failureSummary's resolution chain — except the final fallback
  // throws instead of defaulting to 'replay'. Defaulting to a
  // value would let the replay-only PDF gate at the route layer
  // generate a report for a discovery run that happens to have
  // zero executions (e.g. very-early crash) — exactly the bug
  // a review once flagged.
  const summary = await RunExecutionSummary.findOne(
    { workspaceId, runId },
    { _id: 0, runType: 1 },
  ).lean<{ runType: RunType } | null>()

  // Pull every row for the run. We filter out fixture rows
  // (defense in depth: ResultsReporter skips them on write, but
  // legacy data from before that fix may carry them).
  // `testScriptId` is projected for the testCaseId resolve step
  // below.
  const rows = await TestExecution.find(
    {
      workspaceId,
      runId,
      testFile: { $not: FIXTURE_PATH_REGEX },
    },
    {
      _id: 1,
      testName: 1,
      testFile: 1,
      testScriptId: 1,
      dataRowIndex: 1,
      status: 1,
      durationMs: 1,
      retryCount: 1,
      errorType: 1,
      errorMessage: 1,
      errorStack: 1,
      attachments: 1,
      steps: 1,
      runType: 1,
      issuesSummary: 1,
    },
  ).lean()

  // Resolve runType. Order matters: canonical (summary) > probe
  // (any test row) > throw.
  let runType: RunType
  if (summary?.runType) {
    runType = summary.runType
  } else if (rows.length > 0) {
    runType = rows[0].runType
  } else {
    throw new RunTypeIndeterminateError(runId)
  }

  // Batch-resolve testCaseId via a single TestScript
  // lookup keyed by testScriptId. One round-trip regardless of row
  // count. Map kept compact (only the rows we'll attribute);
  // executions whose script has been deleted (cascade-orphan) won't
  // appear in the map, leaving testCaseId undefined on those rows —
  // the consumer treats absent as "not in any workflow."
  const scriptIds = rows
    .map((r) => r.testScriptId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  const scriptToCaseId = new Map<string, string>()
  if (scriptIds.length > 0) {
    const scripts = await TestScript.find(
      { _id: { $in: scriptIds } },
      { _id: 1, testCaseId: 1 },
    ).lean<Array<{ _id: string; testCaseId: string }>>()
    for (const s of scripts) {
      scriptToCaseId.set(s._id, s.testCaseId)
    }
  }

  const tests: DetailedRunTest[] = rows.map((row) => {
    const testCaseId = row.testScriptId
      ? scriptToCaseId.get(row.testScriptId)
      : undefined
    return {
      testId: row._id,
      testName: row.testName,
      testFile: row.testFile ?? null,
      ...(testCaseId ? { testCaseId } : {}),
      ...(typeof row.dataRowIndex === 'number' ? { dataRowIndex: row.dataRowIndex } : {}),
      status: row.status,
      durationMs: row.durationMs,
      retryCount: row.retryCount,
      ...(row.errorType ? { errorType: row.errorType } : {}),
      ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
      ...(row.errorStack ? { errorStack: row.errorStack } : {}),
      attachments: (row.attachments ?? []).map((a) => ({
        name: a.name,
        path: a.path,
        contentType: a.contentType,
      })),
      steps: (row.steps ?? []).map((s) => ({
        name: s.name,
        category: s.category,
        status: s.status,
        durationMs: s.durationMs,
        // Mongo stores Date objects; serialize to ISO for the
        // snapshot view model (the layout consumes a string).
        startedAt: s.startedAt instanceof Date
          ? s.startedAt.toISOString()
          : String(s.startedAt),
        ...(s.errorMessage ? { errorMessage: s.errorMessage } : {}),
        ...(typeof s.parentStepIndex === 'number'
          ? { parentStepIndex: s.parentStepIndex }
          : {}),
      })),
      // Pass through verbatim from
      // the underlying TestExecution. Conditional spread so a row
      // without a populated summary doesn't surface as
      // `issuesSummary: undefined` on the wire.
      ...(row.issuesSummary ? { issuesSummary: row.issuesSummary as IssuesSummary } : {}),
    }
  })

  // Deterministic sort: testFile asc, status priority asc, name asc.
  // Stable across reloads so an archived PDF snapshot re-renders
  // identically. Shared comparator so the issues card sorts identically.
  tests.sort(compareByFileStatusName)

  // Run-level aggregate.
  // Sum per-test summaries into one run-level counter. Skipped when
  // NO test in the run carries a summary so the consumer's
  // absent-means-silence rule applies symmetrically with the row
  // pill's behavior.
  const runIssuesSummary = aggregateRunIssues(tests)

  return {
    runId,
    runType,
    tests,
    ...(runIssuesSummary ? { runIssuesSummary } : {}),
  }
}

/** Reduce an array of `DetailedRunTest` into a single run-level
 * `IssuesSummary`. Returns `undefined` when no test in the array
 * carries a summary — distinct from "summaries present but all
 * zero counters," which returns a zero-counts result. The
 * distinction matches the row-pill's silence-on-absence semantic. */
function aggregateRunIssues(
  tests: DetailedRunTest[],
): IssuesSummary | undefined {
  const populated = tests.filter((t) => t.issuesSummary !== undefined)
  if (populated.length === 0) return undefined
  const totals = {
    console: { errors: 0, warns: 0, pageErrors: 0 },
    network: { count: 0, severe: 0 },
  }
  for (const t of populated) {
    const s = t.issuesSummary!
    totals.console.errors += s.console.errors
    totals.console.warns += s.console.warns
    totals.console.pageErrors += s.console.pageErrors
    totals.network.count += s.network.count
    totals.network.severe += s.network.severe
  }
  return totals
}
