/**
 * sharedSetFileSweepJob — registers the daily unused data-set file
 * cleanup as a scheduled job.
 *
 * Thin wrapper: the cleanup itself lives in `runSharedSetFileSweep`.
 * This file owns only the catalog registration.
 *
 * `code-owned-schedule`, daily at 05:00 UTC — staggered after the other
 * cleanups (run files 02:00, deleted data 03:00, test-run folders 04:00).
 * Operators can see, pause and run it now, but not retime it.
 */
import { registerJob } from '../jobRegistry.js'
import { runSharedSetFileSweep } from '@server/application/scheduling/sharedSetFileSweep.js'

registerJob({
  jobId: 'sharedSetFileSweep',
  displayName: 'Unused data-set file cleanup',
  description:
    'Deletes files uploaded to shared data sets once no row uses them, after a day’s grace, and the files of data sets that were deleted.',
  defaultCron: '0 5 * * *',
  defaultTimezone: 'UTC',
  // One listing of stored files plus a delete per unused one; 30 min
  // headroom for a large backlog on first enablement.
  maxDurationSec: 1800,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runSharedSetFileSweep(ctx.log)
    return {
      metrics: {
        filesScanned: result.filesScanned,
        filesDeleted: result.filesDeleted,
        setsRemoved: result.setsRemoved,
        leftoversFinished: result.leftoversFinished,
      },
      rowsTouched: result.filesDeleted + result.setsRemoved + result.leftoversFinished,
    }
  },
})
