/**
 * TestDataSet domain repository — owns the TestDataSet Mongoose
 * model.
 *
 * Single point of access for the new unified test-data matrix.
 * Routes, services, agents, and the row-pick service
 * all go through this module's public API; nothing else imports
 * the model directly.
 *
 * Contract:
 *   - `createTestDataSet` seeds a new empty matrix with the
 *     `$CONSUMED` system column baked in.
 *   - `findById` / `listForWorkspace` cover the catalog read
 *     path.
 *   - `addColumn` / `addRow` cover the matrix editor's primitive
 *     writes; column-rename + retype land alongside the editor.
 *   - `pickRow` is the row-pick service's atomic helper,
 *     surfaced here so the dataBindings repository can call into
 *     it without crossing modules.
 *   - `cascadeDelete` orphans all referencing bindings (handed
 *     off to the dataBindings repository).
 *
 * The repository's write helpers all enforce the system-column
 * invariants from the schema (`$CONSUMED` is name-locked,
 * type-locked, sensitive-locked, delete-locked). Defense-in-depth
 * — the schema validators catch malformed writes anyway, but
 * repositories enforce the invariant at the application layer
 * too so a bad caller gets a clean error rather than a
 * ValidationError surfaced as a 500.
 */

import {
  TestDataSet,
  SYSTEM_CONSUMED_COLUMN,
  FORM_FIELD_ID_PATTERNS,
  isSystemColumnName,
  type FormFieldIdPattern,
  type ITestDataSet,
  type ITestDataSetColumn,
  type ITestDataSetFormField,
  type ITestDataSetFormSchema,
  type ITestDataSetRow,
  type TestDataSetColumnType,
} from '@server/db/models/TestDataSet.js'
import { type IFileRef } from './fileCell.js'
import { randomUUID } from 'crypto'
import { findUsersByIds } from '@server/infrastructure/auth/userRepository.js'
import { isDuplicateKeyError } from '@server/domain/outbox/index.js'
import { keepTestDataCurrent } from '@server/infrastructure/git/appRepo.js'

export type {
  FormFieldIdPattern,
  ITestDataSet,
  ITestDataSetColumn,
  ITestDataSetFormField,
  ITestDataSetFormSchema,
  ITestDataSetRow,
  TestDataSetColumnType,
}
export { SYSTEM_CONSUMED_COLUMN, FORM_FIELD_ID_PATTERNS, isSystemColumnName }

/** The set of v1 column types — used to validate caller input at
 * the route layer before reaching `addColumn` / `retypeColumn`,
 * since Mongoose's `updateOne` skips schema validators by default. */
export const TEST_DATA_SET_COLUMN_TYPES: readonly TestDataSetColumnType[] = [
  'string',
  'number',
  'boolean',
  'date',
  'file',
]

export function isTestDataSetColumnType(value: string): value is TestDataSetColumnType {
  return (TEST_DATA_SET_COLUMN_TYPES as readonly string[]).includes(value)
}

/** The system column seeded on every TestDataSet at create time.
 * Boolean, system-managed, never sensitive. The slice-3 row-pick
 * service is the only caller that flips the per-row `consumed`
 * boolean. The `id` is generated at insert time by the schema; we
 * omit it here so each Set's `$CONSUMED` carries its own UUID. */
export const SYSTEM_CONSUMED_COLUMN_DEF: ITestDataSetColumn = {
  name: SYSTEM_CONSUMED_COLUMN,
  type: 'boolean',
  sensitive: false,
  system: true,
}

export interface CreateTestDataSetInput {
  workspaceId: string
  name: string
  createdBy: string
  /** Owning variant + app. Stamped so the catalog can filter
   * by app/variant. Optional — a hand-created Set may omit them. */
  variantId?: string
  applicationId?: string
  /** Optional initial user columns. The `$CONSUMED` system column
   * is added automatically and MUST NOT appear in this list — the
   * helper rejects any `$`-prefixed name. */
  columns?: Array<Omit<ITestDataSetColumn, 'system'>>
  /** Optional first rows, written with the Set in one write, so a Set
   * made from a form can't be left without its rows. Cells are keyed by
   * column name; every row starts unused. */
  rows?: Array<Pick<ITestDataSetRow, 'values' | 'variationKey' | 'label' | 'refusal'> & { id?: string }>
  /** On a Set of rows a form should refuse: its main Set's id. */
  refusedRowsOf?: string
  /** The form schema the Set is made from. */
  formSchema?: ITestDataSetFormSchema
}

/** Create a new TestDataSet with the system `$CONSUMED` column
 * baked in. Operator-supplied columns are accepted but rejected
 * if any name starts with `$` (reserved). The one builder for a new
 * Set: a person's, a form schema's, and the one a run makes. */
export async function createTestDataSet(
  input: CreateTestDataSetInput,
): Promise<ITestDataSet> {
  const userColumns: ITestDataSetColumn[] = (input.columns ?? []).map((c) => {
    if (isSystemColumnName(c.name)) {
      throw new Error(
        `Column name "${c.name}" is reserved — $-prefixed names are system-managed`,
      )
    }
    // Stamp the stable column id at create time so file-cell
    // storage keys are rename-safe from the very first write.
    return { id: randomUUID(), ...c, system: false }
  })

  // Enforce uniqueness within the user columns AND against the
  // baked-in system column. Defense-in-depth with the schema
  // validator: callers get a clean Error rather than a Mongoose
  // ValidationError.
  const names = new Set<string>([SYSTEM_CONSUMED_COLUMN])
  for (const col of userColumns) {
    if (names.has(col.name)) {
      throw new Error(`Duplicate column name "${col.name}" in initial columns`)
    }
    names.add(col.name)
  }

  const rows: ITestDataSetRow[] = (input.rows ?? []).map((r) => {
    for (const key of Object.keys(r.values ?? {})) {
      if (!names.has(key) || isSystemColumnName(key)) {
        throw new Error(`Row value for "${key}" names no user column of this set`)
      }
    }
    return {
      id: r.id ?? randomUUID(),
      values: { ...(r.values ?? {}) },
      consumed: false,
      ...(r.variationKey ? { variationKey: r.variationKey } : {}),
      ...(r.label ? { label: r.label } : {}),
      ...(r.refusal ? { refusal: r.refusal } : {}),
    }
  })

  const doc = await TestDataSet.create({
    ...newSetFields(input),
    columns: [SYSTEM_CONSUMED_COLUMN_DEF, ...userColumns],
    rows,
    ...(input.formSchema ? { formSchema: input.formSchema } : {}),
    ...(input.refusedRowsOf ? { refusedRowsOf: input.refusedRowsOf } : {}),
  })
  return doc.toObject({ flattenMaps: true }) as unknown as ITestDataSet
}

/**
 * The fields every new Set starts with, whatever made it: a fresh id, its
 * workspace, its owning variant and app, its name, who made it and who
 * last changed it. The one place a new Set's shape is assembled, so
 * `createTestDataSet` and an import's copy (`copySetToVariant`) can't
 * drift apart on a field. Each adds its own columns and rows.
 *
 * `lastModifiedBy` starts as the person acting, so a Set that has only
 * been created still shows a resolved name in the catalog rather than the
 * timestamp-only legacy fallback. It defaults to the maker.
 */
function newSetFields(input: {
  workspaceId: string
  name: string
  createdBy: string
  lastModifiedBy?: string
  variantId?: string
  applicationId?: string
}): Pick<ITestDataSet, '_id' | 'workspaceId' | 'name' | 'createdBy' | 'variantId' | 'applicationId'> & {
  lastModifiedBy: string
} {
  return {
    _id: randomUUID(),
    workspaceId: input.workspaceId,
    variantId: input.variantId,
    applicationId: input.applicationId,
    name: input.name,
    createdBy: input.createdBy,
    lastModifiedBy: input.lastModifiedBy ?? input.createdBy,
  }
}

/** After a write that changes what an export holds, keep the repositories
 * of the apps whose tests read this Set current. Fire-and-forget: the
 * write is saved whether or not the sync works. Row use (claiming, picking,
 * resetting) doesn't call it, since which rows were used up is never
 * written. Creating a Set, or a new copy of one, doesn't either: no test
 * reads it until a link points at it, and that link write calls it. An
 * import that adds columns to a copy that already exists does call it,
 * since tests may already read that copy. */
function setChanged(workspaceId: string, setId: string, reason: string): void {
  void keepTestDataCurrent(workspaceId, { setIds: [setId] }, reason)
}

/** Every secret value in a Set: each secret column's default and its cell
 * in every row, without repeats. A run hides these from the agents, its
 * log and its traces, and a test's file in the repository leaves out a
 * planned value equal to one of them. Every row, not only the first, because
 * the app can show a record an earlier run saved with another row's value.
 * Pure, so any layer reading a Set can use it. */
export function secretValuesOf(set: Pick<ITestDataSet, 'columns' | 'rows'>): string[] {
  const out = new Set<string>()
  for (const column of set.columns) {
    if (!column.sensitive || column.system || column.type === 'file') continue
    if (typeof column.default === 'string' && column.default !== '') out.add(column.default)
    for (const row of set.rows ?? []) {
      const value = row.values?.[column.name]
      if (typeof value === 'string' && value !== '') out.add(value)
    }
  }
  return [...out]
}

/** Fetch a single TestDataSet by id, workspace-scoped. Returns
 * `null` if not found OR if the doc is on a different workspace
 * — the workspace filter is enforced at the read seam, matching
 * the project's defense-in-depth convention. */
export async function findById(
  workspaceId: string,
  setId: string,
): Promise<ITestDataSet | null> {
  return TestDataSet.findOne({ _id: setId, workspaceId }).lean<ITestDataSet>()
}

/** List every TestDataSet in a workspace. The catalog page
 * reads this — projection skips `rows` so the catalog read stays
 * cheap on workspaces with large matrices. The catalog renders
 * row counts via `rows.length` resolved via a tight projection;
 * full row content is fetched only on the single-Set page.
 *
 * The summary also carries two extra fields the catalog table
 * renders:
 *   - `usedByCount` — number of DataBindings referencing the Set
 *     (joined via $lookup on the `databindings` collection).
 *   - `lastModifiedBy` — `{ id, name }` of the user who most
 *     recently mutated the Set (resolved post-aggregate via the
 *     auth userRepository — the users collection is owned by
 *     Better Auth's adapter, not a Mongoose model we can $lookup
 *     against cleanly).
 *
 * The shape stays additive: legacy docs with no `lastModifiedBy`
 * surface as `null` and the frontend falls back to the timestamp
 * only. */
export interface TestDataSetSummary {
  _id: string
  name: string
  /** Who made the Set: `'system'` for one OttoTester made for a test, a
   * user id for one a person made. The Create Tests template groups its
   * picker by it. */
  createdBy: string
  columns: ITestDataSetColumn[]
  rowCount: number
  usedByCount: number
  lastModifiedBy: { id: string; name: string } | null
  /** The variant this set was imported from, for "Copied from <variant>"
   * under its name. Absent on a set that was not imported. */
  copiedFromVariantId?: string
  /** The form a Set was made from, for "From form schema, version X"
   * under its name. Never the uploaded files' text. */
  formSchema?: FormSchemaSummary
  /** On a Set of rows a form should refuse: its main Set's id, for "Rows
   * the form should refuse" under its name. */
  refusedRowsOf?: string
  createdAt: Date
  updatedAt: Date
}

/** The form a Set was made from, as a screen shows it: the uploaded files
 * by name only, since their text can run to megabytes. */
export interface FormSchemaSummary {
  formId?: string
  name?: string
  version?: string
  fieldIdPattern: FormFieldIdPattern
  sourceFileNames: string[]
  importedAt: Date
}

/** The summary of a Set's form, or undefined for a Set not made from
 * one. */
export function formSchemaSummaryOf(formSchema: ITestDataSetFormSchema | undefined): FormSchemaSummary | undefined {
  if (!formSchema) return undefined
  return {
    ...(formSchema.formId ? { formId: formSchema.formId } : {}),
    ...(formSchema.name ? { name: formSchema.name } : {}),
    ...(formSchema.version ? { version: formSchema.version } : {}),
    fieldIdPattern: formSchema.fieldIdPattern,
    sourceFileNames: (formSchema.sourceFiles ?? []).map((f) => f.name),
    importedAt: formSchema.importedAt,
  }
}

export async function listForWorkspace(
  workspaceId: string,
  /** Optional catalog scoping. When supplied, the list is
   * narrowed to Sets stamped with the owning app and/or variant. A Set
   * with no stamp (orphan / hand-made) is excluded from a filtered
   * query — by design; the operator filters to "this app's data". */
  filter?: { applicationId?: string; variantId?: string },
): Promise<TestDataSetSummary[]> {
  const match: Record<string, unknown> = { workspaceId }
  if (filter?.applicationId) match.applicationId = filter.applicationId
  if (filter?.variantId) match.variantId = filter.variantId
  // Use an aggregation with `$size` to compute the row count
  // server-side instead of projecting the full `rows` array. The
  // catalog list can be huge per workspace; pulling every row's
  // values into Node memory just to call `.length` defeats the
  // whole point of the rowCount projection.
  //
  // The `usedByCount` lookup joins the `databindings` collection
  // by `setId` (the binding's reference back to the Set). Bindings
  // whose `setId` is null (orphaned after Set delete) won't match —
  // they correctly count zero against any surviving Set.
  const docs = await TestDataSet.aggregate<{
    _id: string
    name: string
    createdBy: string
    columns: ITestDataSetColumn[]
    rowCount: number
    usedByCount: number
    lastModifiedBy: string | null
    copiedFromVariantId?: string
    formSchema?: ITestDataSetFormSchema
    refusedRowsOf?: string
    createdAt: Date
    updatedAt: Date
  }>([
    { $match: match },
    {
      $lookup: {
        from: 'databindings',
        let: { setId: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$setId', '$$setId'] } } },
          { $count: 'count' },
        ],
        as: 'bindingCount',
      },
    },
    {
      $project: {
        _id: 1,
        name: 1,
        createdBy: 1,
        columns: 1,
        rowCount: { $size: { $ifNull: ['$rows', []] } },
        usedByCount: {
          $ifNull: [{ $arrayElemAt: ['$bindingCount.count', 0] }, 0],
        },
        lastModifiedBy: { $ifNull: ['$lastModifiedBy', null] },
        copiedFromVariantId: 1,
        refusedRowsOf: 1,
        // The uploaded files' names only, never their text.
        'formSchema.formId': 1,
        'formSchema.name': 1,
        'formSchema.version': 1,
        'formSchema.fieldIdPattern': 1,
        'formSchema.importedAt': 1,
        'formSchema.sourceFiles.name': 1,
        createdAt: 1,
        updatedAt: 1,
      },
    },
    { $sort: { updatedAt: -1 } },
  ])

  // Resolve user names for the lastModifiedBy ids. Better Auth's
  // `users` collection isn't a Mongoose model, so we can't $lookup
  // it inline; one batched read after the aggregate is the same
  // round-trip count as an inline lookup with cleaner failure
  // semantics (a missing user surfaces as a null-name fall-through
  // rather than a half-populated join).
  const userIds = Array.from(
    new Set(
      docs.map((d) => d.lastModifiedBy).filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  )
  const userMap = userIds.length > 0 ? await findUsersByIds(userIds) : new Map()

  return docs.map((d) => {
    const user = d.lastModifiedBy ? userMap.get(d.lastModifiedBy) : undefined
    // Display-name resolution order: name → email-local-part →
    // raw user id. The last fallback (id) is important — a
    // deleted-account or legacy-orphan id stays surfaced so
    // audits and bug-reports can trace it. Showing the literal
    // "Unknown" would hide the underlying id and make debugging
    // harder.
    const lastModifiedBy = d.lastModifiedBy
      ? {
          id: d.lastModifiedBy,
          name: user?.name ?? user?.email?.split('@')[0] ?? d.lastModifiedBy,
        }
      : null
    return {
      _id: d._id,
      name: d.name,
      createdBy: d.createdBy,
      columns: d.columns,
      rowCount: d.rowCount,
      usedByCount: d.usedByCount,
      lastModifiedBy,
      ...(d.copiedFromVariantId ? { copiedFromVariantId: d.copiedFromVariantId } : {}),
      ...(d.formSchema?.fieldIdPattern ? { formSchema: formSchemaSummaryOf(d.formSchema) } : {}),
      ...(d.refusedRowsOf ? { refusedRowsOf: d.refusedRowsOf } : {}),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }
  })
}

/** The ids among `ids` that name a Set in this workspace stamped with
 * this variant. A Set with no variant is never one of a variant's Sets,
 * matching the catalog's variant-scoped list. Order follows `ids`. */
export async function findIdsInVariant(
  workspaceId: string,
  variantId: string,
  ids: string[],
): Promise<string[]> {
  if (ids.length === 0) return []
  const docs = await TestDataSet.find(
    { _id: { $in: ids }, workspaceId, variantId },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  const here = new Set(docs.map((d) => d._id))
  return ids.filter((id) => here.has(id))
}

/** What a Create Tests run needs from a Set the tester picked: its name,
 * who made it, its own columns (the system `$CONSUMED` column left out),
 * how many rows it has, and its first row. Never the other rows: a Set can
 * be large and only the first row is explored. */
export interface PickedTestDataSet {
  _id: string
  name: string
  createdBy: string
  columns: ITestDataSetColumn[]
  rowCount: number
  firstRow: ITestDataSetRow | null
  /** On a Set of rows a form should refuse: its main Set's id. */
  refusedRowsOf?: string
  /** On a Set of rows a form should refuse: each row's label and what it
   * breaks, in row order. A row the tester added has no refusal. */
  refusals?: Array<Pick<ITestDataSetRow, 'label' | 'refusal'>>
}

/** The picked Sets among `ids` that are this variant's, in the order of
 * `ids`. A Set that was deleted, or isn't this variant's, is simply not
 * returned; the caller compares lengths to say so in the run log. A Set of
 * rows a form should refuse also brings every row's label and refusal,
 * since the planner plans from every row of it, not only the first. */
export async function findPickedSetsForRun(
  workspaceId: string,
  variantId: string,
  ids: string[],
): Promise<PickedTestDataSet[]> {
  if (ids.length === 0) return []
  const docs = await TestDataSet.aggregate<{
    _id: string
    name: string
    createdBy: string
    columns: ITestDataSetColumn[]
    rowCount: number
    firstRow: ITestDataSetRow | null
    refusedRowsOf?: string
    refusals?: Array<Pick<ITestDataSetRow, 'label' | 'refusal'>>
  }>([
    { $match: { _id: { $in: ids }, workspaceId, variantId } },
    {
      $project: {
        _id: 1,
        name: 1,
        createdBy: 1,
        columns: 1,
        rowCount: { $size: { $ifNull: ['$rows', []] } },
        firstRow: { $ifNull: [{ $arrayElemAt: ['$rows', 0] }, null] },
        refusedRowsOf: 1,
        refusals: {
          $cond: [
            { $ifNull: ['$refusedRowsOf', false] },
            { $map: { input: { $ifNull: ['$rows', []] }, as: 'r', in: { label: '$$r.label', refusal: '$$r.refusal' } } },
            '$$REMOVE',
          ],
        },
      },
    },
  ])
  const byId = new Map(docs.map((d) => [d._id, d]))
  return ids
    .map((id) => byId.get(id))
    .filter((d): d is NonNullable<typeof d> => Boolean(d))
    .map((d) => ({ ...d, columns: d.columns.filter((c) => !c.system) }))
}

/** Build the `$set` payload for a write helper, stamping the
 * actor on `lastModifiedBy` when the caller passed one. Pulled
 * out so every mutation helper writes the same field set —
 * defensive against drift, and the one place to extend when
 * future audit columns (e.g. `lastModifiedAt` distinct from the
 * Mongoose-managed `updatedAt`) land.
 *
 * The repository accepts the actor as an optional argument so
 * pre-existing call sites (tests, the slice-1 backfill) don't
 * need refactoring; routes that touch a Set on operator behalf
 * pass `req.user!.id`. */
function stampedSet(
  actorUserId: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    updatedAt: new Date(),
    ...extra,
  }
  if (actorUserId) base.lastModifiedBy = actorUserId
  return base
}

export interface AddColumnInput {
  name: string
  type: TestDataSetColumnType
  default?: string
  sensitive?: boolean
  /** Mark the column "new value each run". */
  freshPerRun?: boolean
  /** Mark the column "Please confirm": a run added it, with a guessed
   * value as its default, to a Set the tester picked. */
  needsReview?: boolean
}

/** Why a new user column can't take `name` on a set with `columns`:
 * a `$`-prefixed name is the system's, and a name already used is a
 * duplicate. Null when the name is free. The one check every path that
 * adds a column runs: `addColumn`, and an import adding the columns the
 * original gained since. */
function columnNameProblem(
  columns: readonly ITestDataSetColumn[],
  name: string,
): 'invalid-name' | 'duplicate' | null {
  if (isSystemColumnName(name)) return 'invalid-name'
  if (columns.some((c) => c.name === name)) return 'duplicate'
  return null
}

/** Add a user column to an existing set. Rejects `$`-prefixed
 * names (system reserved) and duplicates. Workspace-scoped. */
export async function addColumn(
  workspaceId: string,
  setId: string,
  input: AddColumnInput,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'invalid-name' | 'duplicate' }> {
  if (isSystemColumnName(input.name)) {
    return { ok: false, reason: 'invalid-name' }
  }
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const problem = columnNameProblem(doc.columns, input.name)
  if (problem) return { ok: false, reason: problem }
  const newColumn: ITestDataSetColumn = {
    // Stable column id — UUID stamped at the repository layer
    // because `updateOne` skips schema defaults. File-cell storage
    // keys ($SET_ID/$COLUMN_ID/$SHA) embed this id so a future
    // column rename doesn't orphan the bytes.
    id: randomUUID(),
    name: input.name,
    type: input.type,
    default: input.default,
    sensitive: input.sensitive ?? false,
    freshPerRun: input.freshPerRun ?? false,
    ...(input.needsReview ? { needsReview: true } : {}),
    system: false,
  }
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $push: { columns: newColumn },
      $set: stampedSet(actorUserId),
    },
  )
  setChanged(workspaceId, setId, 'column added')
  return { ok: true }
}

export interface AddRowInput {
  /** Optional row id — caller supplies for predictable test
   * fixtures. Defaults to a fresh uuid. */
  id?: string
  /** Cell values keyed by column name. Cells omitted fall
   * through to the column's default at read time. `$`-prefixed
   * keys are rejected — the system manages those via dedicated
   * helpers (`resetConsumed`, `pickRow`). */
  values?: Record<string, string>
}

/** Append a row to an existing set. The `$CONSUMED` system
 * column always seeds false. */
export async function addRow(
  workspaceId: string,
  setId: string,
  input: AddRowInput = {},
  actorUserId?: string,
): Promise<{ ok: true; rowId: string } | { ok: false; reason: 'not-found' | 'reserved-key' }> {
  const values = input.values ?? {}
  for (const k of Object.keys(values)) {
    if (isSystemColumnName(k)) {
      return { ok: false, reason: 'reserved-key' }
    }
  }
  const rowId = input.id ?? randomUUID()
  const row: ITestDataSetRow = { id: rowId, values, consumed: false }
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $push: { rows: row },
      $set: stampedSet(actorUserId),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'row added')
  return { ok: true, rowId }
}

/** Reset every row's `$CONSUMED` flag back to false. The
 * "Reset all $CONSUMED" bulk action calls this. Workspace-scoped.
 *
 * The `reset` count is the number of ROWS whose `consumed` flag
 * actually flipped from true to false (not the count of modified
 * documents, which is always 1 when the set exists because
 * `updatedAt` always changes). Computed from the pre-read
 * `rows.consumed` projection so a UI can show a meaningful
 * "reset N rows" toast. */
export async function resetConsumed(
  workspaceId: string,
  setId: string,
  actorUserId?: string,
): Promise<{ ok: true; reset: number } | { ok: false; reason: 'not-found' }> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { 'rows.consumed': 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const reset = doc.rows.filter((r) => r.consumed === true).length
  if (reset === 0) {
    // No-op short-circuit: nothing to flip. Still touch
    // `updatedAt` so the UI's last-modified timestamp tracks the
    // operator's intent, but skip the array-wide $set.
    await TestDataSet.updateOne(
      { _id: setId, workspaceId },
      { $set: stampedSet(actorUserId) },
    )
    return { ok: true, reset: 0 }
  }
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $set: stampedSet(actorUserId, { 'rows.$[].consumed': false }),
    },
  )
  return { ok: true, reset }
}

/** Targeted atomic claim — flip ONE specific row's `consumed` flag
 * from false to true, or return null on race (the row was already
 * claimed by another picker, or doesn't exist).
 *
 * The slice-3 binding planner uses this for the
 * `order=random` + single-use path and the `startRow > 1` +
 * single-use path: the planner picks the target row id from the
 * eligible pool, then calls this helper to atomically claim it.
 * If the claim races, the planner falls back to `pickRow` for
 * the next eligible row in document order — same liveness
 * guarantee as the unattributed slice-1 pickRow, just with the
 * planner's selection order honored when no contention exists.
 *
 * Distinguished from `pickRow`: `pickRow` is "any eligible row,"
 * `claimRow` is "this specific row." Both flip the same flag
 * atomically; the only difference is the filter scope.
 *
 * Workspace-scoped. */
export async function claimRow(
  workspaceId: string,
  setId: string,
  rowId: string,
): Promise<ITestDataSetRow | null> {
  const flipped = await TestDataSet.findOneAndUpdate(
    {
      _id: setId,
      workspaceId,
      rows: { $elemMatch: { id: rowId, consumed: false } },
    },
    {
      $set: {
        'rows.$[el].consumed': true,
        updatedAt: new Date(),
      },
    },
    {
      arrayFilters: [{ 'el.id': rowId, 'el.consumed': false }],
      new: true,
      projection: { rows: { $elemMatch: { id: rowId } } },
    },
  ).lean<{ rows?: ITestDataSetRow[] }>()
  if (!flipped) return null
  return flipped.rows?.[0] ?? null
}

/** Atomically pick a row whose `$CONSUMED === false` and flip it
 * to true (slice-3 row-pick service, surfaced here so the
 * dataBindings repository can call into it cleanly).
 *
 * Concurrency: two-step read-then-atomic-write loop. Mongo
 * serializes the per-row `findOneAndUpdate` (the filter requires
 * `rows.id: X` AND `rows[X].consumed: false`); two concurrent
 * callers competing for the same row cause one winner and one
 * loser, and the loser retries against the next eligible row.
 * Total round-trips are bounded by the pool size on contention;
 * in the common (uncontended) case it's one read + one write.
 *
 * The naive single-call `findOneAndUpdate` with arrayFilters
 * doesn't work for our identification need: the post-update
 * document carries every previously-flipped row as also `true`,
 * so the caller can't tell which row THIS call flipped without
 * a separate tracking signal. The two-step approach reads the
 * eligible row's id first, then writes by id — the post-update
 * doc identifies the picked row unambiguously.
 *
 * Returns the picked row (with `consumed: true`) or `null` when
 * no eligible row exists. Workspace-scoped.
 *
 * Termination: the loop exits as soon as the candidate read
 * returns no eligible row (`findOne` with `'rows.consumed': false`
 * misses). There is no hard attempt cap — under heavy contention
 * on sets with many rows the retry budget naturally tracks the
 * pool size, and the only way the loop runs forever is if rows
 * keep getting re-eligible underneath us (which only happens if
 * an operator races a `resetConsumed` against ongoing picks —
 * acceptable degenerate case). */
export async function pickRow(
  workspaceId: string,
  setId: string,
): Promise<ITestDataSetRow | null> {
  // Unbounded retry loop driven by the candidate read returning
  // null. Each iteration:
  //   1. Read the first eligible row (positional projection so
  //      we transfer ONE row, not the whole array).
  //   2. Try to flip THAT row by id, gated on `consumed: false`.
  //   3. On race (another picker won), loop and try again.
  // An earlier MAX_ATTEMPTS=50 cap could return null spuriously
  // on sets with > 50 rows under contention.
  for (;;) {
    const candidate = await TestDataSet.findOne(
      { _id: setId, workspaceId, 'rows.consumed': false },
      { 'rows.$': 1 },
    ).lean<{ rows?: ITestDataSetRow[] }>()
    if (!candidate || !candidate.rows || candidate.rows.length === 0) return null
    const eligible = candidate.rows[0]

    // Atomic flip on the specific eligible row id. If another
    // picker won the race, the matchedCount stays 0 and we loop.
    const flipped = await TestDataSet.findOneAndUpdate(
      {
        _id: setId,
        workspaceId,
        rows: { $elemMatch: { id: eligible.id, consumed: false } },
      },
      {
        $set: {
          'rows.$[el].consumed': true,
          updatedAt: new Date(),
        },
      },
      {
        arrayFilters: [{ 'el.id': eligible.id, 'el.consumed': false }],
        new: true,
        projection: { rows: { $elemMatch: { id: eligible.id } } },
      },
    ).lean<{ rows?: ITestDataSetRow[] }>()
    if (!flipped) continue // race — retry
    const row = flipped.rows?.[0]
    if (!row) continue
    return row
  }
}

/** Ids of every data set in a workspace. Used when a deleted
 * workspace's uploaded files are removed, before its records go. */
export async function listSetIdsForWorkspace(workspaceId: string): Promise<string[]> {
  const docs = await TestDataSet.find({ workspaceId }, { _id: 1 }).lean<Array<{ _id: string }>>()
  return docs.map((d) => String(d._id))
}

/** Delete a TestDataSet by id, workspace-scoped. Returns the
 * set's id (caller passes it to the dataBindings repository
 * for the orphan-cascade). The cascade is split across modules
 * — each owns its own collection's lifecycle. */
export async function deleteTestDataSet(
  workspaceId: string,
  setId: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const result = await TestDataSet.deleteOne({ _id: setId, workspaceId })
  if (result.deletedCount === 0) return { ok: false, reason: 'not-found' }
  return { ok: true }
}

// ── Editor primitives ──────────────────────────────────────────────
//
// The catalog + matrix editor calls these for in-place
// mutations driven from the UI. Each helper enforces the system-
// column invariant at the repository layer — defense-in-depth
// alongside the schema validator.

/** Rename a Set. Workspace-scoped. */
export async function renameSet(
  workspaceId: string,
  setId: string,
  newName: string,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'invalid-name' }> {
  const trimmed = newName.trim()
  if (!trimmed) return { ok: false, reason: 'invalid-name' }
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    { $set: stampedSet(actorUserId, { name: trimmed }) },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'set renamed')
  return { ok: true }
}

/** Rename a user column. Rejects renaming the system `$CONSUMED`
 * column, renaming TO a `$`-prefixed name, and renaming onto an
 * existing column name. The caller (route) is responsible for
 * propagating the rename to bindings via
 * `dataBindings.cascadeColumnRename`. */
export async function renameColumn(
  workspaceId: string,
  setId: string,
  oldName: string,
  newName: string,
  actorUserId?: string,
): Promise<
  | { ok: true }
  | { ok: false; reason: 'not-found' | 'system-locked' | 'invalid-name' | 'duplicate' }
> {
  if (isSystemColumnName(newName)) return { ok: false, reason: 'invalid-name' }
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1, rows: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const target = doc.columns.find((c) => c.name === oldName)
  if (!target) return { ok: false, reason: 'not-found' }
  if (target.system) return { ok: false, reason: 'system-locked' }
  if (oldName === newName) return { ok: true }
  if (doc.columns.some((c) => c.name === newName)) {
    return { ok: false, reason: 'duplicate' }
  }
  // Rewrite the column AND every row's value map under the new
  // key for text/number/boolean/date cells. File cells are
  // intentionally NOT rewritten — they're keyed by the column's
  // stable `id` (UUID), not its name, so the S3 storage key
  // remains addressable across the rename. The `values` map IS
  // keyed by name today (slice 2 lift to id is a follow-up; the
  // partial migration would have to move every existing cell
  // value in one shot and we'd rather isolate the file-cell
  // safety fix here).
  const newColumns = doc.columns.map((c) =>
    c.name === oldName ? { ...c, name: newName } : c,
  )
  const newRows = doc.rows.map((r) => {
    const values: Record<string, string> = {}
    for (const [k, v] of Object.entries(r.values ?? {})) {
      values[k === oldName ? newName : k] = v
    }
    return { ...r, values, fileValues: r.fileValues, consumed: r.consumed }
  })
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $set: stampedSet(actorUserId, { columns: newColumns, rows: newRows }),
    },
  )
  setChanged(workspaceId, setId, 'column renamed')
  return { ok: true }
}

/** Change a user column's type. Rejects retyping the `$CONSUMED`
 * system column. Existing cell values are kept stringly-typed on
 * disk — the caller (route) decides whether to drop invalid cells
 * after surfacing a confirm modal in the UI; this helper applies
 * the type metadata only. */
export async function retypeColumn(
  workspaceId: string,
  setId: string,
  columnName: string,
  newType: TestDataSetColumnType,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const target = doc.columns.find((c) => c.name === columnName)
  if (!target) return { ok: false, reason: 'not-found' }
  if (target.system) return { ok: false, reason: 'system-locked' }
  const newColumns = doc.columns.map((c) =>
    c.name === columnName ? { ...c, type: newType } : c,
  )
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    { $set: stampedSet(actorUserId, { columns: newColumns }) },
  )
  setChanged(workspaceId, setId, 'column type changed')
  return { ok: true }
}

/** Change some settings of one user column, found by name. Refuses the
 * system column. Rewrites the `columns` array with the patched column,
 * so every other setting on it is kept. The one body behind the
 * per-setting helpers below. */
async function patchUserColumn(
  workspaceId: string,
  setId: string,
  columnName: string,
  patch: Partial<Pick<ITestDataSetColumn, 'default' | 'freshPerRun' | 'needsReview'>>,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const target = doc.columns.find((c) => c.name === columnName)
  if (!target) return { ok: false, reason: 'not-found' }
  if (target.system) return { ok: false, reason: 'system-locked' }
  const newColumns = doc.columns.map((c) =>
    c.name === columnName ? { ...c, ...patch } : c,
  )
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    { $set: stampedSet(actorUserId, { columns: newColumns }) },
  )
  setChanged(workspaceId, setId, 'column changed')
  return { ok: true }
}

/** Update a user column's default value. Rejects updating the
 * `$CONSUMED` system column. `undefined` clears the default. */
export async function setColumnDefault(
  workspaceId: string,
  setId: string,
  columnName: string,
  defaultValue: string | undefined,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  return patchUserColumn(workspaceId, setId, columnName, { default: defaultValue }, actorUserId)
}

/** Clear a column's "Please confirm" mark: the tester has looked at the
 * column a run added. There is no way to set it again by hand; only a run
 * adds a marked column. */
export async function clearColumnNeedsReview(
  workspaceId: string,
  setId: string,
  columnName: string,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  return patchUserColumn(workspaceId, setId, columnName, { needsReview: false }, actorUserId)
}

/** Toggle a user column's "new value each run" flag.
 * Mirrors `setColumnDefault`: looks the column up by name, refuses
 * system columns, and rewrites the `columns` array. The flag lives on
 * the column sub-doc, and `renameColumn` spreads the whole sub-doc, so
 * the flag survives a later rename. Safe to call with an unchanged
 * value (it just rewrites the same array). */
export async function setColumnFreshPerRun(
  workspaceId: string,
  setId: string,
  columnName: string,
  freshPerRun: boolean,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  return patchUserColumn(workspaceId, setId, columnName, { freshPerRun }, actorUserId)
}

/** Delete a user column. Rejects deleting the `$CONSUMED` system
 * column. Drops the column from `columns` AND from every row's
 * `values` + `fileValues` so no orphaned cell data lingers under
 * the deleted column name. The file bytes those cells referenced are
 * deleted by the daily unused data-set file cleanup
 * (`application/scheduling/sharedSetFileSweep.ts`) once no row uses
 * them. */
export async function deleteColumn(
  workspaceId: string,
  setId: string,
  columnName: string,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'system-locked' }> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1, rows: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const target = doc.columns.find((c) => c.name === columnName)
  if (!target) return { ok: false, reason: 'not-found' }
  if (target.system) return { ok: false, reason: 'system-locked' }
  // The deleted column's stable id is the key file cells are
  // stored under in `fileValues`. Strip any matching file-cell
  // pointers; the daily unused-file cleanup deletes the bytes.
  const deletedColumnId = target.id
  const newColumns = doc.columns.filter((c) => c.name !== columnName)
  const newRows = doc.rows.map((r) => {
    const values: Record<string, string> = {}
    for (const [k, v] of Object.entries(r.values ?? {})) {
      if (k !== columnName) values[k] = v
    }
    let fileValues: Record<string, unknown> | undefined
    if (r.fileValues) {
      fileValues = {}
      for (const [k, v] of Object.entries(r.fileValues)) {
        if (deletedColumnId && k === deletedColumnId) continue
        fileValues[k] = v
      }
    }
    return { ...r, values, fileValues, consumed: r.consumed }
  })
  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $set: stampedSet(actorUserId, { columns: newColumns, rows: newRows }),
    },
  )
  setChanged(workspaceId, setId, 'column deleted')
  return { ok: true }
}

/** Update one row's cell values. `$`-prefixed keys are rejected
 * (the system manages those — `setRowConsumed` is the surface for
 * `$CONSUMED`). The merge is partial: unspecified keys keep their
 * existing values. */
export async function updateRowValues(
  workspaceId: string,
  setId: string,
  rowId: string,
  values: Record<string, string>,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'reserved-key' }> {
  for (const k of Object.keys(values)) {
    if (isSystemColumnName(k)) return { ok: false, reason: 'reserved-key' }
  }
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { rows: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const idx = doc.rows.findIndex((r) => r.id === rowId)
  if (idx < 0) return { ok: false, reason: 'not-found' }
  const merged: Record<string, string> = { ...doc.rows[idx].values, ...values }
  await TestDataSet.updateOne(
    { _id: setId, workspaceId, 'rows.id': rowId },
    {
      $set: stampedSet(actorUserId, { 'rows.$.values': merged }),
    },
  )
  setChanged(workspaceId, setId, 'row changed')
  return { ok: true }
}

/** Delete one row by id. Workspace-scoped. */
export async function deleteRow(
  workspaceId: string,
  setId: string,
  rowId: string,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $pull: { rows: { id: rowId } },
      $set: stampedSet(actorUserId),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'row deleted')
  return { ok: true }
}

/** Flip a single row's `$CONSUMED` flag. Operator-driven (the
 * per-row checkbox in the matrix editor) — `pickRow` is the
 * runtime path; this is the manual editor surface. */
export async function setRowConsumed(
  workspaceId: string,
  setId: string,
  rowId: string,
  consumed: boolean,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId, 'rows.id': rowId },
    {
      $set: stampedSet(actorUserId, { 'rows.$.consumed': consumed }),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  return { ok: true }
}

/** Update a row's input-variation metadata: the editable class
 * `label` and/or the `needsReview` "Please confirm" flag. The hidden
 * `variationKey` (the stable dedup identity) is NEVER writable here.
 * Operator-driven from the Set editor — renaming a class label or clearing
 * a guessed-value badge. Mirrors `setRowConsumed`'s single-row-field surface.
 * A no-op (empty `meta`) succeeds without a write. */
export async function updateRowVariationMeta(
  workspaceId: string,
  setId: string,
  rowId: string,
  meta: { label?: string; needsReview?: boolean },
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const fields: Record<string, unknown> = {}
  if (meta.label !== undefined) fields['rows.$.label'] = meta.label
  if (meta.needsReview !== undefined) fields['rows.$.needsReview'] = meta.needsReview
  if (Object.keys(fields).length === 0) return { ok: true }
  // Match ONLY a row that already carries a `variationKey` — this is
  // variation metadata, so it must never land on a baseline or hand-added
  // row (which have no variationKey). `$elemMatch` binds the positional `$`
  // to that row; a miss (no such row, or the row isn't a variation) →
  // matchedCount 0 → not-found.
  const result = await TestDataSet.updateOne(
    {
      _id: setId,
      workspaceId,
      rows: { $elemMatch: { id: rowId, variationKey: { $exists: true } } },
    },
    { $set: stampedSet(actorUserId, fields) },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'row changed')
  return { ok: true }
}

/** Count rows whose `$CONSUMED === true`. Surfaced by the CSV
 * upload modal's "replace will drop consumption state" warning
 * so the operator sees the cost before confirming. */
export async function countConsumed(
  workspaceId: string,
  setId: string,
): Promise<{ ok: true; consumed: number; total: number } | { ok: false; reason: 'not-found' }> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { 'rows.consumed': 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }
  const total = doc.rows.length
  const consumed = doc.rows.filter((r) => r.consumed === true).length
  return { ok: true, consumed, total }
}

/** One row in a bulk import. `consumed` is optional — when
 * absent, the import default (typically `false`) is applied. */
export interface BulkRowInput {
  /** Optional stable id — defaults to a fresh uuid. */
  id?: string
  values: Record<string, string>
  consumed?: boolean
  /** Input-variation provenance (provisioning only). All optional;
   * absent for CSV/manual rows. `variationKey` is the hidden append
   * identity, `label` the display name, `needsReview` the confirm flag. */
  variationKey?: string
  label?: string
  needsReview?: boolean
}

/** Append rows in bulk (CSV upload, append mode). Returns the
 * server-assigned row ids so the UI can reconcile the optimistic
 * update against them. */
export async function appendRowsBulk(
  workspaceId: string,
  setId: string,
  rows: BulkRowInput[],
  actorUserId?: string,
): Promise<{ ok: true; appended: number; rowIds: string[] } | { ok: false; reason: 'not-found' | 'reserved-key' }> {
  const built: ITestDataSetRow[] = []
  for (const r of rows) {
    for (const k of Object.keys(r.values)) {
      if (isSystemColumnName(k)) return { ok: false, reason: 'reserved-key' }
    }
    const row: ITestDataSetRow = {
      id: r.id ?? randomUUID(),
      values: r.values,
      consumed: r.consumed ?? false,
    }
    // Carry input-variation provenance only when present, so a
    // plain CSV/manual row stays clean (no empty variationKey/label).
    if (r.variationKey !== undefined) row.variationKey = r.variationKey
    if (r.label !== undefined) row.label = r.label
    if (r.needsReview !== undefined) row.needsReview = r.needsReview
    built.push(row)
  }
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $push: { rows: { $each: built } },
      $set: stampedSet(actorUserId),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'rows added')
  return { ok: true, appended: built.length, rowIds: built.map((r) => r.id) }
}

/** Replace the entire row array (CSV upload, replace-all mode).
 * The operator has been warned about consumption state being
 * dropped — this helper is unconditional. File-cell bytes for
 * the dropped rows are reclaimed by the GC sweep. */
export async function replaceAllRows(
  workspaceId: string,
  setId: string,
  rows: BulkRowInput[],
  actorUserId?: string,
): Promise<{ ok: true; total: number } | { ok: false; reason: 'not-found' | 'reserved-key' }> {
  const built: ITestDataSetRow[] = []
  for (const r of rows) {
    for (const k of Object.keys(r.values)) {
      if (isSystemColumnName(k)) return { ok: false, reason: 'reserved-key' }
    }
    built.push({
      id: r.id ?? randomUUID(),
      values: r.values,
      consumed: r.consumed ?? false,
    })
  }
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $set: stampedSet(actorUserId, { rows: built }),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'rows replaced')
  return { ok: true, total: built.length }
}

/** Merge rows by a key column (CSV upload, merge mode).
 *
 * For each incoming row:
 *   - If a row already exists with the same value in `keyColumn`,
 *     update its cell values (partial — only the keys present in
 *     the incoming row are touched; other cells are preserved).
 *     `$CONSUMED` is preserved UNLESS the incoming row explicitly
 *     supplied `consumed`.
 *   - Otherwise append the incoming row.
 *
 * Defensive against pre-existing duplicate keys in the Set (which
 * shouldn't happen but isn't enforced by the schema): the first
 * matching row wins on update. Returns counts so the UI can render
 * a meaningful import-summary toast. */
export async function mergeRowsByKey(
  workspaceId: string,
  setId: string,
  keyColumn: string,
  rows: BulkRowInput[],
  actorUserId?: string,
): Promise<
  | { ok: true; updated: number; appended: number; total: number }
  | { ok: false; reason: 'not-found' | 'reserved-key' | 'key-system-locked' }
> {
  if (isSystemColumnName(keyColumn)) {
    return { ok: false, reason: 'key-system-locked' }
  }
  for (const r of rows) {
    for (const k of Object.keys(r.values)) {
      if (isSystemColumnName(k)) return { ok: false, reason: 'reserved-key' }
    }
  }
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { rows: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return { ok: false, reason: 'not-found' }

  const out: ITestDataSetRow[] = doc.rows.map((r) => ({ ...r }))
  const indexByKey = new Map<string, number>()
  for (let i = 0; i < out.length; i++) {
    const k = out[i].values?.[keyColumn]
    if (k !== undefined && !indexByKey.has(k)) {
      indexByKey.set(k, i)
    }
  }

  let updated = 0
  let appended = 0
  for (const incoming of rows) {
    const keyValue = incoming.values[keyColumn]
    if (keyValue === undefined) {
      // Defense-in-depth — the importer is supposed to skip blank
      // keys before they get here. Append rather than silently
      // collide.
      out.push({
        id: incoming.id ?? randomUUID(),
        values: incoming.values,
        consumed: incoming.consumed ?? false,
      })
      appended++
      continue
    }
    const idx = indexByKey.get(keyValue)
    if (idx !== undefined) {
      const existing = out[idx]
      const mergedValues = { ...existing.values, ...incoming.values }
      out[idx] = {
        ...existing,
        values: mergedValues,
        consumed:
          incoming.consumed !== undefined ? incoming.consumed : existing.consumed,
      }
      updated++
    } else {
      const id = incoming.id ?? randomUUID()
      out.push({
        id,
        values: incoming.values,
        consumed: incoming.consumed ?? false,
      })
      indexByKey.set(keyValue, out.length - 1)
      appended++
    }
  }

  await TestDataSet.updateOne(
    { _id: setId, workspaceId },
    {
      $set: stampedSet(actorUserId, { rows: out }),
    },
  )
  setChanged(workspaceId, setId, 'rows merged')
  return { ok: true, updated, appended, total: out.length }
}

/** Look up a column by operator-visible name and return its
 * stable `id`. If the column predates the slice-2 schema change
 * (id missing on disk), stamp one lazily and persist it so the
 * very next file-cell write lands under a stable key. Returns
 * `null` when no such column exists. */
async function resolveColumnId(
  workspaceId: string,
  setId: string,
  columnName: string,
): Promise<{ column: ITestDataSetColumn; id: string } | null> {
  const doc = await TestDataSet.findOne(
    { _id: setId, workspaceId },
    { columns: 1 },
  ).lean<ITestDataSet>()
  if (!doc) return null
  const col = doc.columns.find((c) => c.name === columnName)
  if (!col) return null
  if (col.id) return { column: col, id: col.id }
  // Lazy backfill: stamp a UUID and persist via a positional
  // update keyed on the column's name.
  const id = randomUUID()
  await TestDataSet.updateOne(
    { _id: setId, workspaceId, 'columns.name': columnName },
    { $set: { 'columns.$.id': id, updatedAt: new Date() } },
  )
  return { column: { ...col, id }, id }
}

export { resolveColumnId }

/** Write a file-cell FileRef onto a row. The route that calls this
 * has already run the upload through `uploadFileCell` (security
 * stack + S3 write); this helper persists the cell pointer.
 *
 * Defense-in-depth: rejects writing onto a `$`-prefixed column
 * (system) or a column that isn't `type: 'file'`. The route also
 * validates these before calling, but the repository belt-and-
 * braces protects against a future caller that forgets.
 *
 * `columnName` is the operator-visible name — the helper looks up
 * the column's stable `id` and uses THAT as the storage-key
 * segment AND the Mongo Map key. UUIDs avoid the Mongo
 * path-special-character risk that a raw operator-supplied name
 * would carry (a `.` in a name would otherwise interpret as a
 * nested path). Column renames don't move the storage key —
 * file bytes stay addressable under the original id. */
export async function setFileCell(
  workspaceId: string,
  setId: string,
  rowId: string,
  columnName: string,
  ref: IFileRef,
  actorUserId: string | undefined,
  /** The set's `fileDeleteGeneration` read before the upload checked
   * storage (`uploadFileCell` returns it). Required, so no caller can
   * save a reference without the check. */
  opts: { fileGeneration: number },
): Promise<
  | { ok: true; columnId: string }
  | { ok: false; reason: 'not-found' | 'reserved-key' | 'wrong-type' | 'file-being-deleted' }
> {
  if (isSystemColumnName(columnName)) return { ok: false, reason: 'reserved-key' }
  const resolved = await resolveColumnId(workspaceId, setId, columnName)
  if (!resolved) return { ok: false, reason: 'not-found' }
  if (resolved.column.type !== 'file') return { ok: false, reason: 'wrong-type' }
  // Save the reference only if the cleanup has not claimed this stored
  // file, and has deleted no file from this set since the upload checked
  // storage. The claim checks for references in one update and this
  // checks for the claim in one update, so they never both succeed. The
  // generation covers a cleanup that claimed, deleted and released the
  // file between the upload's storage check and this save.
  const claim = { columnId: resolved.id, sha256: ref.sha256 }
  const generation = opts.fileGeneration === 0 ? { $in: [0, null] } : opts.fileGeneration
  const result = await TestDataSet.updateOne(
    {
      _id: setId,
      workspaceId,
      'rows.id': rowId,
      filesBeingDeleted: { $not: { $elemMatch: claim } },
      fileDeleteGeneration: generation,
    },
    {
      $set: stampedSet(actorUserId, {
        [`rows.$.fileValues.${resolved.id}`]: ref,
      }),
    },
  )
  if (result.matchedCount === 0) {
    // The row exists, so the claim or the generation stopped the save.
    const rowExists = await TestDataSet.exists({ _id: setId, workspaceId, 'rows.id': rowId })
    return { ok: false, reason: rowExists ? 'file-being-deleted' : 'not-found' }
  }
  setChanged(workspaceId, setId, 'file added')
  return { ok: true, columnId: resolved.id }
}

// ── Unused-file cleanup ────────────────────────────────────────────
//
// The daily cleanup (`application/scheduling/sharedSetFileSweep.ts`)
// deletes stored files no row uses. Several rows can share one stored
// file, and an upload of bytes already stored reuses the file without
// writing it, so the file's age cannot tell the cleanup whether an
// upload is about to point at it. These helpers make the cleanup and
// `setFileCell` take turns on each file through the set's record.

/** Claim a stored file for deletion, only if no row of the set
 * references it and it is not already claimed. One update, so it cannot
 * interleave with `setFileCell` saving a reference. Returns whether the
 * claim was made. Not workspace-scoped: the cleanup works across every
 * workspace, keyed by the set id read from storage. Leaves `updatedAt`
 * alone, since nothing the operator sees changed. */
export async function claimUnusedFileForDelete(
  setId: string,
  columnId: string,
  sha256: string,
  now: Date = new Date(),
): Promise<boolean> {
  const result = await TestDataSet.updateOne(
    {
      _id: setId,
      [`rows.fileValues.${columnId}.sha256`]: { $ne: sha256 },
      filesBeingDeleted: { $not: { $elemMatch: { columnId, sha256 } } },
    },
    { $push: { filesBeingDeleted: { columnId, sha256, since: now } } },
    { timestamps: false },
  )
  return result.modifiedCount === 1
}

/** Drop a claim once the file's bytes are gone, and count the delete
 * (`fileDeleteGeneration`), so an upload that found the bytes before
 * they went cannot save a reference to them. */
export async function releaseFileDelete(setId: string, columnId: string, sha256: string): Promise<void> {
  await TestDataSet.updateOne(
    { _id: setId },
    { $pull: { filesBeingDeleted: { columnId, sha256 } }, $inc: { fileDeleteGeneration: 1 } },
    { timestamps: false },
  )
}

/** The set's `fileDeleteGeneration`, 0 when unset or the set is gone.
 * Read by an upload before it checks storage. */
export async function getFileDeleteGeneration(setId: string): Promise<number> {
  const doc = await TestDataSet.findById(setId, { fileDeleteGeneration: 1 }).lean<
    Pick<ITestDataSet, 'fileDeleteGeneration'>
  >()
  return doc?.fileDeleteGeneration ?? 0
}

/** Every claim still standing, across all sets: what an earlier cleanup
 * run left when it stopped partway. */
export async function listFilesBeingDeleted(): Promise<
  Array<{ setId: string; workspaceId: string; columnId: string; sha256: string }>
> {
  const docs = await TestDataSet.find(
    { 'filesBeingDeleted.0': { $exists: true } },
    { workspaceId: 1, filesBeingDeleted: 1 },
  ).lean<Array<Pick<ITestDataSet, '_id' | 'workspaceId' | 'filesBeingDeleted'>>>()
  return docs.flatMap((d) =>
    (d.filesBeingDeleted ?? []).map((f) => ({
      setId: String(d._id),
      workspaceId: d.workspaceId,
      columnId: f.columnId,
      sha256: f.sha256,
    })),
  )
}

/** Whether a set exists, by id alone. The cleanup reads set ids from
 * storage, where the workspace is not part of the key. */
export async function setExists(setId: string): Promise<boolean> {
  return (await TestDataSet.exists({ _id: setId })) !== null
}

/** Clear a file-cell on a row. Other rows may use the same stored
 * file, so the bytes stay; the daily unused-file cleanup deletes them
 * once no row uses them. Uses the column's stable `id` for the Mongo
 * Map key — same rationale as `setFileCell`. */
export async function clearFileCell(
  workspaceId: string,
  setId: string,
  rowId: string,
  columnName: string,
  actorUserId?: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'reserved-key' }> {
  if (isSystemColumnName(columnName)) return { ok: false, reason: 'reserved-key' }
  const resolved = await resolveColumnId(workspaceId, setId, columnName)
  if (!resolved) return { ok: false, reason: 'not-found' }
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId, 'rows.id': rowId },
    {
      $unset: { [`rows.$.fileValues.${resolved.id}`]: '' },
      $set: stampedSet(actorUserId),
    },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  setChanged(workspaceId, setId, 'file removed')
  return { ok: true }
}

// ── Copies on another variant ──────────────────────────────────────
//
// Importing Test Data from another variant copies that variant's own sets.
// Each copy records the original set, so the copy a test should read on
// any variant can be found from the set it reads on another
// (`findCopyOf`). The unique (variant, original) index is what makes an
// import safe to run again, or twice at once: the second insert of a copy
// fails, and the import goes on with the copy that won.
//
// A copy keeps the original's column ids and row ids. That is how an
// import run again knows which columns are new, and which rows get the
// new columns' values. Ids only need to be unique within a set: uploaded
// files are stored under the set's id as well as the column's.

/** A variant's own sets, rows included, oldest first, for an import to
 * copy. A set that belongs to no variant is not one: any variant's tests
 * can already use it. */
export async function listOwnSetsForVariant(
  workspaceId: string,
  variantId: string,
): Promise<ITestDataSet[]> {
  return TestDataSet.find({ workspaceId, variantId }).sort({ createdAt: 1 }).lean<ITestDataSet[]>()
}

/** The original a set stands for: the set it is a copy of, else itself. */
function originalOf(set: Pick<ITestDataSet, '_id' | 'copiedFromSetId'>): string {
  return set.copiedFromSetId ?? String(set._id)
}

/** The set on `variantId` that stands for `original`: a copy of it, or
 * the original itself. Failing those, when the original was made from a
 * form (`formId`), the variant's own Set for that form: a variant holds
 * one Set per form, and that Set holds the variant's own values, so a copy
 * uses it instead of making a second. Rows included. An import of tests
 * plans with this, from the origin an export names, before
 * `copySetToVariant` does the same match to write. */
export async function findCopyOfOriginal(
  workspaceId: string,
  original: string,
  variantId: string,
  formId?: string,
): Promise<ITestDataSet | null> {
  const copy = await TestDataSet.findOne({
    workspaceId,
    variantId,
    $or: [{ copiedFromSetId: original }, { _id: original }],
  }).lean<ITestDataSet>()
  if (copy || !formId) return copy
  return TestDataSet.findOne({ workspaceId, variantId, 'formSchema.formId': formId }).lean<ITestDataSet>()
}

/**
 * The set on `variantId` that stands for the same original as `setId`:
 * a copy of that original, or the original itself when it is on that
 * variant (a set imported back to where it started). Rows included. Null
 * when the variant has neither, or `setId` is not in the workspace.
 *
 * This is how a test that reads a set on one variant finds the set to
 * read on another, however many imports away the copy is.
 */
export async function findCopyOf(
  workspaceId: string,
  setId: string,
  variantId: string,
): Promise<ITestDataSet | null> {
  const set = await TestDataSet.findOne({ _id: setId, workspaceId }, { copiedFromSetId: 1, 'formSchema.formId': 1 })
    .lean<Pick<ITestDataSet, '_id' | 'copiedFromSetId' | 'formSchema'>>()
  if (!set) return null
  return findCopyOfOriginal(workspaceId, originalOf(set), variantId, set.formSchema?.formId)
}

export interface CopySetInput {
  workspaceId: string
  /** The set to copy, rows included, on the variant imported from. */
  source: ITestDataSet
  sourceVariantId: string
  target: { variantId: string; applicationId?: string }
  actorUserId: string
  /** The new copy's id, chosen before the write, so an import can save it
   * for Undo before writing anything. A new one when absent. */
  id?: string
  /** Leave a copy the target already has as it is, adding no columns. An
   * import of tests from an export does this, since that copy's values are
   * for the target. An import of Test Data between variants adds the
   * columns the copy lacks. */
  keepExisting?: boolean
}

/** What copying one set did. `copied`: a new copy. `columnsAdded`: the
 * variant had a copy, and it gained the columns the original has gained
 * since. `unchanged`: the variant's copy already had every column. */
export type CopySetResult =
  | { kind: 'copied'; copy: ITestDataSet }
  | { kind: 'columnsAdded'; copy: ITestDataSet; columns: string[] }
  | { kind: 'unchanged'; copy: ITestDataSet }

/**
 * Copy one set to another variant, or bring the variant's copy up to date.
 *
 * A new copy has the source's columns and rows, with every row unused, and
 * records the original: the source's own original when the source is a
 * copy. When the variant already has a copy of that original, or the
 * original itself, nothing it holds is changed. It gains only the columns
 * the source has and it lacks, with the source's values in the rows it
 * shares with the source.
 *
 * Uploaded files are not stored here. The caller writes them after this
 * returns, because the daily file cleanup deletes the files of a set that
 * does not exist yet.
 */
export async function copySetToVariant(input: CopySetInput): Promise<CopySetResult> {
  const original = originalOf(input.source)
  const formId = input.source.formSchema?.formId
  // A Set of rows a form should refuse stands for its main Set's rows to
  // refuse, so the target's counterpart of its main Set decides where it
  // goes: a copy of the main Set, or the target's own Set for that form.
  const targetMain = input.source.refusedRowsOf
    ? await mainSetOnVariant(input.workspaceId, input.source.refusedRowsOf, input.target.variantId)
    : undefined
  /** The target's copy of this Set, or the rows to refuse its counterpart
   * of the main Set already has. */
  const counterpart = async () =>
    (await findCopyOfOriginal(input.workspaceId, original, input.target.variantId, formId))
    ?? (targetMain ? await findRefusedSetOf(input.workspaceId, targetMain) : null)
  const existing = await counterpart()
  if (existing) return keptOrUpdated(await linkedToMain(input.workspaceId, existing, targetMain), input)
  try {
    const created = await TestDataSet.create({
      ...buildCopy(input, original),
      ...(targetMain ? { refusedRowsOf: targetMain } : {}),
    })
    // Plain objects for the row maps, as a lean read gives, so the caller
    // can walk each row's files.
    return { kind: 'copied', copy: created.toObject({ flattenMaps: true }) as unknown as ITestDataSet }
  } catch (err) {
    // Another import made this copy, the variant's Set for this form, or
    // the rows to refuse of its main Set, first. Carry on with that one.
    if (!isDuplicateKeyError(err)) throw err
    const winner = await counterpart()
    if (!winner) throw err
    return keptOrUpdated(winner, input)
  }
}

/** The id of the Set on `variantId` that stands for main Set `mainSetId`:
 * its copy there, or that variant's own Set for the same form. A main Set
 * from another install's export isn't here to look up, so a copy is found
 * by the id it came from. Undefined with none. */
async function mainSetOnVariant(workspaceId: string, mainSetId: string, variantId: string): Promise<string | undefined> {
  const main = await findCopyOf(workspaceId, mainSetId, variantId)
    ?? await findCopyOfOriginal(workspaceId, mainSetId, variantId)
  return main ? String(main._id) : undefined
}

/** A copy of a Set of rows to refuse made before the target had its main
 * Set points at that main Set once it is there, so it is read as rows to
 * refuse again. Left as it is when the main Set already has rows to refuse
 * of its own. */
async function linkedToMain(workspaceId: string, copy: ITestDataSet, targetMain: string | undefined): Promise<ITestDataSet> {
  if (!targetMain || copy.refusedRowsOf) return copy
  try {
    const linked = await TestDataSet.findOneAndUpdate(
      { _id: copy._id, workspaceId, refusedRowsOf: { $exists: false } },
      { $set: { refusedRowsOf: targetMain } },
      { new: true },
    ).lean<ITestDataSet>()
    return linked ?? copy
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err
    return copy
  }
}

/** A copy the target already has: left as it is with `keepExisting`, else
 * given the columns it lacks. */
function keptOrUpdated(copy: ITestDataSet, input: CopySetInput): Promise<CopySetResult> {
  return input.keepExisting ? Promise.resolve({ kind: 'unchanged', copy }) : addMissingColumns(copy, input)
}

/** A copy keeps who made the original, `'system'` for a Set OttoTester
 * made for a test, so it is treated like the original on its new variant.
 * The person importing is who last changed it. */
function buildCopy(input: CopySetInput, original: string): Partial<ITestDataSet> {
  const { source } = input
  return {
    ...newSetFields({
      workspaceId: input.workspaceId,
      name: source.name,
      createdBy: source.createdBy || input.actorUserId,
      lastModifiedBy: input.actorUserId,
      variantId: input.target.variantId,
      applicationId: input.target.applicationId,
    }),
    ...(input.id ? { _id: input.id } : {}),
    copiedFromSetId: original,
    copiedFromVariantId: input.sourceVariantId,
    // The form it was made from, with its naming choice. Each column's
    // field details come with the columns.
    ...(source.formSchema ? { formSchema: source.formSchema } : {}),
    // A column saved before columns had ids gets one here, as reads do.
    columns: source.columns.map((c) => ({ ...c, id: c.id ?? randomUUID() })),
    rows: source.rows.map(copyRow),
  }
}

/** A row as a copy holds it: the same id, values and files, unused. */
function copyRow(r: ITestDataSetRow): ITestDataSetRow {
  const row: ITestDataSetRow = { id: r.id, values: { ...(r.values ?? {}) }, consumed: false }
  if (r.fileValues && Object.keys(r.fileValues).length > 0) row.fileValues = { ...r.fileValues }
  if (r.variationKey !== undefined) row.variationKey = r.variationKey
  if (r.label !== undefined) row.label = r.label
  if (r.needsReview !== undefined) row.needsReview = r.needsReview
  if (r.refusal !== undefined) row.refusal = r.refusal
  return row
}

/**
 * Add to a copy the columns its source has and it lacks, with the source's
 * values in each row the two share by id. A column counts as present when
 * the copy has one with its id, even renamed, and is skipped when its name
 * is taken on the copy. Nothing else on the copy changes.
 *
 * One update writes the columns and their values together, so an import
 * that stops can't leave a new column without its values: a repeat would
 * see the column as present and never fill it. The update applies only if
 * the copy is unchanged since it was read, so an edit made meanwhile is
 * not lost; on a clash it reads the copy again and retries.
 */
async function addMissingColumns(copy: ITestDataSet, input: CopySetInput): Promise<CopySetResult> {
  let current = copy
  for (let attempt = 0; attempt < 3; attempt++) {
    const added: ITestDataSetColumn[] = []
    for (const col of input.source.columns) {
      if (col.system) continue
      if (col.id && current.columns.some((c) => c.id === col.id)) continue
      if (columnNameProblem([...current.columns, ...added], col.name)) continue
      added.push({ ...col, id: col.id ?? randomUUID() })
    }
    if (added.length === 0) return { kind: 'unchanged', copy: current }

    const sourceRows = new Map(input.source.rows.map((r) => [r.id, r]))
    const rows = current.rows.map((r) => {
      const from = sourceRows.get(r.id)
      if (!from) return r
      const values = { ...(r.values ?? {}) }
      let fileValues = r.fileValues ? { ...r.fileValues } : undefined
      for (const col of added) {
        if (col.type === 'file') {
          const file = from.fileValues?.[col.id!]
          if (file !== undefined) fileValues = { ...(fileValues ?? {}), [col.id!]: file }
        } else if (from.values?.[col.name] !== undefined) {
          values[col.name] = from.values[col.name]
        }
      }
      return { ...r, values, ...(fileValues ? { fileValues } : {}) }
    })

    const result = await TestDataSet.updateOne(
      { _id: current._id, workspaceId: input.workspaceId, updatedAt: current.updatedAt ?? null },
      { $set: stampedSet(input.actorUserId, { columns: [...current.columns, ...added], rows }) },
    )
    const fresh = await TestDataSet.findOne({ _id: current._id, workspaceId: input.workspaceId })
      .lean<ITestDataSet>()
    if (!fresh) throw new Error(`The set "${current.name}" was deleted during the import.`)
    if (result.matchedCount === 1) {
      // Tests may already read this copy, and the import saves no history.
      setChanged(input.workspaceId, String(current._id), 'columns added by an import')
      return { kind: 'columnsAdded', copy: fresh, columns: added.map((c) => c.name) }
    }
    current = fresh
  }
  throw new Error(`The set "${copy.name}" kept changing during the import. Import again.`)
}

// ── Sets made from a form schema ─────────────────────────────────────

/** A variant's Sets made from the forms with these identities, rows
 * included, by form id. An import reads them to show which files update
 * a Set and what each update changes. */
export async function findFormSetsInVariant(
  workspaceId: string,
  variantId: string,
  formIds: string[],
): Promise<Map<string, ITestDataSet>> {
  if (formIds.length === 0) return new Map()
  const docs = await TestDataSet.find({ workspaceId, variantId, 'formSchema.formId': { $in: formIds } })
    .lean<ITestDataSet[]>()
  return new Map(docs.map((d) => [d.formSchema!.formId!, d]))
}

export interface UpdateFromFormSchemaInput {
  /** When the Set was last changed, as its preview read it. The write
   * applies only if it still is. */
  expectedUpdatedAt: Date
  columns: ITestDataSetColumn[]
  rows: ITestDataSetRow[]
  formSchema: ITestDataSetFormSchema
  actorUserId: string
}

/**
 * Save an update of a Set from a newer version of its form: its columns,
 * its rows with every stored value kept, and the form's details, in one
 * write. The caller plans the change (`planFormSchemaUpdate`). The write
 * applies only if the Set hasn't changed since its preview, the guard an
 * import's copy update uses too, so an edit made meanwhile is never lost.
 */
export async function updateFromFormSchema(
  workspaceId: string,
  setId: string,
  input: UpdateFromFormSchemaInput,
): Promise<{ ok: true; set: ITestDataSet } | { ok: false; reason: 'not-found' | 'stale' }> {
  const result = await TestDataSet.updateOne(
    { _id: setId, workspaceId, updatedAt: input.expectedUpdatedAt },
    { $set: stampedSet(input.actorUserId, { columns: input.columns, rows: input.rows, formSchema: input.formSchema }) },
  )
  if (result.matchedCount !== 1) {
    const exists = await TestDataSet.exists({ _id: setId, workspaceId })
    return { ok: false, reason: exists ? 'stale' : 'not-found' }
  }
  // Tests may already read this Set.
  setChanged(workspaceId, setId, 'updated from a form schema')
  const set = await TestDataSet.findOne({ _id: setId, workspaceId }).lean<ITestDataSet>()
  if (!set) return { ok: false, reason: 'not-found' }
  return { ok: true, set }
}

/** Whether `value` is one of the naming choices for a form's fields. */
export function isFormFieldIdPattern(value: unknown): value is FormFieldIdPattern {
  return typeof value === 'string' && (FORM_FIELD_ID_PATTERNS as readonly string[]).includes(value)
}

// ── Sets of rows a form should refuse ─────────────────────────────────

/** The Set of rows a form should refuse made beside `mainSetId`, rows
 * included, or null. */
export async function findRefusedSetOf(workspaceId: string, mainSetId: string): Promise<ITestDataSet | null> {
  return TestDataSet.findOne({ workspaceId, refusedRowsOf: mainSetId }).lean<ITestDataSet>()
}

/**
 * Save a refused Set's columns and rows after its main Set changed, in one
 * write. The write applies only if the Set is unchanged since `current` was
 * read, the guard every rewrite of a whole Set uses, so an edit made
 * meanwhile is never lost: the caller reads it again and plans once more.
 */
export async function replaceRefusedRows(
  workspaceId: string,
  current: Pick<ITestDataSet, '_id' | 'updatedAt'>,
  columns: ITestDataSetColumn[],
  rows: ITestDataSetRow[],
  actorUserId: string,
): Promise<'saved' | 'changed'> {
  const result = await TestDataSet.updateOne(
    { _id: current._id, workspaceId, updatedAt: current.updatedAt },
    { $set: stampedSet(actorUserId, { columns, rows }) },
  )
  if (result.matchedCount !== 1) return 'changed'
  // Tests may already read this Set.
  setChanged(workspaceId, String(current._id), 'rows to refuse made again')
  return 'saved'
}
