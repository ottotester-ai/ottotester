/**
 * verifyAllModelsJob — registers the model-verification sweep as a
 * scheduled job.
 *
 * **Thin wrapper.** The actual iterate-and-check loop lives in
 * `application/modelVerification/verifyAllModels.ts`. The per-row
 * "Check now" admin route also calls `verifyModel` directly, so the
 * scheduled path and the manual path execute the identical code.
 *
 * **Cadence.** Every 20 minutes. Aligned with the issue's stated
 * default; operator-tunable via the standard scheduled-job schedule
 * dialog.
 *
 * **Failure alerts.** The schema defaults `onFailure: 'silent'` for
 * fresh rows, which is the v1 contract for this job — Global Admin is
 * the internal-staff trust boundary; the catalog page + the sub-nav
 * red-dot badge are the surfaces operators read. Future enterprise
 * Global Admin can opt into a push channel by flipping `onFailure`
 * via the slice-2 Configure dialog once that channel exists.
 *
 * The `'silent'` default is doubly important: the sweep
 * itself emits a per-target `model.health_failed` notification on each
 * model that transitions into failure, and the job `run` re-throws
 * when any target fails (so the run row records `failed`). Were
 * `onFailure` not silent, that throw would ALSO fire a
 * `schedule.job_failed` alert for the same sweep — double-notifying
 * the operator. Silent keeps the per-target events the single signal.
 *
 * **editPolicy.** `schedule-editable` — operators can re-time the
 * sweep (e.g. drop to every 5 minutes during a known issue). The job
 * is not tied to any code-managed cadence the way the maintenance
 * sweepers are.
 */
import { registerJob } from '../jobRegistry.js'
import { verifyAllModels } from '@server/application/modelVerification/index.js'

registerJob({
  jobId: 'verifyAllModels',
  displayName: 'Model health check',
  description:
    'Runs a tiny call against every configured agent model and the embedding model so the Models page reflects current health.',
  defaultCron: '*/20 * * * *',
  defaultTimezone: 'UTC',
  maxDurationSec: 120,
  editPolicy: 'schedule-editable',
  run: async (ctx) => {
    const report = await verifyAllModels(ctx.log)
    // Throw on any failing target so the runner records the row as
    // `failed` in the audit. The catalog UI is the operator-visible
    // surface (per the in-app-only design); the throw drives the
    // ScheduledJobRun's status so the durable record exists.
    if (report.notWorking > 0) {
      throw new Error(
        `${report.notWorking} of ${report.total} model targets are not working — see the Models page for details.`,
      )
    }
    return {
      metrics: {
        total: report.total,
        working: report.working,
        notWorking: report.notWorking,
      },
      rowsTouched: report.total,
    }
  },
})
