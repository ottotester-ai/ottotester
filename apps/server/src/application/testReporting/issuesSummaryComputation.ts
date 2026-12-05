/**
 * Post-Playwright issues-summary computation.
 *
 * Runs once per run AFTER `runPlaywright` returns. Walks each
 * TestExecution's trace.zip, computes the per-test `IssuesSummary`
 * from {@link loadConsoleLog} + {@link loadNetworkLog}, and persists
 * it back onto the TestExecution document.
 *
 * Why post-run + TS-side (not in the Playwright reporter):
 *
 *   - The reporter runs in the Playwright subprocess, bundled into
 *     one file. Pulling the full loader stack (zip read + JSONL parse +
 *     filter window + event extraction) into it would grow every run's
 *     reporter for work the server can do once the run is over.
 *   - The TS-side post-run pass has full access to the loaders +
 *     env-var resolvers + the run's RunTemplate flags (for the
 *     `reportConsoleErrors` / `reportNetworkErrors` gates). One
 *     place for the logic, easy to test.
 *   - Sequencing: the reporter's onTestEnd writes TestExecutions via
 *     `$setOnInsert` while the run is in flight. By the time
 *     `runPlaywright` resolves, every test's doc exists and its
 *     trace.zip (if captureTrace ran) is on disk. The post-run pass
 *     reads both + does an `updateOne` per test.
 *
 * Best-effort discipline matching the loaders themselves:
 *   - Most loader-side failure modes (missing zip, malformed trace,
 *     anchor not found, no console activity at all) are SILENT —
 *     `loadConsoleLog` and `loadNetworkLog` return `undefined`
 *     without logging by design. The test surfaces as "no signal"
 *     on the row pill, which is the correct legacy-shaped surface.
 *   - Loader throws AND `updateOne` rejections are caught at the
 *     per-test scope and logged with the runId + testName so an
 *     operator investigating one bad test can find the trace.
 *   - Cursor setup + iteration is wrapped at the run scope so a
 *     Mongo-level failure (connection drop, replica failover)
 *     doesn't bubble out and break the "Never throws" contract.
 *     The partial counters captured before the failure are
 *     returned so the orchestrator's status log still reflects
 *     what got done.
 *
 * Lives under `application/testReporting/` because the computation
 * is a system-specific concern of how runs surface their quality
 * signal — same module as the other run-report aggregators
 * (`trends.ts`, `triage.ts`, etc.). The loaders themselves stay
 * under `infrastructure/playwright/` since they know the Playwright
 * trace format.
 */
import { removeUnder } from '@server/infrastructure/pathSafety.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import {
  loadConsoleLog,
  resolveConsoleLogEnabled,
  resolveConsoleLogRecentCount,
  resolveConsoleLogGapWindowSeconds,
  resolveConsoleLogMaxLines,
} from '@server/infrastructure/playwright/consoleLog.js'
import {
  loadNetworkLog,
  resolveNetworkLogEnabled,
  resolveNetworkLogRecentCount,
  resolveNetworkLogGapWindowSeconds,
  resolveNetworkLogMaxLines,
} from '@server/infrastructure/playwright/networkLog.js'
import { computeIssuesSummary } from '@server/infrastructure/playwright/resultsReporter.js'
import { TestExecution } from '@server/db/models/TestExecution.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

/** Per-template gates for the two reporting flags. Mirrors the
 * shape on `IRunTemplate` / `IReplayTemplate`. Both default to `true`
 * at the schema layer; the caller passes whichever pair applies to the
 * run's driving template. */
export interface IssuesReportingFlags {
  reportConsoleErrors: boolean
  reportNetworkErrors: boolean
}

/** Input shape — small + explicit so the orchestrator's call site
 * is self-documenting. `runDir` is the per-run Playwright workspace
 * root; the loaders walk down into `test-results/<slug>/` on their
 * own to find the trace.zips. */
export interface ComputeIssuesSummaryForRunInput {
  runId: string
  runDir: string
  flags: IssuesReportingFlags
  /** Only the results this pass saved (`TestExecution.runPass`). Absent
   * means every test in the run. A heal check passes its pass name, so a
   * test the check didn't re-run, or whose save in the check failed,
   * keeps its counts: its saved result is an earlier pass's, and
   * Playwright may have written the check's trace to the path that result
   * links to, since the path doesn't depend on the pass. */
  runPass?: string
  /** Only one later data row's results (`TestExecution.dataRowIndex`),
   * for the pass that ran that row: its results are saved apart from the
   * first row's, and its traces are in the row's own folder. */
  dataRowIndex?: number
}

/** Result of one run-level pass — small counters the orchestrator
 * can log without re-reading from Mongo. Mostly observability; the
 * actual data lives on the per-test docs. */
export interface ComputeIssuesSummaryForRunResult {
  /** Total TestExecutions inspected (one per `{runId, testName}`).
   * Includes tests with no trace.zip — those write `undefined` per
   * the legacy-shaped surface. */
  testsInspected: number
  /** Tests where the helper successfully wrote a non-undefined
   * `issuesSummary`. */
  testsUpdated: number
  /** Tests where the helper skipped — both flags off, no trace.zip,
   * loader-error path. Distinct count from `testsUpdated` for
   * operability. */
  testsSkipped: number
}

/**
 * Walk every TestExecution for the given run, compute its
 * `issuesSummary`, persist with `updateOne`. Returns counters for
 * observability. Never throws — best-effort per-test, logged on
 * failure.
 *
 * Short-circuits when BOTH flags are off — in that case there is no
 * signal the operator opted into, so the walk is wasted I/O.
 */
/**
 * Extract-then-delete. Once a PASSING test's console / network
 * entries are persisted, its full Playwright trace.zip is dead weight —
 * it exists only because the report flags forced `trace:'on'` to capture
 * passing tests. Delete the trace file from the run dir BEFORE the
 * artifact upload (the orchestrator runs this pass first), and strip the
 * now-dangling `trace` attachment from the doc so the dashboard doesn't
 * link to a deleted file.
 *
 * FAILING tests keep their trace — it's load-bearing for the analyzer +
 * the operator's trace-viewer drill-down, and the 60-day retention sweep
 * (a sibling slice) cleans those up later. Best-effort: a delete failure
 * is logged and ignored; the worst case is a trace that the retention
 * sweep removes anyway.
 */
async function prunePassedTestTrace(
  docId: string,
  status: string | undefined,
  tracePath: string | undefined,
  runDir: string,
): Promise<void> {
  if (status !== 'passed' || !tracePath) return
  // Path-traversal guard (Copilot review): the trace path comes from a
  // Playwright attachment, and test code can attach arbitrary paths under
  // `name:'trace'`. Refuse to `rm` anything that isn't a `.zip` INSIDE the
  // run dir, so a crafted/buggy attachment can't trick us into deleting an
  // unrelated file. On a mismatch we leave the file AND the attachment
  // alone — better a stray trace than an unexpected delete.
  const resolvedRun = path.resolve(runOutputDir(runDir))
  const resolvedTrace = path.resolve(tracePath)
  if (!resolvedTrace.startsWith(resolvedRun + path.sep) || !resolvedTrace.endsWith('.zip')) {
    console.warn(
      `[issuesSummary] refusing to prune trace outside the run dir: ${tracePath} (runDir=${runDir})`,
    )
    return
  }
  try {
    // Delete the original path (validated above via `resolvedTrace`) — same
    // file, and keeps the deleted path identical to what we logged/recorded.
    removeUnder(resolvedRun, tracePath)
  } catch (err) {
    console.warn(
      `[issuesSummary] failed to delete passing-test trace ${tracePath}:`,
      err instanceof Error ? err.message : err,
    )
  }
  // Drop the dangling attachment (best-effort; the file is already gone).
  try {
    await TestExecution.updateOne(
      { _id: docId },
      { $pull: { attachments: { name: 'trace' } } },
    )
  } catch {
    /* best-effort — a leftover attachment row just points at a missing file */
  }
}

export async function computeIssuesSummaryForRun(
  input: ComputeIssuesSummaryForRunInput,
): Promise<ComputeIssuesSummaryForRunResult> {
  const { runId, runDir, flags, runPass, dataRowIndex } = input
  const result: ComputeIssuesSummaryForRunResult = {
    testsInspected: 0,
    testsUpdated: 0,
    testsSkipped: 0,
  }

  // Short-circuit: template opted out of BOTH surfaces. Saves an
  // entire collection scan + N zip reads for runs that won't surface
  // the signal anyway.
  if (!flags.reportConsoleErrors && !flags.reportNetworkErrors) {
    return result
  }

  // Env-var kill switches: respect them in addition to the template
  // flags. The env vars are the operator's per-deployment override;
  // the template flags are the customer's per-template preference.
  // Either being off → skip the corresponding loader call. We still
  // walk the rest if at least one is enabled.
  const consoleEnabled = flags.reportConsoleErrors && resolveConsoleLogEnabled()
  const networkEnabled = flags.reportNetworkErrors && resolveNetworkLogEnabled()
  if (!consoleEnabled && !networkEnabled) {
    return result
  }

  // Resolve loader tunables once per run rather than per test —
  // env var reads are cheap but consistent values across the run's
  // tests is the right semantic (a tester wouldn't expect the gap
  // window to drift mid-run).
  const consoleParams = consoleEnabled
    ? {
        recentCount: resolveConsoleLogRecentCount(),
        recentWindowSeconds: resolveConsoleLogGapWindowSeconds(),
        maxLines: resolveConsoleLogMaxLines(),
      }
    : undefined
  const networkParams = networkEnabled
    ? {
        recentCount: resolveNetworkLogRecentCount(),
        recentWindowSeconds: resolveNetworkLogGapWindowSeconds(),
        maxLines: resolveNetworkLogMaxLines(),
      }
    : undefined

  // Stream per-test rather than load-all-then-iterate. A run with
  // hundreds of tests would otherwise pin the whole result set in
  // memory; cursors keep us bounded. `.lean()` is the established
  // convention for streaming reads in this codebase (cf.
  // applicationRepository's bulk cursors + backfill migrations) —
  // hydrating full Mongoose documents just to read two fields
  // would compound a per-doc overhead across the whole run.
  //
  // Run-level try/catch wraps cursor setup + iteration so a
  // Mongo-level failure (connection drop, replica failover, cursor
  // timeout) doesn't bubble out and break the "Never throws"
  // contract callers rely on. Whatever partial counters were
  // captured before the failure are returned — the orchestrator's
  // status log still reflects what got done, and the operator can
  // see in `testsInspected` how far the pass got.
  try {
    const cursor = TestExecution.find(
      {
        runId,
        ...(runPass ? { runPass } : {}),
        ...(dataRowIndex !== undefined ? { dataRowIndex } : {}),
      },
      { _id: 1, testName: 1, status: 1, attachments: 1, issuesSummary: 1 },
    )
      .lean<{
        _id: string
        testName: string
        status?: string
        attachments?: Array<{ name: string; path: string }>
        issuesSummary?: unknown
      }>()
      .cursor()

    for await (const doc of cursor) {
      result.testsInspected += 1
      try {
        // The reporter records each test's trace.zip as an
        // attachment named 'trace' (present for EVERY test once the
        // report flags force trace:'on'). Passing that explicit path
        // lets the loaders read a PASSING test's trace too — the
        // `error-context.md`-based fallback only finds failed tests.
        // `wholeTest` lets them anchor on end-of-test when there's no
        // failure (a no-op for failures, which still anchor on the
        // failure time).
        const tracePath = doc.attachments?.find(a => a.name === 'trace')?.path
        const consoleLog = consoleParams
          ? loadConsoleLog({ runDir, testName: doc.testName, tracePath, wholeTest: true, ...consoleParams })
          : undefined
        const networkLog = networkParams
          ? loadNetworkLog({ runDir, testName: doc.testName, tracePath, wholeTest: true, ...networkParams })
          : undefined
        const summary = computeIssuesSummary(consoleLog, networkLog)
        if (!summary) {
          // No signal captured for this test (both loaders returned
          // undefined). Writing the field would be incorrect — the
          // legacy-shaped "absent means silence" surface is exactly
          // what we want here. A summary an earlier run of the test left
          // (a heal check re-runs every test) is cleared, so the counts
          // shown are always the last run's. Still prune the passing
          // test's fat trace — we extracted everything we'll keep.
          if (doc.issuesSummary !== undefined) {
            await TestExecution.updateOne(
              { _id: doc._id },
              { $unset: { issuesSummary: 1, consoleLogEntries: 1, networkLogEntries: 1 } },
            )
          }
          result.testsSkipped += 1
          await prunePassedTestTrace(doc._id, doc.status, tracePath, runDir)
          continue
        }
        // Persist summary + full event lists in one write. The Issues
        // detail tab read path lazy-loads entries by querying just
        // `consoleLogEntries` / `networkLogEntries` from this same doc —
        // no second trace.zip walk required. The row-pill read path (slice B2)
        // ignores these fields via projection so its query stays
        // cheap. Conditional spread keeps the field absent (not
        // `undefined`) when the loader returned nothing, matching
        // the absent-means-silence rendering rule established for
        // `issuesSummary` itself. A list the loader returned nothing
        // for is cleared, so an earlier run's list never sits beside
        // this run's counts.
        const cleared = [
          ...(consoleLog ? [] : ['consoleLogEntries']),
          ...(networkLog ? [] : ['networkLogEntries']),
        ]
        await TestExecution.updateOne(
          { _id: doc._id },
          {
            $set: {
              issuesSummary: summary,
              ...(consoleLog ? { consoleLogEntries: consoleLog.entries } : {}),
              ...(networkLog ? { networkLogEntries: networkLog.entries } : {}),
            },
            ...(cleared.length > 0 ? { $unset: Object.fromEntries(cleared.map(f => [f, 1])) } : {}),
          },
        )
        result.testsUpdated += 1
        // Extract-then-delete: the entries are now in Mongo, so a
        // PASSING test's fat trace can go before upload.
        await prunePassedTestTrace(doc._id, doc.status, tracePath, runDir)
      } catch (err) {
        // Per-test failure is logged but doesn't abort the run-level
        // pass. The downstream UI will treat the missing field as
        // silence, which is the right surface for a compute failure
        // the operator didn't explicitly opt out of.
        console.warn(
          `[issuesSummary] compute failed for runId=${runId} testName=${doc.testName}:`,
          err instanceof Error ? err.message : err,
        )
        result.testsSkipped += 1
      }
    }
  } catch (err) {
    // Cursor / Mongo-level failure. Log + return partial counters
    // rather than rethrow — see the rationale above. The orchestrator
    // wraps this helper in its own try/catch too as defense in depth.
    console.warn(
      `[issuesSummary] run-level cursor failed for runId=${runId} ` +
        `(returning partial counters: inspected=${result.testsInspected}, ` +
        `updated=${result.testsUpdated}, skipped=${result.testsSkipped}):`,
      err instanceof Error ? err.message : err,
    )
  }

  return result
}
