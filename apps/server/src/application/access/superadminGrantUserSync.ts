/**
 * Project the `superadminGrants` collection onto the User doc's
 * `isSuperadmin` boolean.
 *
 * The grant collection is the source of truth, but the boolean on the
 * User doc still has consumers we cannot retire yet:
 *
 *   1. Better Auth's admin plugin allowlist (`adminUserIds`) is built
 *      from `users.isSuperadmin: true` at boot in `index.ts`. The
 *      admin plugin gates impersonation; if the flag isn't synced,
 *      a freshly granted superadmin can hit `/api/admin/*` (the
 *      `requireSuperadmin` middleware now reads the grant collection)
 *      but can't impersonate.
 *
 *   2. Pre-Slice-1 session-flag readers — `req.user.isSuperadmin` is
 *      threaded into Better Auth's session resolution and may be read
 *      by future code paths that haven't been ported to the grant
 *      lookup. Keeping the flag truthful is cheap defense-in-depth.
 *
 * The sync therefore runs as a post-write step on every grant create
 * / revoke. Failures here are intentionally LOUD (thrown) — a divergent
 * User flag is a security-significant inconsistency, not a stat-page
 * blip. The route layer catches and surfaces to the operator; the
 * grant write has already succeeded at that point but the next-request
 * authority check still reads the grant collection so the system is
 * correct (the operator just sees an error from the projection
 * attempt and can manually reconcile).
 *
 * Lives in `application/` rather than `domain/superadminGrants/`
 * because it touches the User collection (owned by Better Auth's
 * MongoDB adapter, not by `domain/superadminGrants/`) — orchestrating
 * a cross-collection write is an application-layer concern.
 */
import mongoose from 'mongoose'

/** Set `users.isSuperadmin = true` for the given user id. Idempotent.
 * Used after `createGrant` succeeds. */
export async function projectGrantOnUserFlag(userId: string): Promise<void> {
  const coll = userCollection()
  // Better Auth's MongoDB adapter generates string `_id` for User docs
  // in this codebase. `findOne({_id: id})` is the standard probe
  // pattern (matches `superadminBootstrap.listSuperadminUserIds`).
  // `updateOne` with `{$set}` is idempotent — re-running on an
  // already-flagged user is a no-op.
  const result = await coll.updateOne(
    { _id: userId } as never,
    { $set: { isSuperadmin: true } },
  )
  if (result.matchedCount === 0) {
    throw new Error(
      `projectGrantOnUserFlag: no users row matched _id='${userId}' — User doc must exist before the grant is created`,
    )
  }
}

/** Set `users.isSuperadmin = false` for the given user id. Idempotent.
 * Used after `deleteGrantByUserId` succeeds. */
export async function clearGrantOnUserFlag(userId: string): Promise<void> {
  const coll = userCollection()
  const result = await coll.updateOne(
    { _id: userId } as never,
    { $set: { isSuperadmin: false } },
  )
  if (result.matchedCount === 0) {
    // A revoke with no matching User row is a soft inconsistency
    // (the User was hard-deleted but the grant lingered) — log but
    // don't throw, the grant deletion is the load-bearing action and
    // it succeeded. Caller sees no error; admin UI just shows the
    // grant gone.
    console.warn(
      `[superadminGrant] clearGrantOnUserFlag: no users row matched _id='${userId}' — User row missing, grant cleared anyway`,
    )
  }
}

function userCollection() {
  const db = mongoose.connection.db
  if (!db) {
    throw new Error('[superadminGrantUserSync] mongoose.connection.db is undefined')
  }
  return db.collection('users')
}
