/**
 * traceRetentionSweepJob — registers the daily run file cleanup as a
 * scheduled job.
 *
 * Thin wrapper across the layer boundary: the sweep itself
 * (`runTraceRetentionSweep`) lives in `application/runs/` because it
 * orchestrates domain reads (TestRun, Workspace) over the artifact
 * store. This file is just the catalog registration.
 *
 * The `jobId` keeps its original name from when the job only pruned
 * traces, so existing schedule rows and run history stay attached to
 * it. The display name and description say what it does now: prune
 * traces everywhere, and delete whole old runs where the storage does
 * not expire them itself (disk).
 *
 * `code-owned-schedule`, daily at 02:00 UTC — staggered from the other
 * sweepers (hardDelete 03:00, worktree 04:00). Operator-visible
 * (pause / run-now / history) but not operator-retimed. Both windows
 * are operator-tunable on Admin → Artifacts, so the schedule stays
 * code-owned.
 */
import { registerJob } from '../jobRegistry.js'
import { runTraceRetentionSweep } from '@server/application/runs/traceRetentionSweep.js'

registerJob({
  jobId: 'traceRetentionSweep',
  displayName: 'Run file cleanup',
  description:
    'Deletes Playwright trace files once runs pass the trace window, keeping each run’s report. When run files are kept on this server’s disk, it also deletes runs older than the age limit. Set both on Admin → Artifacts.',
  defaultCron: '0 2 * * *',
  defaultTimezone: 'UTC',
  // Cursor over aged runs + a store delete each; 30 min headroom for a
  // large backlog on first enablement.
  maxDurationSec: 1800,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runTraceRetentionSweep(ctx.log)
    return {
      metrics: {
        runsScanned: result.runsScanned,
        runsPruned: result.runsPruned,
        windowDays: result.windowDays,
        oldRunsScanned: result.oldRunsScanned,
        runsDeleted: result.runsDeleted,
        ...(result.maxAgeDays !== null ? { maxAgeDays: result.maxAgeDays } : {}),
      },
      rowsTouched: result.runsPruned + result.runsDeleted,
    }
  },
})
