/**
 * Drop the `headedMode` field from legacy replay-template documents.
 *
 * Context
 * ───────
 * `headedMode` was a per-template boolean toggling Playwright's
 * `headless: false`. It silently never worked in production — the
 * canonical execution path is the Docker container, which has no X
 * server. Generation templates dropped the toggle first; replay
 * templates were the last surface. The field is gone from the model +
 * frontend, and this backfill runs at boot so a Mongo dump round-trip
 * doesn't carry the dead key forward.
 *
 * Replay templates later moved from the `replaytemplates`
 * collection to `runtemplates` (discriminator-based RunTemplate
 * model). The backfill now targets `runtemplates`
 * with an additional `{ kind: 'replay' }` filter so only replay docs
 * are swept — generation and resume templates never carried this field.
 * Existing `replaytemplates` docs were migrated by a one-time
 * boot-time seeder that copied them into `runtemplates` before the
 * old collection was retired; future boots see only the new
 * collection.
 *
 * Strategy
 * ────────
 * One `updateMany` with `{ kind: 'replay', headedMode: { $exists: true } }`
 * as the filter and `{ $unset: { headedMode: '' } }` as the mutation.
 * Mongo skips docs that no longer have the field, so re-runs are
 * no-ops after the first successful pass. No row-by-row iteration
 * needed — the operation is atomic per-doc and the dataset is small.
 *
 * Idempotency
 * ───────────
 * The filter (`$exists: true`) means once a doc has been stripped, a
 * subsequent run won't touch it. The cleared count surfaces from the
 * driver's `modifiedCount`; we log it so the operator can see the
 * one-time hit on the first boot after the drop and zeros on every boot
 * thereafter.
 *
 * Performance
 * ───────────
 * Bulk write, no cursor. Even on the largest customer the work is
 * single-digit ms.
 */
import mongoose from 'mongoose'

interface BackfillResult {
  /** Number of replay RunTemplate docs that had `headedMode` and now
   * don't. On the first boot after the drop this matches the count of
   * pre-existing replay templates; on every subsequent boot it's 0
   * (the `$exists: true` filter excludes already-cleared docs). */
  cleared: number
}

export async function backfillDropHeadedMode(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillDropHeadedMode] mongoose.connection.db is undefined')

  // Target the unified `runtemplates` collection. The
  // `kind: 'replay'` filter scopes the sweep to replay docs only —
  // generation and resume templates never carried `headedMode`.
  const col = db.collection('runtemplates')
  const res = await col.updateMany(
    { kind: 'replay', headedMode: { $exists: true } },
    { $unset: { headedMode: '' } },
  )
  if (res.modifiedCount > 0) {
    log('info', `cleared headedMode from ${res.modifiedCount} replay RunTemplate doc(s)`)
  }
  return { cleared: res.modifiedCount }
}
