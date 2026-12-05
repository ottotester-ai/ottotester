/**
 * Worktree sweeper — cleanup of stale per-run worktrees.
 *
 * Active when `OTTOTESTER_WORKTREE_RETENTION_DAYS > 0`. Default 0 means
 * worktrees are removed at run-end (success or fail) and the sweep is
 * a no-op — useful only when an operator opts into forensic retention.
 *
 * **Scheduling.** This used to own a private daily tick at
 * 04:00 UTC wired directly into server boot. It now runs ONLY via the
 * Global Admin scheduled-jobs catalog: the registry entry
 * `worktreeSweep` (a `code-owned-schedule` job) calls
 * `runWorktreeSweep` on the catalog runner's tick, so the cadence is
 * operator-visible (last-run / next-run / pause / run-now) without
 * being operator-retimable. The bespoke `setInterval` + `lastFiredDay`
 * gate it carried before is gone — the catalog runner is the single
 * timer now. The retention self-guard stays HERE, so the row can be
 * active-but-no-op when retention is 0 (the operator's actual knob is
 * the env var, not the schedule).
 *
 * Idempotent: removing an already-removed worktree just no-ops, so a
 * concurrent claim or a missed day is harmless.
 */
import { sweepStaleWorktrees } from './appRepo.js'
import { getWorktreeRetentionDays } from './stateLayout.js'

type SweepLog = (level: 'info' | 'warn', msg: string) => void

const defaultLog: SweepLog = (lvl, msg) => console.log(`[worktreeSweep] ${lvl}: ${msg}`)

/** Result of one worktree sweep pass. Mirrors the
 * `{ skipped, ... }` shape the other catalog sweepers return so the
 * job-definition wrapper can adapt it into `JobRunResult` uniformly. */
export interface WorktreeSweepResult {
  /** True when retention is 0 — the sweep self-guarded and did no
   * work. The catalog row is still active; the env var is the real
   * on/off. */
  skipped: boolean
  /** Stale worktrees removed on this pass. Zero when skipped. */
  removed: number
}

/** Run one worktree sweep pass. Self-guards on
 * `OTTOTESTER_WORKTREE_RETENTION_DAYS === 0` (returns `skipped: true`
 * without touching the filesystem). Safe to call manually (tests,
 * admin tooling) and from the scheduled-jobs runner. */
export async function runWorktreeSweep(
  log: SweepLog = defaultLog,
): Promise<WorktreeSweepResult> {
  if (getWorktreeRetentionDays() === 0) {
    // Retention disabled — worktrees are already torn down at run-end.
    // No-op so the catalog row can stay active without doing harm.
    return { skipped: true, removed: 0 }
  }
  const { removed } = await sweepStaleWorktrees()
  if (removed.length > 0) {
    log('info', `removed ${removed.length} stale worktree(s)`)
  }
  return { skipped: false, removed: removed.length }
}
