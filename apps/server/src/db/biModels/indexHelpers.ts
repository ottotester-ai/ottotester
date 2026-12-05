/**
 * Shared Mongoose-index helpers for the BI models. Centralizes the
 * one-or-two-line idioms that recur across multiple `bi/` collections
 * so a tweak (e.g. tightening a partial-filter expression) is a single
 * edit rather than a sweep.
 *
 * Today: `scopedTrendIndex` covers the per-(workspace|application|
 * variant) time-series index pattern used by `RunScore` and
 * `RunPlanScore`. Future BI collections that grow trend dashboards
 * (e.g. healer-stage or analyzer-stage audit results) will use the
 * same shape — landing them here keeps the call sites identical and
 * prevents the sparse-vs-partialFilterExpression subtlety from being
 * relitigated per collection.
 */
import type { Schema } from 'mongoose'

/**
 * Add a `(scopeField, createdAt desc)` index that only contains rows
 * where `scopeField` is present. Use for OPTIONAL scope fields
 * (`applicationId`, `variantId`) — for required fields just call
 * `schema.index({ field: 1, createdAt: -1 })` directly.
 *
 * Why `partialFilterExpression` and not `sparse: true`:
 *   On a COMPOUND index, `sparse: true` only excludes documents that
 *   are missing EVERY indexed field. Since `createdAt` is always
 *   present on BI audit rows, a sparse marker on
 *   `{ applicationId, createdAt }` would index every row — defeating
 *   the size-reduction goal.
 *   `partialFilterExpression: { [scopeField]: { $exists: true } }` is
 *   the correct primitive: "index only rows where this field exists."
 *   A review of `RunPlanScore` caught this on
 *   originally-sparse indexes; both `RunScore` and `RunPlanScore`
 *   converted in the same pass + extracted here so future BI
 *   collections inherit the right pattern without copying the bug.
 */
export function scopedTrendIndex<T>(
  schema: Schema<T>,
  scopeField: string,
): void {
  schema.index(
    { [scopeField]: 1, createdAt: -1 },
    { partialFilterExpression: { [scopeField]: { $exists: true } } },
  )
}
