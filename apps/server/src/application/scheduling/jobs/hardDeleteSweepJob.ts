/**
 * hardDeleteSweepJob — registers the expired-soft-delete cleanup as a
 * scheduled job.
 *
 * **Thin wrapper.** The cascade logic lives in `runHardDeleteSweep`.
 * This file owns only the catalog registration.
 *
 * **`code-owned-schedule`.** The 03:00 UTC cadence is coupled to the
 * recovery-window product contract (a customer's 30-day undo window).
 * Operators see + pause + run-now, but must not retime it.
 *
 * **`maxDurationSec`.** Generous (30 min). A cascade across many
 * expired orgs/workspaces, each deleting every workspace-scoped doc,
 * can be slow; the cap exists to catch a wedged run, not to bound a
 * normal one.
 */
import { registerJob } from '../jobRegistry.js'
import { runHardDeleteSweep } from '@server/application/scheduling/hardDeleteSweep.js'

registerJob({
  jobId: 'hardDeleteSweep',
  displayName: 'Deleted-data cleanup',
  description:
    'Permanently removes organizations, workspaces, and archived items whose recovery window has passed.',
  defaultCron: '0 3 * * *',
  defaultTimezone: 'UTC',
  // Cascades can be slow on large tenants — 30 min headroom.
  maxDurationSec: 1800,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runHardDeleteSweep(ctx.log)
    return {
      metrics: {
        orgs: result.orgs,
        workspaces: result.workspaces,
        archivedSuites: result.archivedSuites,
        archivedVariants: result.archivedVariants,
      },
      rowsTouched:
        result.orgs + result.workspaces + result.archivedSuites + result.archivedVariants,
    }
  },
})
