/**
 * worktreeSweepJob — registers the stale-worktree cleanup as a
 * scheduled job.
 *
 * **Thin wrapper across a layer boundary.** The sweep itself lives in
 * `infrastructure/git/worktreeSweep.ts` (`runWorktreeSweep`) — it is a
 * filesystem/git primitive. This registration wrapper lives in the
 * application layer alongside the other job definitions and imports the
 * run function. Layering holds: `application/` → `infrastructure/`.
 *
 * **`code-owned-schedule`.** Daily at 04:00 UTC, staggered an hour
 * after the hard-delete sweep. Operator-visible, not operator-retimed.
 *
 * **Retention self-guard stays in the handler.** When
 * `OTTOTESTER_WORKTREE_RETENTION_DAYS === 0` (the default),
 * `runWorktreeSweep` returns `skipped: true` and touches nothing — the
 * catalog row is active-but-no-op. The env var, not the schedule, is
 * the operator's real on/off knob for forensic retention.
 */
import { registerJob } from '../jobRegistry.js'
import { runWorktreeSweep } from '@server/infrastructure/git/worktreeSweep.js'

registerJob({
  jobId: 'worktreeSweep',
  displayName: 'Stale test-run folder cleanup',
  description:
    'Removes leftover per-run working folders once their retention period has passed. Does nothing unless forensic retention is turned on.',
  defaultCron: '0 4 * * *',
  defaultTimezone: 'UTC',
  // Filesystem walk + git removals; 10 min is ample headroom.
  maxDurationSec: 600,
  editPolicy: 'code-owned-schedule',
  run: async (ctx) => {
    const result = await runWorktreeSweep(ctx.log)
    return {
      metrics: {
        skipped: result.skipped,
        removed: result.removed,
      },
      rowsTouched: result.removed,
    }
  },
})
