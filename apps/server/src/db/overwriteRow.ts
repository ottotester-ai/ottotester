/**
 * The update that makes a stored row equal to another version of itself,
 * field for field.
 *
 * Used where a whole row is put in place of another: a copy of tests
 * replacing a target test with the source's version, and Undo putting the
 * earlier version back. Each owning repository runs the update against its
 * own model.
 *
 * **Why an update rather than `replaceOne`.** Mongoose leaves immutable
 * fields (`workspaceId`, and `createdAt` under `timestamps`) out of a
 * write that names them. In a `replaceOne` that drops them from the stored
 * row entirely; in an `updateOne` it only skips setting them, and they stay
 * as they were, which is the value they should keep anyway. A field the
 * new version lacks is unset, so nothing of the old version is left behind.
 *
 * Lives in `db/` beside the other helpers every model's repository shares.
 */

/** Never written: the row's identity, the version key Mongoose keeps, and
 * the stamps the model maintains itself. */
const KEPT_FIELDS = ['_id', '__v', 'workspaceId', 'createdAt', 'updatedAt'] as const

export interface OverwriteUpdate {
  $set: Record<string, unknown>
  $unset?: Record<string, ''>
}

/**
 * `$set` every field of `next`, and `$unset` every field `current` has that
 * `next` does not. `alsoKeep` names more fields to leave as they are.
 */
export function overwriteUpdate(
  current: Record<string, unknown>,
  next: Record<string, unknown>,
  alsoKeep: readonly string[] = [],
): OverwriteUpdate {
  const keep = new Set<string>([...KEPT_FIELDS, ...alsoKeep])
  const $set: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(next)) {
    if (keep.has(k) || v === undefined) continue
    $set[k] = v
  }
  const $unset: Record<string, ''> = {}
  for (const k of Object.keys(current)) {
    if (keep.has(k) || k in $set) continue
    $unset[k] = ''
  }
  // Mongo refuses an empty operator, so leave `$unset` out when nothing goes.
  return Object.keys($unset).length > 0 ? { $set, $unset } : { $set }
}
