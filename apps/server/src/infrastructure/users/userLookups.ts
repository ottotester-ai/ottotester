/**
 * User-lookup primitives for cross-cutting display enrichment and
 * admin workflows. Reads Better Auth's `users` collection directly
 * (no Mongoose User model exists — the collection is owned by Better
 * Auth's adapter, see `infrastructure/auth/`).
 *
 * Two helpers, with deliberately asymmetric DB-unavailable behavior:
 *
 *   - `resolveUsersByIds` — **fail-soft.** Returns `{}` on ANY DB-
 *     side failure (Mongo not yet connected, query rejection,
 *     network blip after connection was healthy). The map is used
 *     for display enrichment only (showing email/name alongside an
 *     actorUserId in admin UIs). Losing the enrichment degrades the
 *     UI to bare-id rendering, which is acceptable — the underlying
 *     data is unaffected and the audit row / membership row / etc.
 *     still renders. Fail-soft also avoids cascading a transient DB
 *     blip into a non-data-affecting read failure.
 *
 *   - `resolveUserIdsByEmail` — **fail-loud.** Throws when Mongo is
 *     unavailable. The returned ids feed into query construction
 *     (the caller filters audit / membership rows by the resolved
 *     ids). Silently returning `[]` on a DB outage would tell the
 *     caller "no user matches that email" when really the lookup
 *     couldn't run — a false negative the operator has no way to
 *     distinguish from a genuine "no such user" result. Throwing
 *     forces the caller to surface the failure (500 the route)
 *     rather than misrepresent the answer.
 *
 * The asymmetry is the load-bearing design decision — the two
 * helpers look superficially similar but have fundamentally different
 * trust contracts with their callers. Don't unify them under a
 * shared "fail-soft" or "fail-loud" wrapper without re-deriving
 * which one each caller needs.
 */
import mongoose from 'mongoose'

/** Batch-load user docs by id, returning a map of `{ id → {email, name} }`.
 *
 * Fail-soft: returns `{}` on any DB-side failure — `mongoose.connection.db`
 * undefined (booting / Mongo down), or a query rejection / network
 * blip after the connection was healthy. Callers use this for display-
 * only enrichment, so losing the map degrades the UI to bare-id
 * rendering, which is acceptable for non-data-affecting reads.
 *
 * Better Auth's adapter may store `_id` as either an ObjectId or a
 * string depending on the insert path. We pass both shapes to `$in`
 * (safe — `$in` with mixed types matches whichever value is on disk).
 *
 * Missing users (deleted account, legacy row) are absent from the
 * returned map — callers should fall back to bare-id rendering in
 * that case rather than treating absence as an error. */
export async function resolveUsersByIds(
  ids: readonly string[],
): Promise<Record<string, { email?: string; name?: string }>> {
  if (ids.length === 0) return {}
  const db = mongoose.connection.db
  if (!db) return {}
  const users = db.collection('users')
  const orShapes: unknown[] = [...ids]
  for (const id of ids) {
    if (/^[0-9a-fA-F]{24}$/.test(id)) {
      orShapes.push(new mongoose.Types.ObjectId(id))
    }
  }
  // Wrap the query itself so a transient DB error (network blip,
  // collection-level failure that surfaces after `connection.db` is
  // set) honors the fail-soft contract instead of escaping as an
  // exception. Documented intent is "display enrichment degrades to
  // bare-id rendering on any DB-side failure"; the guard above only
  // covers the "Mongo never came up" branch.
  try {
    const docs = (await users
      .find({ _id: { $in: orShapes } } as never, { projection: { _id: 1, email: 1, name: 1 } })
      .toArray()) as Array<{ _id: unknown; email?: string; name?: string }>
    const out: Record<string, { email?: string; name?: string }> = {}
    for (const d of docs) {
      out[String(d._id)] = { email: d.email, name: d.name }
    }
    return out
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[userLookups] resolveUsersByIds query failed; degrading to bare-id rendering: ${msg}`)
    return {}
  }
}

/** The `createdAt` of one user account, or `null` when the user can't be
 * read (missing row, or Mongo unavailable). Better Auth's adapter may store
 * `_id` as an ObjectId or a string, so both shapes are tried.
 *
 * Fail-soft to `null` deliberately: the one caller is the signup-grant
 * eligibility check, which must be conservative — if we can't confirm
 * the account was created on/after the launch cutoff, we DON'T grant. A `null`
 * therefore reads as "ineligible," never as "eligible," so a transient read
 * failure can't hand out a grant it shouldn't. */
export async function resolveUserCreatedAt(userId: string): Promise<Date | null> {
  const db = mongoose.connection.db
  if (!db) return null
  const idShapes: unknown[] = [userId]
  if (/^[0-9a-fA-F]{24}$/.test(userId)) idShapes.push(new mongoose.Types.ObjectId(userId))
  try {
    const doc = (await db
      .collection('users')
      .findOne({ _id: { $in: idShapes } } as never, { projection: { createdAt: 1 } })) as
      | { createdAt?: Date }
      | null
    return doc?.createdAt instanceof Date ? doc.createdAt : null
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[userLookups] resolveUserCreatedAt query failed for user=${userId}: ${msg}`)
    return null
  }
}

/** Resolve a single email to the matching user id(s). Case-
 * insensitive (Better Auth stores emails as-typed; this helper
 * normalizes for matching). Returns an empty array when no user
 * matches — callers should treat that as "user does not exist."
 *
 * Fail-loud: throws when `mongoose.connection.db` is unavailable.
 * Callers feed the returned ids into query construction (filtering
 * audit / membership rows by id), so a silent `[]` on a DB outage
 * would falsely tell the caller "no such user" when really the
 * lookup couldn't run. Throw → caller 500s → operator sees the
 * real failure mode. */
export async function resolveUserIdsByEmail(email: string): Promise<string[]> {
  const db = mongoose.connection.db
  if (!db) {
    throw new Error('users collection unavailable (mongoose.connection.db is undefined)')
  }
  const users = db.collection('users')
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const docs = (await users
    .find(
      { email: { $regex: `^${escaped}$`, $options: 'i' } } as never,
      { projection: { _id: 1 } },
    )
    .toArray()) as Array<{ _id: unknown }>
  return docs.map((d) => String(d._id))
}
