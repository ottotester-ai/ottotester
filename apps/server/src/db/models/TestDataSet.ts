/**
 * TestDataSet — the unified test-data primitive that replaces the
 * four-mode Shared Data Set.
 *
 * A TestDataSet is a matrix of rows and columns the operator owns.
 * It has no opinion about how it's read: iteration count, ordering,
 * and consumption all live on the DataBinding (per-script
 * execution config). Operators interact with a Set as a CSV-ish
 * table; per-step bindings live elsewhere.
 *
 * The schema and repositories first landed behind a
 * `TEST_DATA_UNIFY_ENABLED` feature flag, which has since been
 * removed. The old Shared Data Set primitive
 * (TestData.sharedSets[]) was later migrated and stripped.
 *
 * ── Vocabulary lock ─────────────────────────────────────────────
 *
 * "Set" is the in-code shorthand; "Test Data Set" is the formal
 * prose surface. NEVER "pool", "static", "expected-values",
 * "inputs", "shared data set", or "record" in any user-facing
 * string. The four old modes collapse to one shape: rows + columns
 * + a per-row $CONSUMED system column.
 *
 * ── System-column convention ────────────────────────────────────
 *
 * The `$` prefix is reserved for system-managed columns. v1 has
 * one: `$CONSUMED` (per-row boolean, atomic single-use claim
 * marker). The column-create API rejects operator names starting
 * with `$`; row writes that try to set a `$`-prefixed key get
 * routed through system-only helpers.
 *
 * ── Sensitive columns ───────────────────────────────────────────
 *
 * Each column carries a `sensitive: boolean` flag (default false).
 * Sensitive cells store cleartext at rest in v1 (credential-system
 * integration is a fast-follow); the slice-2 UI masks the cell by
 * default and audit-logs every reveal. Operators are documented to
 * use the existing credentials system for real secrets — `sensitive`
 * is the minimum-responsible-bar v1 ships, not a vault.
 *
 * ── Cascade semantics ───────────────────────────────────────────
 *
 * When a TestDataSet is deleted, every DataBinding that references
 * it is orphaned with `wasOrphaned: true` (per the project's
 * "preserve user edits as orphans" cascade rule). The bindings'
 * `setId` field is cleared; the UI surfaces them under
 * "originally bound to <deleted Set>". Lifecycle helpers live in
 * the dataBindings repository.
 */

import mongoose, { Schema, type Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

/** Reserved system column. The `$` prefix names a column as
 * system-managed: name-locked, type-locked, delete-locked. v1 has
 * exactly one. */
export const SYSTEM_CONSUMED_COLUMN = '$CONSUMED' as const

/** Predicate for the operator-facing column-create gate. Returns
 * true when the name begins with `$` (reserved) — caller should
 * reject. Pure; no I/O. */
export function isSystemColumnName(name: string): boolean {
  return name.startsWith('$')
}

/** Column value types the v1 matrix supports. `file` reuses the
 * existing `IFileCell` shape from the old Shared Data Set work
 * — see the row schema for the per-cell file map.
 * Future structured types (email, phone, URL with validation)
 * extend this enum additively; v1 keeps the set small. */
export type TestDataSetColumnType = 'string' | 'number' | 'boolean' | 'date' | 'file'

/** A column on a TestDataSet matrix.
 *
 * `name` is the operator-visible identifier (no rename support in
 * slice 1 — column renames land alongside the matrix editor in
 * slice 2). System columns (`$CONSUMED`) carry `system: true`
 * which the schema layer treats as name-locked, type-locked, and
 * delete-locked.
 *
 * `sensitive` defaults false. When true, every cell in the
 * column renders masked in the UI (`*****`) with a click-to-
 * reveal that audit-logs the access. Cleartext at rest in v1;
 * the credentials system is the right surface for real secrets.
 *
 * `default` is the cell value applied to new rows when the
 * operator hasn't supplied a value for the column. Stringly-
 * typed at the storage layer; the type-coercion gate sits in
 * the slice-2 CSV importer + the slice-3 row-pick service. */
export interface ITestDataSetColumn {
  /** Stable column identifier — UUID, never changes across a
   * rename or retype. File-cell storage keys
   * (`sharedSetFileKey(orgId, setId, columnId, sha)`) embed this
   * id so a column rename doesn't orphan the stored bytes. The
   * frontend surfaces `name` to operators; the backend
   * dereferences via `id` for any storage key that has to be
   * rename-stable.
   *
   * Optional in the schema for a graceful rollout — rows from
   * before slice 2 may not carry an id; the `findById` /
   * `listForWorkspace` reads stamp one on the fly when missing,
   * and the repository's write helpers always emit one for new
   * columns. The on-disk Map index for `fileValues` keys by
   * columnId, so once a column has an id every subsequent write
   * lands under the stable key. */
  id?: string
  /** Operator-visible name. Unique within the set. `$`-prefixed
   * names are reserved for the system; the column-create API
   * gates against them. */
  name: string
  /** Column value type. v1 ships five: string, number, boolean,
   * date, file. */
  type: TestDataSetColumnType
  /** Optional default applied to new rows when the operator
   * hasn't supplied a value for the column. */
  default?: string
  /** When true, cells in this column render masked in the UI
   * with a click-to-reveal that audit-logs the access. v1 stores
   * cleartext at rest; the credentials system is the right
   * surface for real secrets. */
  sensitive: boolean
  /** When true, this column gets a new, one-of-a-kind value on
   * every run. The runtime read replaces the
   * column's static seed with a value made unique per run in a
   * shape-preserving way (a username stays a username, an email a
   * valid email, a number a number) — so a test that CREATES the
   * thing this column names (a new user / account / order) doesn't
   * collide with itself on the next run. Additive + optional;
   * absent/false = the historical static behavior. The freshening
   * happens at read time in `resolveRuntimeData`; the stored seed
   * is untouched, and nothing framework-internal (no `{{runId}}`
   * token) ever lands in a cell. */
  freshPerRun?: boolean
  /** True on a column a Create Tests run added to a Set the tester picked,
   * because the form had a field the Set lacked. Every row holds the value
   * the run used, which is a guess, so the editor shows "Please confirm" on
   * the header until the tester selects it. Same meaning as a row's
   * `needsReview`. Absent on every other column. */
  needsReview?: boolean
  /** The form field this column was made from, on a Set made from a form
   * schema. Absent on every other column. */
  formField?: ITestDataSetFormField
  /** When true, the column is system-managed: the name is locked
   * (cannot rename), the type is locked (cannot retype), and the
   * column cannot be deleted. v1 has exactly one system column
   * (`$CONSUMED`). The schema layer treats this as the
   * authoritative signal — UI surfaces match the flag rather
   * than name-matching. */
  system: boolean
}

/** How the page names a form's fields, chosen once per form when its
 * schema is imported. Each value builds a field's id on the page from its
 * path in the schema:
 *   - `doubleDash`: the path joined with `--`, a list item as `[0]`
 *     (`contact_person--first_name`);
 *   - `rootUnderscore`: `root_` then the path joined with `_`
 *     (`root_contact_person_first_name`), as react-jsonschema-form does;
 *   - `dot`: the path joined with `.` (`contact_person.first_name`);
 *   - `lastPart`: the last part of the path (`first_name`);
 *   - `none`: no id, so the agents find each field by its label. */
export type FormFieldIdPattern = 'doubleDash' | 'rootUnderscore' | 'dot' | 'lastPart' | 'none'

export const FORM_FIELD_ID_PATTERNS: readonly FormFieldIdPattern[] = [
  'doubleDash', 'rootUnderscore', 'dot', 'lastPart', 'none',
]

/** A column's form field, on a Set made from a form schema. The rules are
 * the schema's, shown on the column's header and refreshed by an update.
 * `path` is the field's path in the schema joined with `--`, which an
 * update matches on, so a column the tester renamed still finds its
 * field. */
export interface ITestDataSetFormField {
  path: string
  /** The field's id on the page, by the form's naming choice. Absent when
   * the choice is `none`. */
  pageId?: string
  /** The field's title in the schema. */
  label?: string
  /** `always`: required whatever the other answers. `someAnswers`:
   * required only after certain answers (an `if`/`then`), or inside an
   * optional section. Absent on an optional field. */
  required?: 'always' | 'someAnswers'
  /** When `required` is `someAnswers`, the answer that makes it required,
   * in words ("when Application Type is Revision"), when the schema says
   * it plainly. */
  requiredWhen?: string
  /** Each answer that makes the field required, as alternatives: in
   * words, and as data when the schema names it plainly (each field, by its
   * path as `path` above, and the value it must have, all together). A
   * Create Tests run plans one test per answer with data. One with words
   * only, such as one under `else`, is named in the run's log instead. */
  requiredWhenAnswers?: Array<{ when?: string; answer?: Array<{ path: string; value: string }> }>
  maxLength?: number
  minLength?: number
  /** A number field's lowest and highest allowed value. */
  minimum?: number
  maximum?: number
  allowedValues?: string[]
  format?: string
  /** The field is gone from the form since an update. Its column stays so
   * tests that read it keep working. */
  notInForm?: boolean
  /** How many of the column's cells OttoTester made up, for the banner
   * while the column is still marked Please confirm. */
  madeUpCount?: number
}

/** The form a Set was made from. `formId` is the form's identity in its
 * file (`$id`, or an id beside the schema); a variant holds at most one
 * Set per identity. `sourceFiles` keeps every uploaded file the schema
 * uses, as text: JSON Schema keys start with `$`, which the database
 * treats specially in stored objects. */
export interface ITestDataSetFormSchema {
  formId?: string
  /** The form's own name, from its file. The Set's name can differ. */
  name?: string
  version?: string
  fieldIdPattern: FormFieldIdPattern
  sourceFiles: Array<{ name: string; text: string }>
  importedAt: Date
  importedByUserId: string
}

/** One row on a TestDataSet matrix.
 *
 * `values` is a sparse map keyed by column name. Cells whose
 * value is the column default are typically omitted to keep the
 * doc small; the read path falls back to the column's `default`
 * before falling back to empty string. Stringly-typed at storage
 * (the type-coercion gate sits in the importer + the row-pick
 * service so type-changes don't break old rows).
 *
 * `fileValues` is a parallel map for cells whose column has
 * `type === 'file'`. Reuses the existing `IFileCell` shape from
 * the Shared Data Set file work — same materializer + GC
 * code path applies. Held separately from `values` so existing
 * readers that walk `values` never see an object where they
 * expect a string.
 *
 * `consumed` is the `$CONSUMED` system column. Atomic single-use
 * claim flag. Defaults false; the slice-3 row-pick service flips
 * it via findOneAndUpdate. Stored as a top-level field on the
 * row sub-document (not inside `values`) so the index on
 * `rows.consumed` is well-formed and the field is queryable
 * without a string-truthy hack. The exposed surface name is
 * still `$CONSUMED` (CSV header, UI column) — this storage
 * choice is invisible above the repository. */
export interface ITestDataSetRow {
  id: string
  values: Record<string, string>
  fileValues?: Record<string, unknown>
  /** The `$CONSUMED` system column. v1 atomic single-use claim
   * marker. Default false (eligible for claim). The slice-3
   * row-pick service atomically flips false → true via
   * findOneAndUpdate; the slice-2 UI surfaces a per-row checkbox
   * + bulk "Reset all $CONSUMED" action. The exposed surface
   * name is `$CONSUMED`; we store under `consumed` to keep the
   * Mongo path safe (no leading `$` in the storage key — Mongo
   * reserves `$` for operators). */
  consumed: boolean
  /** Hidden, stable identity of the input class this row covers
   * (`<fieldKey>::<class.key>`, or `__baseline__` for the primary row).
   * The append-dedup key on re-provision — NOT the editable `label`.
   * Absent on hand-made / older rows. Compared only by equality. */
  variationKey?: string
  /** Plain-language name of the class this row covers, shown to
   * the operator (e.g. "Shipping method: express"). Editable display
   * metadata only; never the append identity. Absent on non-variation rows. */
  label?: string
  /** True when the planner GUESSED this row's value (low
   * confidence) and the operator should confirm it. Drives the "Please
   * confirm" badge. Absent/false once confirmed or on high-confidence rows. */
  needsReview?: boolean
  /** On a Set of rows a form should refuse: the field the row breaks, by
   * its path in the form, the rule, and the answer the row gives first when
   * the field appears only after one. Saved apart from the label, which the
   * tester can edit; a run checks it and an update matches rows by it.
   * Absent on every other row. */
  refusal?: ITestDataSetRowRefusal
}

/** What a row a form should refuse breaks. */
export interface ITestDataSetRowRefusal {
  path: string
  rule: 'required' | 'notAllowed' | 'tooLong' | 'wrongFormat'
  answer?: Array<{ path: string; value: string }>
}

export interface ITestDataSet extends Document<string> {
  _id: string
  workspaceId: string
  /** The variant + app this Set was auto-created for. One Set
   * is provisioned per test, and a test belongs to one variant, so the
   * Set's natural owner is that variant (and its app). Stamped at
   * auto-create; backfilled for pre-existing Sets via the Set's binding
   * → test case → variant. Optional + additive: an orphan / hand-made
   * Set may carry neither. These are FILTER fields, not a tenancy
   * boundary — the workspace remains the scope of record. */
  variantId?: string
  applicationId?: string
  /** The original set this one is a copy of, made by importing Test Data
   * from another variant. Always the original: a copy of a copy names the
   * set the first copy came from, so a test finds its variant's copy
   * however many imports away it is. Unique per variant, so an import run
   * twice, or two at once, copies a set once. Absent on a set that was not
   * imported. */
  copiedFromSetId?: string
  /** The variant this copy was imported from, for "Copied from <variant>"
   * in the table. For a copy of a copy, the variant imported from, not
   * the original's. Set with `copiedFromSetId`. */
  copiedFromVariantId?: string
  /** The form schema this Set was made from. Absent on every other Set. */
  formSchema?: ITestDataSetFormSchema
  /** On a Set of rows a form should refuse: the id of the Set made from the
   * form, whose first row these rows start from. Only that main Set holds
   * the form's identity, so the one-Set-per-form rule and copies' matching
   * by form keep working. Absent on every other Set. */
  refusedRowsOf?: string
  name: string
  /** Operator-facing column list. v1 ships immutable system
   * column `$CONSUMED` baked in at create time + operator-added
   * user columns. Renames + retypes land in slice 2 alongside
   * the matrix editor. */
  columns: ITestDataSetColumn[]
  rows: ITestDataSetRow[]
  createdBy: string
  /** User id of whoever most recently mutated the Set. Optional
   * on legacy docs that predate the post-merge corrections PR;
   * the repository's write helpers populate it on every mutation
   * going forward so the catalog's "Last modified by" column
   * resolves the human name. Schema-additive — no migration. */
  lastModifiedBy?: string | null
  /** Stored files the daily unused-file cleanup has claimed and is
   * deleting. A file is claimed only while no row references it, and a
   * row can reference it only while it is not claimed: both checks are
   * single updates on this document, so they can never both succeed.
   * Usually empty; an entry outlives a run only when the cleanup stopped
   * partway, and the next run finishes it. */
  filesBeingDeleted?: Array<{ columnId: string; sha256: string; since: Date }>
  /** How many stored files the cleanup has deleted from this set. Goes
   * up each time a file's bytes are gone. An upload notes it before it
   * checks whether the bytes are already stored, and saves its reference
   * only if it has not changed: otherwise the bytes it found may have
   * been deleted since, and it is told to upload again. Absent means 0. */
  fileDeleteGeneration?: number
  createdAt: Date
  updatedAt: Date
}

const TestDataSetColumnSchema = new Schema<ITestDataSetColumn>({
  // Stable column id — UUID, defaults to a fresh one at insert time
  // so new columns always carry it. Optional in the schema so rows
  // from earlier writes don't fail validation; reads stamp one
  // lazily when missing.
  id: { type: String, default: () => randomUUID() },
  name: { type: String, required: true },
  type: {
    type: String,
    enum: ['string', 'number', 'boolean', 'date', 'file'],
    required: true,
    default: 'string',
  },
  default: { type: String },
  sensitive: { type: Boolean, required: true, default: false },
  // Additive, optional, defaults false so every
  // pre-existing column keeps its static behavior with no migration.
  freshPerRun: { type: Boolean, default: false },
  // A column a run added that the tester hasn't confirmed. No default:
  // absent on every column a person made.
  needsReview: { type: Boolean },
  // A form schema's field. Additive and absent on every other column, so
  // no data update.
  formField: {
    type: new Schema<ITestDataSetFormField>({
      path: { type: String, required: true },
      pageId: String,
      label: String,
      required: { type: String, enum: ['always', 'someAnswers'] },
      requiredWhen: String,
      requiredWhenAnswers: {
        type: [{
          when: String,
          answer: {
            type: [{ path: { type: String, required: true }, value: { type: String, required: true }, _id: false }],
            default: undefined,
          },
          _id: false,
        }],
        default: undefined,
      },
      maxLength: Number,
      minLength: Number,
      minimum: Number,
      maximum: Number,
      allowedValues: { type: [String], default: undefined },
      format: String,
      notInForm: Boolean,
      madeUpCount: Number,
    }, { _id: false }),
    default: undefined,
  },
  system: { type: Boolean, required: true, default: false },
}, { _id: false })

const TestDataSetFormSchemaSchema = new Schema<ITestDataSetFormSchema>({
  formId: String,
  name: String,
  version: String,
  fieldIdPattern: { type: String, enum: FORM_FIELD_ID_PATTERNS, required: true },
  sourceFiles: {
    type: [{ name: { type: String, required: true }, text: { type: String, required: true }, _id: false }],
    default: [],
  },
  importedAt: { type: Date, required: true },
  importedByUserId: { type: String, required: true },
}, { _id: false })

const TestDataSetRowSchema = new Schema<ITestDataSetRow>({
  id: { type: String, required: true, default: () => randomUUID() },
  values: { type: Map, of: String, default: {} },
  // File cells reuse the existing IFileCell shape from the Shared
  // Data Set work. Defined as a permissive Map<Object> at
  // the schema layer to avoid coupling this new collection to the
  // old TestData model — the file materializer + GC in
  // domain/testData carry the structural validation. Slice 2
  // wires the file-upload route + cell editor.
  fileValues: { type: Map, of: Schema.Types.Mixed, default: undefined },
  consumed: { type: Boolean, required: true, default: false },
  // Input-variation provenance. All optional/additive (no
  // migration): `variationKey` is the hidden append identity, `label` the
  // editable display name, `needsReview` the "Please confirm" flag.
  variationKey: { type: String },
  label: { type: String },
  needsReview: { type: Boolean },
  // A row a form should refuse: what it breaks. Additive and absent on
  // every other row, so no data update.
  refusal: {
    type: new Schema<ITestDataSetRowRefusal>({
      path: { type: String, required: true },
      rule: { type: String, enum: ['required', 'notAllowed', 'tooLong', 'wrongFormat'], required: true },
      answer: {
        type: [{ path: { type: String, required: true }, value: { type: String, required: true }, _id: false }],
        default: undefined,
      },
    }, { _id: false }),
    default: undefined,
  },
}, { _id: false })

const TestDataSetSchema = new Schema<ITestDataSet>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    // Owning variant + app (filter fields; see the interface).
    variantId: { type: String, default: undefined },
    applicationId: { type: String, default: undefined },
    // Where an imported copy came from; see the interface. Additive and
    // absent on every set that was not imported, so no migration.
    copiedFromSetId: { type: String, default: undefined },
    copiedFromVariantId: { type: String, default: undefined },
    // The form schema a Set was made from. Additive and absent on every
    // other Set, so no data update.
    formSchema: { type: TestDataSetFormSchemaSchema, default: undefined },
    // On a Set of rows a form should refuse: its main Set's id. Additive
    // and absent on every other Set, so no data update.
    refusedRowsOf: { type: String, default: undefined },
    name: { type: String, required: true },
    columns: { type: [TestDataSetColumnSchema], required: true, default: [] },
    rows: { type: [TestDataSetRowSchema], required: true, default: [] },
    createdBy: { type: String, required: true },
    // lastModifiedBy: optional/nullable so existing Sets keep
    // validating; the repository populates it on every write
    // going forward. Backfills naturally on the first touch.
    lastModifiedBy: { type: String, default: null },
    // Unused-file cleanup claims; see the interface. Additive and
    // usually absent, so no migration.
    filesBeingDeleted: {
      type: [{ columnId: String, sha256: String, since: Date, _id: false }],
      default: undefined,
    },
    // Unused-file cleanup counter; see the interface. Additive.
    fileDeleteGeneration: { type: Number, default: undefined },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  // Mongoose-managed timestamps. Bumps `updatedAt` on every
  // `.save()` AND `.findOneAndUpdate()` automatically. Avoids
  // the rotted-after-first-write trap from manual handling.
  { timestamps: true },
)

// Index for row-pick eligibility lookup. Sets with > 1k rows
// benefit from the index when the slice-3 row-pick service runs
// `findOneAndUpdate({ _id, 'rows.consumed': false }, ...)`. v1
// expects most sets to be small (< 100 rows) so the index is
// modest; lifting the threshold doesn't require a schema change.
TestDataSetSchema.index({ workspaceId: 1, 'rows.consumed': 1 })

// Catalog-page sort/filter. Workspace-scoped name lookup is the
// catalog's hot read; the trailing updatedAt covers the
// "last-modified" sort surface from slice 2.
TestDataSetSchema.index({ workspaceId: 1, updatedAt: -1 })

// Catalog filtered by owning app / variant. The app/variant keys
// are optional; an unstamped Set indexes with a null key and is simply
// excluded from a `{ applicationId: X }`-filtered query (not failed). Not
// declared `sparse` — workspaceId is always present, so a sparse compound
// index would still include every doc; a plain compound index is correct
// here and serves the filtered read directly.
TestDataSetSchema.index({ workspaceId: 1, applicationId: 1, updatedAt: -1 })
TestDataSetSchema.index({ workspaceId: 1, variantId: 1, updatedAt: -1 })

// One copy of an original set per variant. The database refuses a second,
// so an import that is run again, or two that run at once, copies each set
// once and the loser finds the winner's copy. Only rows that are copies
// are indexed, so sets that were never imported don't collide on a missing
// value. The filter also asks for a string, like the other partial indexes
// here, so a stray null is left out instead of colliding with another.
// `TestDataSet.syncIndexes()` at startup rebuilds an index built with the
// older filter.
TestDataSetSchema.index(
  { variantId: 1, copiedFromSetId: 1 },
  {
    unique: true,
    partialFilterExpression: { copiedFromSetId: { $exists: true, $type: 'string' } },
    name: 'variantId_1_copiedFromSetId_1_partial',
  },
)

// A variant holds at most one Set per form, so importing a form's schema
// again updates its Set instead of making a second, and two imports at
// once make one. Only Sets made from a form with an identity are indexed.
TestDataSetSchema.index(
  { variantId: 1, 'formSchema.formId': 1 },
  {
    unique: true,
    partialFilterExpression: { 'formSchema.formId': { $exists: true, $type: 'string' } },
    name: 'variantId_1_formSchema.formId_1_partial',
  },
)

// A Set has at most one Set of rows a form should refuse, so an update finds
// the one to make again, and two imports at once make one: the loser is told
// to update again. Only those Sets are indexed. It also serves the lookup of
// a Set's rows to refuse. Additive: no stored Set has the field yet.
TestDataSetSchema.index(
  { workspaceId: 1, refusedRowsOf: 1 },
  {
    unique: true,
    partialFilterExpression: { refusedRowsOf: { $exists: true, $type: 'string' } },
    name: 'workspaceId_1_refusedRowsOf_1_partial',
  },
)

// Column name uniqueness within a set is enforced at the
// repository layer (the array can't carry an array-level Mongo
// unique constraint cheaply). The validator below catches
// duplicate `name` entries in the columns array at write time —
// defense-in-depth alongside the repo gate.
TestDataSetSchema.path('columns').validate(function (columns: ITestDataSetColumn[]) {
  if (!Array.isArray(columns)) return false
  const names = new Set<string>()
  for (const col of columns) {
    if (!col.name) return false
    if (names.has(col.name)) return false
    names.add(col.name)
  }
  return true
}, 'TestDataSet columns must have unique non-empty names')

// System-column invariant: every TestDataSet MUST carry exactly
// one column named `$CONSUMED` with `system: true`, `type:
// 'boolean'`, `sensitive: false`. The repository's create helper
// always seeds it; this validator catches writes that try to
// drop or mutate it. The exposed surface name is `$CONSUMED`;
// the row's storage key is `consumed` (Mongo reserves `$`).
TestDataSetSchema.path('columns').validate(function (columns: ITestDataSetColumn[]) {
  if (!Array.isArray(columns)) return false
  const sys = columns.find((c) => c.name === SYSTEM_CONSUMED_COLUMN)
  if (!sys) return false
  return sys.system === true && sys.type === 'boolean' && sys.sensitive === false
}, `TestDataSet must include the system column ${SYSTEM_CONSUMED_COLUMN} (boolean, system: true, sensitive: false)`)

export const TestDataSet = mongoose.model<ITestDataSet>(
  'TestDataSet',
  TestDataSetSchema,
  'testdatasets',
)
