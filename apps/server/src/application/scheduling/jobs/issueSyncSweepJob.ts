/**
 * issueSyncSweepJob — registers the continuous issue-sync poll as a
 * scheduled job.
 *
 * **Thin wrapper.** The per-binding incremental poll lives in
 * `runIssueSyncSweep`. This file owns only the registration + the operator
 * knobs.
 *
 * **Cadence is env-seeded, not hardcoded.** `ISSUE_SYNC_POLL_CRON` seeds the
 * poll interval (default every 15 minutes). The old `JIRA_SYNC_POLL_CRON`
 * still works and warns once. The interval is the sync's
 * latency floor, so operators tune it — but the SCOPE opt-in is per binding
 * (`syncEnabled`, default off), so an active job with no enabled bindings is
 * a harmless no-op. The scheduler's run-lease gives single-flight: a sweep
 * can't overlap a prior one still running.
 */
import { registerJob } from '../jobRegistry.js'
import { runIssueSyncSweep } from '@server/application/issueTracking/sync.js'
import { readSetting, type SettingNames } from '@server/infrastructure/llm/supplierSettings.js'

/** The poll-cadence setting, now and before. Named for Jira when it was the
 * only tracker. */
export const ISSUE_SYNC_POLL_CRON_NAMES: SettingNames = {
  canonical: 'ISSUE_SYNC_POLL_CRON',
  legacy: ['JIRA_SYNC_POLL_CRON'],
}

/** Poll cadence for the continuous issue sync. Env-seeded (a fresh catalog
 * row only); once the row exists the operator owns the schedule. */
function resolvePollCron(): string {
  const raw = readSetting(ISSUE_SYNC_POLL_CRON_NAMES)
  return raw && raw.length > 0 ? raw : '*/15 * * * *'
}

registerJob({
  jobId: 'issueSyncSweep',
  displayName: 'Issue tracker sync',
  description:
    'Checks connected issue trackers on a schedule and refreshes proposed tests as stories and defects change.',
  defaultCron: resolvePollCron(),
  defaultTimezone: 'UTC',
  // Bounded per-sweep by the page cap; 10 min headroom covers many bindings.
  maxDurationSec: 600,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runIssueSyncSweep(ctx.log, { abortSignal: ctx.abortSignal })
    return {
      metrics: {
        bindingsProcessed: result.bindingsProcessed,
        bindingsFailed: result.bindingsFailed,
        pagesFetched: result.pagesFetched,
        issuesSeen: result.issuesSeen,
        issuesEnqueued: result.issuesEnqueued,
        issuesSkipped: result.issuesSkipped,
      },
      rowsTouched: result.issuesEnqueued,
    }
  },
})
