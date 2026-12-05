/**
 * Issue-tracker reporter — wires the existing `reportFailuresToIssueTracker`
 * helper into the terminal-hook reporter registry.
 *
 * This reporter fires when:
 *   - `template.createIssueOnFailure === true` (Replay templates only)
 *   - The run is in a terminal FAILURE state ('failed'; not 'completed'
 *     or 'canceled' — those are not failure states for issue creation)
 *
 * The guard on those conditions lives in `onRunTerminal` (in
 * `triggerHook.ts`) before this reporter's `dispatch` is called — the
 * reporter itself is kept narrow: it receives a pre-filtered payload and
 * calls the issue-tracker helper.
 *
 * `reportFailuresToIssueTracker` in `application/pipeline/issueReporter.ts`
 * is the existing surface; it was previously called from the orchestrator's
 * post-processor only for scheduler-fired runs. The registry pattern extends
 * it to CI-triggered + in-app-triggered runs without touching the issueReporter
 * module itself.
 *
 * Best-effort: `dispatch` catches and logs; never throws. What the helper
 * says (an issue opened, or why none was) goes to the run's own log, where
 * the user reading the run looks, not to the server console.
 */
import { reportFailuresToIssueTracker } from '@server/application/pipeline/issueReporter.js'
import { testRunLogRepo } from '@server/domain/testRuns/runLogRepository.js'
import type { Reporter, ReporterPayload } from './types.js'

export const issueTrackerReporter: Reporter = {
  name: 'issueTracker',

  async dispatch(payload: ReporterPayload): Promise<void> {
    const { applicationId, runId, summary, workspaceId } = payload

    // Only file issues when there are failures — a run with zero
    // failing tests doesn't warrant issue creation even when the
    // terminal status is 'failed' (e.g. a setup failure before tests ran).
    const failingCount = summary?.failed ?? 0
    if (failingCount === 0) {
      return
    }

    // `reportFailuresToIssueTracker` needs the failing test details. We
    // surface a minimal `IssueFailure` entry per failing test. Richer
    // detail (steps, screenshots) is available from the run's persisted
    // results — a future enhancement can load them here (enrich issue
    // bodies from stored TestResult documents).
    // For now the per-test name is enough for dedup-by-label + title.
    const failures: Parameters<typeof reportFailuresToIssueTracker>[0]['failures'] = [
      // Build one entry per failing test using the summary count as a
      // sentinel — the helper creates one issue per IssueFailure entry.
      // Since we don't carry individual test names in the ReporterPayload,
      // we emit a single aggregate entry whose label key is the runId so
      // it doesn't collide with future individual-test entries. This is an
      // intentionally conservative first integration; richer per-test
      // dispatch is left for later.
      ...Array.from({ length: 1 }, () => ({
        name: `Run ${runId}: ${failingCount} test${failingCount === 1 ? '' : 's'} failed`,
        testCaseId: undefined,
        error: `${failingCount} test${failingCount === 1 ? '' : 's'} failed — see the run for details.`,
      })),
    ]

    try {
      await reportFailuresToIssueTracker({
        applicationId,
        runId,
        failures,
        log: (level, msg) => {
          testRunLogRepo.append(runId, workspaceId, level, msg).catch((err) => {
            console.warn(`[issueTrackerReporter] couldn't write to the run log (run ${runId}): ${msg}`, err)
          })
        },
      })
    } catch (err) {
      console.warn(
        `[issueTrackerReporter] reportFailuresToIssueTracker threw (run ${runId}):`,
        err,
      )
    }
  },
}
