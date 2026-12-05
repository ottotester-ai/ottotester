/**
 * Registers the daily new-release check as a scheduled job.
 *
 * **Thin wrapper.** The check lives in `application/scheduling/releaseCheck.ts`.
 * The Global Admin panel's Check for updates button runs this same job
 * through the Scheduled Jobs run-now route, so the daily run and the button
 * run identical code.
 *
 * **Never fails on GitHub.** A GitHub that is down, slow or answers
 * strangely is recorded for the panel and ends the run as a success with
 * `status: 'failed'` in its metrics. Throwing would page the admins about
 * GitHub's bad day through `schedule.job_failed`.
 *
 * **Always seeded active.** `RELEASE_CHECK_ENABLED=false` is read on every
 * run instead of seeding a disabled row, because a row seeded disabled
 * would stay disabled after the setting is turned back on.
 *
 * **`schedule-editable`.** Nothing upstream sets the time of day, so an
 * operator may move it.
 */
import { registerJob } from '../jobRegistry.js'
import { RELEASE_CHECK_JOB_ID, runReleaseCheck } from '@server/application/scheduling/releaseCheck.js'

registerJob({
  jobId: RELEASE_CHECK_JOB_ID,
  displayName: 'New release check',
  description:
    "Checks GitHub's public list of OttoTester releases once a day and tells the Global Admins when a newer one is out. Sends nothing about this install. RELEASE_CHECK_ENABLED=false turns it off.",
  defaultCron: '30 6 * * *',
  defaultTimezone: 'UTC',
  // One request with a 10-second limit, then one notice per global admin.
  maxDurationSec: 120,
  editPolicy: 'schedule-editable',
  run: async (ctx) => {
    const outcome = await runReleaseCheck(ctx.log, { signal: ctx.abortSignal })
    return {
      metrics: {
        ...outcome,
        // A build or setup that never checks is not a skip worth reading.
        notApplicable: ['off', 'not-a-release', 'not-set-up'].includes(outcome.status),
      },
    }
  },
})
