/**
 * DataBinding — execution config that ties one test to one
 * TestDataSet.
 *
 * The Set has no opinion about how anyone reads from it; the
 * Binding carries the consumption mode and per-step
 * field-to-column mapping.
 *
 * ── A link is found by its test's id ────────────────────────────
 *
 * Runs, provisioning and the screens all look a link up by
 * `testCaseId`, so none is made without one: the field is required
 * here, the repository's create input requires it, and the unique
 * index covers real ids only. A link saved without one was read by
 * nothing, and the next write of its test made it a second one.
 *
 * ── Single-source cap ───────────────────────────────────────────
 *
 * At most one DataBinding per test. The cap lives at the API + UI
 * layer + this repository's create gate. Lifting the cap enables
 * multi-source as a future slice. The unique index below enforces it
 * at the storage seam too — defense-in-depth.
 *
 * ── Orphan-on-Set-delete ────────────────────────────────────────
 *
 * When a TestDataSet is deleted, every binding that references it
 * is preserved with `wasOrphaned: true` and `setId` cleared.
 * Matches the project's "preserve user edits as orphans" cascade
 * rule — operators' field-mapping work survives an upstream
 * delete; the UI surfaces them as "originally bound to
 * <deleted Set>" so the operator can re-bind.
 *
 * ── Field mappings ──────────────────────────────────────────────
 *
 * `fieldMappings` is a Map<scriptFieldName, columnName>.
 * Convention by default — slice 4's auto-create populates the
 * map by matching column names to script field names. Per-step
 * overrides land via the slice-3 mapper UI; the override flag
 * persists on the binding so a regeneration that re-runs the
 * convention doesn't clobber the operator's manual overrides.
 *
 * ── Consumption ─────────────────────────────────────────────────
 *
 * `consumption` is `'reusable' | 'single-use'`. Single-use binds
 * to `$CONSUMED`: the row-pick service atomically flips false →
 * true. Reusable doesn't touch `$CONSUMED`. How many rows a run
 * covers is a per-run choice (one row by default; "all rows"
 * pins each index in the run loop) — NOT a stored binding setting.
 * The legacy `iteration` field (rowsPerRun / order / startRow) was
 * the dead per-binding fan-out config; it has since been removed.
 */

import mongoose, { Schema, type Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export type DataBindingConsumption = 'reusable' | 'single-use'

/** Severity of a single regeneration-diff entry.
 *
 *   - `'blocking'`     — a mapped script field now references a column
 *                       that doesn't exist on the bound Set. Run-dispatch
 *                       refuses until resolved.
 *   - `'warning'`      — the regenerated script introduces a new field
 *                       that isn't mapped to any column. Runs proceed
 *                       (the field falls to the script's literal at
 *                       runtime); the operator can wire it up at leisure.
 *   - `'informational'` — the regenerated script no longer references
 *                       a field that the previous version mapped. The
 *                       mapping is stale but harmless; clean-up offered.
 *
 * Ordering is load-bearing for the pending-changes UI: severity first
 * (blocking → warning → informational), then within each severity by
 * kind (renames → adds → removes). The diff service emits in that order
 * so the renderer doesn't re-sort. */
export type BindingDiffSeverity = 'blocking' | 'warning' | 'informational'

/** Kind of regeneration change. */
export type BindingDiffKind = 'rename' | 'add' | 'remove'

/** One row in the pending-changes view. `field` is the script-field
 * name; `previousColumn` / `nextColumn` carry the binding's column
 * reference before/after the regeneration depending on `kind`. */
export interface IBindingDiffEntry {
  field: string
  kind: BindingDiffKind
  severity: BindingDiffSeverity
  /** The column the previous mapping pointed at — populated on
   * `remove` (the field went away; the column it mapped to is the
   * relevant historical context) and `rename` (the column-name shift
   * the operator should review). Empty on `add`. */
  previousColumn?: string
  /** The column the regenerated script's field expects — populated
   * on `rename` (the field is now mapped here) and `add` (the field
   * is unmapped, and this is the column-name suggestion the auto-
   * convention would pick). Empty on `remove`. */
  nextColumn?: string
  /** Operator-readable phrasing the pending-changes view renders. The
   * domain layer composes the string so route + UI don't drift from
   * each other. */
  message: string
}

/** The full diff stamped on a binding when a regenerated script's
 * field shape diverges from what the binding mapped. `null` means
 * no pending changes — the steady state for an already-converged
 * binding. */
export interface IBindingPendingDiff {
  /** Script the diff was computed against. Stamped so a UI reading
   * stale data can verify the binding still points at the same
   * script the diff was about. */
  scriptId: string
  /** When the diff was stamped. The pending-changes banner reads
   * this for "stamped N minutes ago" copy. */
  computedAt: Date
  /** Snapshot of the previous script's field shape — the
   * pre-regeneration shape. The "Discard regeneration" path would
   * use this if/when a future slice persists the previous script
   * source for rollback. */
  previousFieldNames: string[]
  /** Snapshot of the regenerated script's field shape. */
  nextFieldNames: string[]
  entries: IBindingDiffEntry[]
}

export interface IDataBinding extends Document<string> {
  _id: string
  workspaceId: string
  /** The TestScript this binding configures. The script's id is a
   * content hash that changes on every regeneration, so it is NOT the
   * binding's identity — it is updated in place when the test is
   * regenerated. Indexed for lookups; no longer unique (the uniqueness
   * moved to `testCaseId`). */
  scriptId: string
  /** The stable OttoTester test this binding belongs to.
   * This — not `scriptId` — is the binding's identity: a test that is
   * written again keeps its `testCaseId`, so the one binding (and its
   * bound Set + operator field-mapping work) survives. Unique per test.
   * Every new binding has one. Absent only on an older row: one whose
   * script has no test, or the one of two links the startup repair set
   * aside (`archived`). */
  testCaseId?: string | null
  /** The TestDataSet this binding reads from. Cleared (null)
   * when the Set is deleted; `wasOrphaned` flips true at the
   * same time. */
  setId: string | null
  /** Map<scriptFieldName, columnName>. Convention by default;
   * per-step overrides land via the slice-3 mapper UI. */
  fieldMappings: Map<string, string>
  /** Per-field flag — true when the operator manually overrode
   * the convention. The regeneration diff (slice 4) preserves
   * overridden mappings even when the script's field shape
   * shifts, so a re-converging convention doesn't clobber the
   * operator's manual work. */
  overrides: Map<string, boolean>
  consumption: DataBindingConsumption
  /** Set true when the parent TestDataSet was deleted (cascade
   * orphan). The binding survives so the operator can re-bind
   * without losing field-mapping work; the UI surfaces it as
   * "originally bound to <deleted Set>" until re-bound. */
  wasOrphaned: boolean
  /** Set aside: kept with everything on it, read by no run. The startup
   * repair sets it on the one of a test's two links runs don't read. */
  archived: boolean
  /** Pending regeneration diff. Stamped by the generator's
   * post-success hook when a regenerated script's field shape
   * diverges from what the binding maps. `null` means converged —
   * no operator action required.
   *
   * Run-dispatch reads this field via `planBindingExecution`: when
   * any entry has `severity: 'blocking'`, the run is refused with a
   * pointer back to the pending-changes view. Warning + informational
   * entries do NOT block. */
  pendingDiff: IBindingPendingDiff | null
  createdAt: Date
  updatedAt: Date
}

const DataBindingSchema = new Schema<IDataBinding>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    scriptId: { type: String, required: true, index: true },
    // testCaseId is the binding's stable identity. Required, so no link
    // is saved without one. The unique index below also serves lookups,
    // so there is no path-level `index: true` here.
    testCaseId: { type: String, required: true },
    // setId is nullable — cleared on cascade orphan when the
    // parent Set is deleted. Index for the bound-tests-on-set
    // surface (slice 3 reads "every binding for this setId").
    setId: { type: String, default: null, index: true },
    fieldMappings: { type: Map, of: String, default: {} },
    overrides: { type: Map, of: Boolean, default: {} },
    consumption: {
      type: String,
      enum: ['reusable', 'single-use'],
      required: true,
      default: 'reusable',
    },
    wasOrphaned: { type: Boolean, required: true, default: false },
    archived: { type: Boolean, required: true, default: false },
    // pendingDiff is stored as Mixed because Mongoose's typed sub-
    // schemas would require pre-declaring every entry-shape variant
    // and the diff itself is the load-bearing operator-facing
    // payload, not a per-field projection. The repository validates
    // shape at write time; reads project the whole field.
    pendingDiff: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  // Mongoose-managed timestamps — bumps `updatedAt` on every
  // `.save()` AND `.findOneAndUpdate()` automatically. Avoids
  // the rotted-after-first-write trap from manual handling.
  { timestamps: true },
)

/** The index that holds a test to one binding. A name of its own, because
 * Mongo can't change the filter of an index in place: the startup repair
 * (`backfillDataBindingTestCaseId`) drops the one before it. */
export const TEST_LINK_INDEX = 'testCaseId_1_partial'

// Identity is the stable `testCaseId`: at most one binding per test, and a
// test that is written again updates the one it has. The filter asks for a
// string, like the other partial indexes (`TestDataSet`), so a row without
// an id, or with a stray null, is left out. A sparse index leaves out only
// a missing field: with a stored null, the whole database could hold one
// binding without an id. `scriptId` keeps a plain (non-unique) index from
// its field definition.
DataBindingSchema.index(
  { testCaseId: 1 },
  {
    unique: true,
    partialFilterExpression: { testCaseId: { $exists: true, $type: 'string' } },
    name: TEST_LINK_INDEX,
  },
)

export const DataBinding = mongoose.model<IDataBinding>(
  'DataBinding',
  DataBindingSchema,
  'databindings',
)
