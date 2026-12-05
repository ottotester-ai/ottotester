/**
 * DataBinding domain repository — owns the DataBinding Mongoose
 * model.
 *
 * One binding ties one test to one TestDataSet with the execution
 * config (mapper, consumption). Single point of access; routes /
 * services / agents call into this barrel rather than importing the
 * model.
 *
 * Contract:
 *   - A binding is found by its test's id, so `createBinding` takes
 *     one and every read of "this test's binding" goes by it. Reads
 *     by script id are gone: a screen that used them could show a
 *     binding other than the one runs read.
 *   - `createBinding` enforces the single-source cap (≤ 1 binding
 *     per test) at the repository layer, alongside the unique index
 *     that backstops it at the storage seam.
 *   - `findByTestCaseId` + `listForSet` cover the binding
 *     detail page + Bound Tests view read paths.
 *   - `updateBinding` covers partial-field updates (mapper,
 *     consumption) from the binding-config panel.
 *   - Lifecycle hooks (`cascadeSetDelete`, `cascadeColumnRename`)
 *     implement the project's "preserve user edits as orphans"
 *     cascade rule. Callers wire them into the set lifecycle hooks.
 */

import {
  DataBinding,
  type DataBindingConsumption,
  type IBindingPendingDiff,
  type IDataBinding,
} from '@server/db/models/DataBinding.js'
import { randomUUID } from 'crypto'
import { overwriteUpdate } from '@server/db/overwriteRow.js'
import { keepTestDataCurrent } from '@server/infrastructure/git/appRepo.js'

/** After a link write, keep the repositories of the apps holding these
 * tests current: each test's file holds its link, and its app's
 * repository holds the Sets its tests read. Fire-and-forget. A link with
 * no test (an older one keyed only by script) is skipped.
 *
 * The writes a copy of tests and its Undo make (`copyToTestCase`,
 * `restoreForTestCase`, `deleteByTestCaseIds`) don't call it. The copy saves
 * the app's history itself afterwards, as the person who copied, and keeps
 * the version that save made so Undo can find it. A sync started here would
 * commit the copy first under another name, and the copy's own save would
 * then have nothing to commit and no version to keep. */
function linksChanged(workspaceId: string, testCaseIds: ReadonlyArray<string | null | undefined>, reason: string): void {
  void keepTestDataCurrent(workspaceId, { testCaseIds }, reason)
}

/** The tests of the links that match a filter, read before a write that
 * changes or removes those links. */
async function testCaseIdsOf(filter: Record<string, unknown>): Promise<string[]> {
  const rows = await DataBinding.find(filter, { testCaseId: 1 }).lean<Array<{ testCaseId?: string | null }>>()
  return rows.map((r) => r.testCaseId).filter((id): id is string => typeof id === 'string')
}

export type {
  DataBindingConsumption,
  IBindingPendingDiff,
  IDataBinding,
}

/** Plain-object shape returned from the repository. Mongoose
 * Maps come back from `.lean()` as either Map instances or plain
 * objects depending on path — the repository normalizes to
 * plain objects so callers don't have to handle both shapes. */
export interface DataBindingDto {
  _id: string
  workspaceId: string
  scriptId: string
  /** Stable identity — the test this binding belongs to. `null` only
   * on an older row without one (`IDataBinding.testCaseId`), which no
   * read by test finds. */
  testCaseId: string | null
  setId: string | null
  fieldMappings: Record<string, string>
  overrides: Record<string, boolean>
  consumption: DataBindingConsumption
  wasOrphaned: boolean
  archived: boolean
  /** Pending regeneration diff. `null` is the steady state
   * — no operator action required. Non-null means a regeneration
   * shifted the script's field shape; the pending-changes view
   * renders these for resolution. See `bindingDiff.ts` for the
   * severity contract. */
  pendingDiff: IBindingPendingDiff | null
  createdAt: Date
  updatedAt: Date
}

function mapToObject<T>(maybeMap: unknown): Record<string, T> {
  if (!maybeMap) return {}
  if (maybeMap instanceof Map) {
    return Object.fromEntries(maybeMap.entries()) as Record<string, T>
  }
  if (typeof maybeMap === 'object') {
    return { ...(maybeMap as Record<string, T>) }
  }
  return {}
}

function toDto(doc: IDataBinding): DataBindingDto {
  return {
    _id: doc._id,
    workspaceId: doc.workspaceId,
    scriptId: doc.scriptId,
    testCaseId: doc.testCaseId ?? null,
    setId: doc.setId,
    fieldMappings: mapToObject<string>(doc.fieldMappings),
    overrides: mapToObject<boolean>(doc.overrides),
    consumption: doc.consumption,
    wasOrphaned: doc.wasOrphaned,
    archived: doc.archived,
    // pendingDiff is stored as Mixed — `.lean()` returns it as a
    // plain object (or null). Default to null so legacy rows
    // predating the field read cleanly without surfacing `undefined`
    // through the API.
    pendingDiff: (doc.pendingDiff ?? null) as IBindingPendingDiff | null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }
}

export interface CreateBindingInput {
  workspaceId: string
  scriptId: string
  /** Stable identity — the test this binding belongs to. Required: a
   * binding is found by it, so one made without it is read by nothing. */
  testCaseId: string
  setId: string
  fieldMappings?: Record<string, string>
  consumption?: DataBindingConsumption
}

/** Create a DataBinding. Enforces the single-source cap
 * (at-most-one binding per test) at the repository layer;
 * the unique index on `testCaseId` backstops it at storage.
 *
 * Returns `'duplicate'` when the test already has a binding — the
 * caller (route / generator hook) chooses whether to surface as 409
 * or to update the existing row. */
export async function createBinding(
  input: CreateBindingInput,
): Promise<{ ok: true; binding: DataBindingDto } | { ok: false; reason: 'duplicate' }> {
  // Enforce the cap at the repository BEFORE touching the
  // collection — catches the obvious duplicate cheaply and
  // surfaces a clean reason. The unique index catches concurrent
  // duplicates (two creators racing on the same test) and
  // would throw a MongoServerError; we re-map that to the same
  // `duplicate` outcome below.
  const existing = await DataBinding.findOne(
    { testCaseId: input.testCaseId, workspaceId: input.workspaceId },
    { _id: 1 },
  ).lean<{ _id: string }>()
  if (existing) return { ok: false, reason: 'duplicate' }

  try {
    const doc = await DataBinding.create({
      _id: randomUUID(),
      workspaceId: input.workspaceId,
      scriptId: input.scriptId,
      testCaseId: input.testCaseId,
      setId: input.setId,
      fieldMappings: input.fieldMappings ?? {},
      overrides: {},
      consumption: input.consumption ?? 'reusable',
      wasOrphaned: false,
      archived: false,
    })
    linksChanged(input.workspaceId, [input.testCaseId], 'link added')
    return { ok: true, binding: toDto(doc.toObject() as IDataBinding) }
  } catch (err) {
    // MongoServerError E11000 duplicate key — the unique index
    // on testCaseId fired. Concurrent racer beat us; surface the
    // same reason.
    if (err && typeof err === 'object' && (err as { code?: number }).code === 11000) {
      return { ok: false, reason: 'duplicate' }
    }
    throw err
  }
}

/** The binding for a test, keyed by its stable `testCaseId`.
 * This is the identity lookup — survives regeneration.
 * Workspace-scoped. */
export async function findByTestCaseId(
  workspaceId: string,
  testCaseId: string,
): Promise<DataBindingDto | null> {
  const doc = await DataBinding.findOne({ workspaceId, testCaseId }).lean<IDataBinding>()
  return doc ? toDto(doc) : null
}

/** All bindings for a test — workspace-scoped, array form. The unique
 * index guarantees at most one in practice; the runtime resolver reads
 * the array so it can enforce "exactly one usable binding" as a
 * defense-in-depth seam over the index. */
export async function findAllByTestCaseId(
  workspaceId: string,
  testCaseId: string,
): Promise<DataBindingDto[]> {
  const docs = await DataBinding.find({ workspaceId, testCaseId }).lean<IDataBinding[]>()
  return docs.map(toDto)
}

/** Find a binding by its row id (mutating-route lookup).
 * Workspace-scoped. The binding-detail page reads by test via
 * `findByTestCaseId`; the binding-id-keyed reads come from the
 * routes that mutate (`PATCH /:bindingId/...`) — they receive the
 * row id in the URL because that IS the binding's identity for
 * the editor. Defense-in-depth on workspace scope is enforced
 * here so a forged URL can't cross tenants. */
export async function findById(
  workspaceId: string,
  bindingId: string,
): Promise<DataBindingDto | null> {
  const doc = await DataBinding.findOne({ _id: bindingId, workspaceId }).lean<IDataBinding>()
  return doc ? toDto(doc) : null
}

/** List every binding that references a given set. The
 * "Bound Tests" tab on the set's view reads this. Includes
 * archived bindings (the caller filters); excludes orphaned
 * bindings (their setId is null and they would never match). */
export async function listForSet(
  workspaceId: string,
  setId: string,
): Promise<DataBindingDto[]> {
  const docs = await DataBinding.find({ workspaceId, setId }).lean<IDataBinding[]>()
  return docs.map(toDto)
}

/** List orphaned bindings in the workspace. The catalog
 * surfaces these under "orphaned" so the operator can re-bind
 * or delete. */
export async function listOrphanedForWorkspace(
  workspaceId: string,
): Promise<DataBindingDto[]> {
  const docs = await DataBinding.find({
    workspaceId,
    wasOrphaned: true,
  }).lean<IDataBinding[]>()
  return docs.map(toDto)
}

/** Return the ids of the workspace's tests that already have a
 * DataBinding, so the ones `createBinding` would refuse. The "+ Bind
 * a test" picker on a Set's Used-by-Tests tab needs to filter the
 * workspace's TestScripts down to those whose test doesn't yet have a
 * binding; computing the "is bound" predicate via this small set is
 * the cheap path (workspace bindings are O(test count); the picker
 * scan is O(test count) and the join is O(1) per row).
 *
 * A binding the startup repair set aside has no test id, so its test
 * isn't counted and the operator may link it again. */
export async function listBoundTestCaseIdsForWorkspace(
  workspaceId: string,
): Promise<Set<string>> {
  return new Set(await testCaseIdsOf({ workspaceId }))
}

export interface UpdateBindingInput {
  /** Refresh the script the binding configures. On
   * regeneration the test keeps its `testCaseId` but its script's
   * content hash changes; provisioning calls this so the binding tracks
   * the current script rather than a stale one. */
  scriptId?: string
  fieldMappings?: Record<string, string>
  overrides?: Record<string, boolean>
  consumption?: DataBindingConsumption
}

/** Partial update of a binding's mutable fields. The
 * binding-config panel + mapper UI write through this. */
export async function updateBinding(
  workspaceId: string,
  bindingId: string,
  input: UpdateBindingInput,
): Promise<{ ok: true; binding: DataBindingDto } | { ok: false; reason: 'not-found' }> {
  const $set: Record<string, unknown> = {}
  if (input.scriptId) $set.scriptId = input.scriptId
  if (input.fieldMappings) $set.fieldMappings = input.fieldMappings
  if (input.overrides) $set.overrides = input.overrides
  if (input.consumption) $set.consumption = input.consumption
  if (Object.keys($set).length === 0) {
    // No-op call — read and return the current shape.
    const doc = await DataBinding.findOne({ _id: bindingId, workspaceId }).lean<IDataBinding>()
    if (!doc) return { ok: false, reason: 'not-found' }
    return { ok: true, binding: toDto(doc) }
  }
  $set.updatedAt = new Date()
  const updated = await DataBinding.findOneAndUpdate(
    { _id: bindingId, workspaceId },
    { $set },
    { new: true },
  ).lean<IDataBinding>()
  if (!updated) return { ok: false, reason: 'not-found' }
  linksChanged(workspaceId, [updated.testCaseId], 'link changed')
  return { ok: true, binding: toDto(updated) }
}

/** Delete a binding by id. Workspace-scoped. */
export async function deleteBinding(
  workspaceId: string,
  bindingId: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const tests = await testCaseIdsOf({ _id: bindingId, workspaceId })
  const result = await DataBinding.deleteOne({ _id: bindingId, workspaceId })
  if (result.deletedCount === 0) return { ok: false, reason: 'not-found' }
  linksChanged(workspaceId, tests, 'link removed')
  return { ok: true }
}

// ── Pending-diff lifecycle ─────────────────────────────────────────

/** Stamp a pending regeneration diff onto a binding. Pass `null` to
 * clear the field (the steady state — no operator action required).
 * Workspace-scoped. The regeneration hook in
 * `application/agents/testDataAutoCreate.ts` is the production
 * caller; the apply/discard routes also write through this helper.
 *
 * Why a dedicated helper rather than reusing `updateBinding`:
 * `updateBinding` reads its allowed-fields list from
 * `UpdateBindingInput` and the pendingDiff write is a different
 * concurrency story (the diff is computed once at regeneration
 * time, not from operator edits in a panel). A focused helper
 * makes the call site readable AND keeps `updateBinding`'s
 * input shape from carrying a system-managed field. */
export async function setPendingDiff(
  workspaceId: string,
  bindingId: string,
  diff: IBindingPendingDiff | null,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const result = await DataBinding.updateOne(
    { _id: bindingId, workspaceId },
    { $set: { pendingDiff: diff, updatedAt: new Date() } },
  )
  if (result.matchedCount === 0) return { ok: false, reason: 'not-found' }
  return { ok: true }
}

/** Apply a pending diff to a binding's `fieldMappings`. Treats the
 * binding as the truth-of-record post-apply: writes the operator's
 * resolved mapping shape, clears `pendingDiff`.
 *
 * The route handler precomputes the new mapping shape and passes it
 * via `nextFieldMappings`; this helper just persists. Splitting the
 * "compute" / "persist" steps means a future bulk-apply path can
 * write multiple bindings under one Mongo transaction without
 * re-running the per-binding decision logic.
 *
 * ── Lost-update guard ───────────────────────────────────────────
 *
 * `expectedComputedAt` is the `pendingDiff.computedAt` value the
 * route handler saw on the most recent read. The write is gated on
 * `pendingDiff.computedAt` STILL matching that value — if a
 * concurrent regeneration stamped a newer diff between the read and
 * the write, the filter misses and the helper returns `stale-diff`.
 * The route surfaces that as 409 so the operator re-loads the
 * pending-changes view (their resolutions were based on a
 * superseded diff; they need to re-decide against the new one).
 *
 * Callers without an `expectedComputedAt` (e.g. tests or future
 * apply-without-diff paths) get the previous unconditional behavior.
 */
export async function applyPendingDiff(
  workspaceId: string,
  bindingId: string,
  nextFieldMappings: Record<string, string>,
  expectedComputedAt?: Date,
): Promise<
  | { ok: true; binding: DataBindingDto }
  | { ok: false; reason: 'not-found' | 'stale-diff' }
> {
  const filter: Record<string, unknown> = { _id: bindingId, workspaceId }
  if (expectedComputedAt !== undefined) {
    filter['pendingDiff.computedAt'] = expectedComputedAt
  }
  const updated = await DataBinding.findOneAndUpdate(
    filter,
    {
      $set: {
        fieldMappings: nextFieldMappings,
        pendingDiff: null,
        updatedAt: new Date(),
      },
    },
    { new: true },
  ).lean<IDataBinding>()
  if (!updated) {
    // Disambiguate: missing binding vs stale diff (the binding
    // still exists, but its pendingDiff moved). One extra read
    // — cheap relative to operator-experience.
    if (expectedComputedAt !== undefined) {
      const exists = await DataBinding.findOne(
        { _id: bindingId, workspaceId },
        { _id: 1 },
      ).lean<{ _id: string }>()
      if (exists) return { ok: false, reason: 'stale-diff' }
    }
    return { ok: false, reason: 'not-found' }
  }
  linksChanged(workspaceId, [updated.testCaseId], 'link fields changed')
  return { ok: true, binding: toDto(updated) }
}

// ── Lifecycle cascade helpers ──────────────────────────────────────

/** Cascade hook for TestDataSet delete: every binding that
 * references the deleted set has its `setId` cleared and
 * `wasOrphaned` flipped true. Field mappings + iteration +
 * consumption are preserved so the operator's manual work
 * survives the upstream delete; the UI surfaces the binding as
 * "originally bound to <deleted Set>" until re-bound.
 *
 * Returns the number of bindings orphaned. Idempotent — running
 * a second time after every referencing binding is already
 * orphaned is a no-op. */
export async function cascadeSetDelete(
  workspaceId: string,
  setId: string,
): Promise<{ orphaned: number }> {
  // Read first: the update clears the Set these links point at.
  const tests = await testCaseIdsOf({ workspaceId, setId })
  const result = await DataBinding.updateMany(
    { workspaceId, setId },
    {
      $set: {
        setId: null,
        wasOrphaned: true,
        updatedAt: new Date(),
      },
    },
  )
  linksChanged(workspaceId, tests, 'set deleted')
  return { orphaned: result.modifiedCount }
}

/** Cascade hook for set column rename: every binding's
 * `fieldMappings` entry that points to the renamed column is
 * rewritten to the new column name. Pure data-shape change;
 * doesn't touch overrides (the override is "operator changed
 * the column" — a rename of the underlying column doesn't
 * undo that intent).
 *
 * Returns the count of bindings touched. Reads + rewrites the
 * mappings in-memory then writes back atomically per binding;
 * Mongo's Map field doesn't support a single-shot
 * "rename-key-if-value-matches" operator. */
export async function cascadeColumnRename(
  workspaceId: string,
  setId: string,
  oldColumnName: string,
  newColumnName: string,
): Promise<{ updated: number }> {
  if (oldColumnName === newColumnName) return { updated: 0 }
  const bindings = await DataBinding.find(
    { workspaceId, setId },
    { fieldMappings: 1, testCaseId: 1 },
  ).lean<Array<{ _id: string; testCaseId?: string | null; fieldMappings: Map<string, string> | Record<string, string> }>>()
  // Collect every rewrite, then submit as a single bulkWrite — one
  // network round-trip instead of N sequential updateOne calls.
  // Workspaces with many bound scripts (e.g. a shared `Customers`
  // set bound from a hundred tests) were N×latency slow under the
  // old loop.
  const ops: Array<Parameters<typeof DataBinding.bulkWrite>[0][number]> = []
  const renamedTests: Array<string | null | undefined> = []
  for (const b of bindings) {
    const mappings = mapToObject<string>(b.fieldMappings)
    let changed = false
    for (const [field, col] of Object.entries(mappings)) {
      if (col === oldColumnName) {
        mappings[field] = newColumnName
        changed = true
      }
    }
    if (!changed) continue
    renamedTests.push(b.testCaseId)
    ops.push({
      updateOne: {
        filter: { _id: b._id, workspaceId },
        update: { $set: { fieldMappings: mappings, updatedAt: new Date() } },
      },
    })
  }
  if (ops.length === 0) return { updated: 0 }
  await DataBinding.bulkWrite(ops, { ordered: false })
  linksChanged(workspaceId, renamedTests, 'column renamed')
  return { updated: ops.length }
}

// ── Copying tests between variants ──────────────────────────────────

/** A test's link as stored, every field, for keeping a copy of it before
 * a copy of tests replaces it. Null when the test has no link. */
export async function findRowByTestCaseId(
  workspaceId: string,
  testCaseId: string,
): Promise<Record<string, unknown> | null> {
  return DataBinding.findOne({ workspaceId, testCaseId }).lean<Record<string, unknown> | null>()
}

/**
 * Give a copied test the source test's Test Data link, pointed at the
 * target's own set. The caller works out `targetSetId`: the same id for a
 * set that belongs to no variant, or the target variant's copy of a set saved
 * on the source variant.
 *
 * Keyed by the target test's id, which is what `readData` looks a link up
 * by, so the copy's script reads the target's set. A target test that
 * already has a link keeps that link's id and takes the source's fields.
 * When the source test has no link, the target test's link is removed, so
 * the copy matches its source. The copy's record kept it for Undo.
 */
export async function copyToTestCase(input: {
  workspaceId: string
  /** The source test's link, as {@link findRowByTestCaseId} read it. */
  source: Record<string, unknown> | null
  targetTestCaseId: string
  targetScriptId: string
  targetSetId: string | null
}): Promise<void> {
  const { workspaceId, source, targetTestCaseId } = input
  const existing = await DataBinding.findOne({ workspaceId, testCaseId: targetTestCaseId })
    .lean<Record<string, unknown> | null>()
  if (!source) {
    if (existing) await DataBinding.deleteOne({ _id: String(existing._id), workspaceId })
    return
  }
  const next: Record<string, unknown> = {
    scriptId: input.targetScriptId,
    testCaseId: targetTestCaseId,
    setId: input.targetSetId,
    fieldMappings: mapToObject<string>(source.fieldMappings),
    overrides: mapToObject<boolean>(source.overrides),
    consumption: source.consumption,
    wasOrphaned: false,
    archived: source.archived ?? false,
    // A pending regeneration diff describes the source's last regeneration.
    pendingDiff: null,
  }
  if (existing) {
    await DataBinding.updateOne({ _id: String(existing._id) }, overwriteUpdate(existing, next))
    return
  }
  await DataBinding.create({ ...next, _id: randomUUID(), workspaceId })
}

/**
 * Put a test's link back as `before` holds it, or remove the link the copy
 * gave it when it had none before. Undo of a copy of tests uses it.
 */
export async function restoreForTestCase(
  workspaceId: string,
  testCaseId: string,
  before: Record<string, unknown> | null,
): Promise<void> {
  const current = await DataBinding.findOne({ workspaceId, testCaseId }).lean<Record<string, unknown> | null>()
  const sameLink = current !== null && before !== null && current._id === before._id
  if (current && !sameLink) await DataBinding.deleteOne({ _id: String(current._id), workspaceId })
  if (!before) return
  if (sameLink) {
    await DataBinding.updateOne({ _id: String(current._id) }, overwriteUpdate(current, before))
    return
  }
  await DataBinding.create(before)
}

/** These tests' links as stored, for Undo's check of what changed since a
 * copy. */
export async function findRowsByTestCaseIds(
  workspaceId: string,
  testCaseIds: readonly string[],
): Promise<Array<Record<string, unknown> & { testCaseId: string }>> {
  if (testCaseIds.length === 0) return []
  return DataBinding.find({ workspaceId, testCaseId: { $in: [...testCaseIds] } })
    .lean<Array<Record<string, unknown> & { testCaseId: string }>>()
}

/** Remove the links of tests a copy added, when Undo removes the tests. */
export async function deleteByTestCaseIds(workspaceId: string, testCaseIds: readonly string[]): Promise<void> {
  if (testCaseIds.length === 0) return
  await DataBinding.deleteMany({ workspaceId, testCaseId: { $in: [...testCaseIds] } })
}
