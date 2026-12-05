/**
 * Rename the issue-source scope filter field from `filterJql` to
 * `scopeFilter` on every application.
 *
 * Context
 * ───────
 * The field holds an app's saved scope filter for its issue tracker. It was
 * named for Jira's query language when Jira was the only tracker. Other
 * trackers write their filter in their own language, so the field is now
 * named for its job. ADR 0036 records the decision.
 *
 * Strategy
 * ────────
 * Two `updateMany` calls on the raw collection, because the Mongoose schema
 * no longer knows `filterJql` and would drop it on read:
 *   1. A row that has both fields keeps `scopeFilter` and loses `filterJql`.
 *      Only a half-finished earlier run, or a write from new code before
 *      this step ran, can produce that, and the new field is the newer one.
 *   2. A row with only `filterJql` has it renamed with `$rename`, which moves
 *      the value in one atomic write per row.
 *
 * Idempotency
 * ───────────
 * Both filters require `issueSource.filterJql` to exist, so after one pass
 * nothing matches and a re-run writes nothing. No rollback copy is written:
 * a rename keeps every value, and a step with nothing to do writes nothing.
 */
import mongoose from 'mongoose'

interface RenameResult {
  /** Rows whose `filterJql` was moved to `scopeFilter`. */
  renamed: number
  /** Rows that already had `scopeFilter` and only lost `filterJql`. */
  droppedDuplicate: number
}

export async function renameIssueSourceFilter(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RenameResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[renameIssueSourceFilter] mongoose.connection.db is undefined')
  const col = db.collection('applications')

  const dropped = await col.updateMany(
    { 'issueSource.filterJql': { $exists: true }, 'issueSource.scopeFilter': { $exists: true } },
    { $unset: { 'issueSource.filterJql': '' } },
  )
  const renamed = await col.updateMany(
    { 'issueSource.filterJql': { $exists: true }, 'issueSource.scopeFilter': { $exists: false } },
    { $rename: { 'issueSource.filterJql': 'issueSource.scopeFilter' } },
  )

  if (renamed.modifiedCount > 0) {
    log('info', `renamed filterJql to scopeFilter on ${renamed.modifiedCount} application(s)`)
  }
  if (dropped.modifiedCount > 0) {
    log('warn', `dropped filterJql from ${dropped.modifiedCount} application(s) that already had scopeFilter`)
  }
  return { renamed: renamed.modifiedCount, droppedDuplicate: dropped.modifiedCount }
}
