/**
 * suiteRepository — single import site for the `TestSuite` Mongoose model.
 *
 * Consolidates the previously-scattered direct accesses to `TestSuite` from
 * routes (CRUD), the test-case cascade (which used to live in
 * `domain/testCases/caseRepository.ts` as `pullTestCaseIdsFromSuites`), and
 * the schedule dispatcher's replay-template suite lookup. No other module
 * imports `TestSuite` from `db/models/` — every read/write goes through
 * one of the functions exported here.
 *
 * Mirrors the shape established by `domain/testScripts/scriptRepository.ts`:
 * module-level functions, no class wrapper, `lean<T>()` projections where
 * callers don't need a full Mongoose document.
 */

import { TestSuite, type ITestSuite, type IWorkflowMemberMetadata } from '@server/db/models/TestSuite.js'
import { assertPlainFields } from '@server/db/scoped.js'

export type { ITestSuite, IWorkflowMemberMetadata }

/** Normalize a Mongoose `Map` field that lean reads may return as a
 * plain object. Used at the repository boundary so callers always see
 * a consistent `Record<string, V>` shape (we deliberately don't expose
 * Map across the module boundary — callers shouldn't have to handle
 * two serialization shapes). */
function mapToRecord<V>(
  field: Map<string, V> | Record<string, V> | undefined,
): Record<string, V> {
  if (!field) return {}
  if (field instanceof Map) return Object.fromEntries(field.entries())
  return { ...field }
}

/** Prune entries in `workflowMetadata` whose key is no longer present
 * in `testCaseIds`. Pure helper: takes the effective
 * post-update values, returns either a cleaned `Record` (with only
 * the entries that survive) or `undefined` (when nothing survives —
 * Mongo $set with undefined drops the field, which is the right
 * outcome).
 *
 * Used by every write path that touches either `testCaseIds` or
 * `workflowMetadata` so the invariant "workflowMetadata keys ⊆
 * testCaseIds" holds after any write. */
export function pruneWorkflowMetadata(
  testCaseIds: readonly string[],
  workflowMetadata: Map<string, IWorkflowMemberMetadata> | Record<string, IWorkflowMemberMetadata> | undefined,
): Record<string, IWorkflowMemberMetadata> | undefined {
  if (!workflowMetadata) return undefined
  const allowed = new Set(testCaseIds)
  const record = mapToRecord(workflowMetadata)
  const result: Record<string, IWorkflowMemberMetadata> = {}
  let kept = 0
  for (const [k, v] of Object.entries(record)) {
    if (allowed.has(k)) {
      result[k] = v
      kept++
    }
  }
  return kept > 0 ? result : undefined
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a suite by `_id`. Returns the live Mongoose document. Used by
 * `buildRunRequest` to resolve a replay template's suite into its member
 * testCaseIds, for manual and scheduled runs alike. Not scoped: the
 * caller checks the suite belongs to the run's variant. */
export async function findById(id: string): Promise<ITestSuite | null> {
  return TestSuite.findById(id)
}

/** Find a single suite scoped to a workspace — defense-in-depth tenancy
 * guard for the route layer. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestSuite | null> {
  return TestSuite.findOne({ _id: id, workspaceId })
}

/** List suites in a workspace, optionally narrowed by application and/or
 * variant. Sorted recent-first. Backs the `GET /api/test-suites` route.
 *
 * Active-only by default: rows with `archivedAt` set are excluded. Pass
 * `includeArchived: true` for admin-tooling callers that want the full
 * set; for the "Archived" tab UI use `listArchivedByWorkspace` instead. */
export async function listByWorkspace(opts: {
  workspaceId: string
  applicationId?: string
  variantId?: string
  includeArchived?: boolean
}): Promise<ITestSuite[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (opts.variantId) filter.variantId = opts.variantId
  if (!opts.includeArchived) filter.archivedAt = { $exists: false }
  return TestSuite.find(filter).sort({ updatedAt: -1 })
}

/** List ONLY archived suites in a workspace — backs the "Archived" tab
 * in the Suites UI. Sorted by archivedAt desc so the most-recently
 * archived appears first. */
export async function listArchivedByWorkspace(opts: {
  workspaceId: string
  applicationId?: string
  variantId?: string
}): Promise<ITestSuite[]> {
  const filter: Record<string, unknown> = {
    workspaceId: opts.workspaceId,
    archivedAt: { $type: 'date' },
  }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (opts.variantId) filter.variantId = opts.variantId
  return TestSuite.find(filter).sort({ archivedAt: -1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input shape for `create` — mirrors the route handler's body shape but
 * keeps `workspaceId` mandatory (the model rejects writes without it). */
export interface CreateTestSuiteInput {
  /** Set by a caller that must know the id before the suite exists: a
   * copy of tests records the suites it is about to create, so a failure
   * partway can remove them. Otherwise a fresh id. */
  _id?: string
  workspaceId: string
  applicationId: string
  variantId: string
  name: string
  description?: string
  testCaseIds?: string[]
  /** Workflow mode + metadata. All optional; absent on
   * batch-mode suites. */
  isWorkflow?: boolean
  onMemberFailure?: 'continue' | 'skip-rest'
  workflowMetadata?: Record<string, IWorkflowMemberMetadata>
}

/** Create a new suite. Returns the live Mongoose document.
 *
 * Workflow metadata (when provided) is pruned against the
 * `testCaseIds` list so the invariant "workflowMetadata keys ⊆
 * testCaseIds" holds from the first write. */
export async function create(input: CreateTestSuiteInput): Promise<ITestSuite> {
  assertPlainFields(input)
  const testCaseIds = input.testCaseIds ?? []
  const prunedMetadata = pruneWorkflowMetadata(testCaseIds, input.workflowMetadata)
  const suite = new TestSuite({
    ...(input._id ? { _id: input._id } : {}),
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    name: input.name,
    description: input.description,
    testCaseIds,
    isWorkflow: input.isWorkflow,
    onMemberFailure: input.onMemberFailure,
    workflowMetadata: prunedMetadata,
  })
  await suite.save()
  return suite
}

/** Update a suite by id, scoped to a workspace. Returns the updated
 * document or null when not found. Always stamps `updatedAt`.
 *
 * Workflow-mode invariant: when the patch touches
 * `testCaseIds` or `workflowMetadata`, the effective post-update
 * state is reconciled so that `workflowMetadata` keys remain a
 * subset of `testCaseIds`. An extra read is incurred only when one
 * of those fields is in the patch — pure metadata updates (name,
 * description, ciProtected, isWorkflow flag flip, onMemberFailure
 * change) take the fast path with no extra round-trip. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<ITestSuite | null> {
  assertPlainFields(patch)
  const touchesMembership = 'testCaseIds' in patch || 'workflowMetadata' in patch

  if (touchesMembership) {
    const existing = await TestSuite.findOne({ _id: id, workspaceId })
      .select('testCaseIds workflowMetadata')
      .lean<{ testCaseIds?: string[]; workflowMetadata?: Record<string, IWorkflowMemberMetadata> }>()
    if (!existing) return null

    const effectiveTestCaseIds = ('testCaseIds' in patch && Array.isArray(patch.testCaseIds))
      ? (patch.testCaseIds as string[])
      : (existing.testCaseIds ?? [])
    const incomingMetadata = ('workflowMetadata' in patch)
      ? (patch.workflowMetadata as Record<string, IWorkflowMemberMetadata> | undefined)
      : existing.workflowMetadata
    const pruned = pruneWorkflowMetadata(effectiveTestCaseIds, incomingMetadata)

    // Sanitize the persisted update so what we WROTE matches what we
    // pruned against. Two paths could otherwise drift:
    //   - `patch.testCaseIds = null` (or any non-array) would persist
    //     a non-array value while metadata was pruned against
    //     `existing.testCaseIds` — a silent invariant break.
    //   - Even when present and array-valued, route through the same
    //     `effectiveTestCaseIds` variable so the persisted write and
    //     the prune use the same source of truth.
    const sanitizedUpdate: Record<string, unknown> = {
      ...patch,
      workflowMetadata: pruned,
      updatedAt: new Date(),
    }
    if ('testCaseIds' in patch) sanitizedUpdate.testCaseIds = effectiveTestCaseIds

    return TestSuite.findOneAndUpdate(
      { _id: id, workspaceId },
      sanitizedUpdate,
      { returnDocument: 'after' },
    )
  }

  return TestSuite.findOneAndUpdate(
    { _id: id, workspaceId },
    { ...patch, updatedAt: new Date() },
    { returnDocument: 'after' },
  )
}

// ── Archive (soft-delete) + restore ─────────────────────────────────────

/** Soft-archive a single suite scoped to a workspace. Sets `archivedAt`
 * via `$set` with a filter that requires `archivedAt: { $exists: false }`
 * so repeated calls leave the timestamp pointing at the FIRST archive —
 * otherwise the recovery countdown would reset every time someone
 * clicked Delete again. Mirrors `softDeleteWorkspace`'s idempotency
 * shape. Returns the post-archive document, or null when not found OR
 * when the suite was already archived. */
export async function archiveOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestSuite | null> {
  return TestSuite.findOneAndUpdate(
    { _id: id, workspaceId, archivedAt: { $exists: false } },
    { $set: { archivedAt: new Date(), updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

/** Clear `archivedAt`, returning the suite to active state.
 * Field-presence design: active rows have NO `archivedAt`, so recovery
 * is `$unset`, not `$set: null`. Returns the post-restore document, or
 * null when not found. Idempotent — `$unset` on an already-absent field
 * is a no-op. */
export async function restoreOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestSuite | null> {
  return TestSuite.findOneAndUpdate(
    { _id: id, workspaceId },
    { $unset: { archivedAt: '' }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

// ── Deletes (hard) ──────────────────────────────────────────────────────

/** Hard-delete a single suite scoped to a workspace. Returns the
 * deleted document or null when not found. Routes do NOT call this —
 * they archive instead. The sweep job and admin tooling are the
 * intended callers. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestSuite | null> {
  return TestSuite.findOneAndDelete({ _id: id, workspaceId })
}

/** IDs of suites whose archive window has expired — input to the
 * daily hard-delete sweep. Mirrors `listWorkspacesPastRecoveryWindow`'s
 * defensive shape: `$type: 'date'` rather than `$exists: true` so any
 * future shape bug that leaks a non-Date value cannot hard-delete
 * active data (cf. the Workspace c54d406 incident). */
export async function listSuiteIdsPastArchiveWindow(cutoff: Date): Promise<string[]> {
  const docs = await TestSuite.find(
    { archivedAt: { $type: 'date', $lte: cutoff } },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  return docs.map(d => d._id)
}

/** Bulk hard-delete by id — used by the sweep job. Returns the count
 * of suites actually removed. */
export async function hardDeleteByIds(ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  const r = await TestSuite.deleteMany({ _id: { $in: [...ids] } })
  return r.deletedCount ?? 0
}

// ── Cascades ───────────────────────────────────────────────────────────

/**
 * Pull deleted TestCase ids from any TestSuite that referenced them.
 * This is the cascade enforcement that keeps the
 * "TestSuite.testCaseIds points at live cases" invariant true even
 * when a non-route caller (planRepository.clearTestCases on overwrite
 * runs, planRepository.delete on whole-plan delete, etc.) wipes
 * cases. The cascade once fired only in the HTTP delete routes,
 * so any planner-driven wipe left orphan ids in suites and replay
 * silently bailed with "No test scripts found for the given IDs".
 *
 * Migrated from `domain/testCases/caseRepository.ts` (where it lived as
 * `pullTestCaseIdsFromSuites`) into the suite-side module so suite
 * state lives in the suite repository. testCases now calls into this
 * function via the suite repo's public surface — domain → domain is
 * allowed by the layering rules.
 *
 * Safe to call with an empty array (no-op). Cross-workspace by design
 * — TestCase ids are UUIDs and uniqueness is global.
 */
export async function pullTestCaseIds(testCaseIds: string[]): Promise<void> {
  if (testCaseIds.length === 0) return
  // Also drop any matching `workflowMetadata.<testCaseId>` entries so
  // the keys ⊆ testCaseIds invariant survives the cascade.
  // Mongo's Map field serializes as a BSON document; $unset with a
  // dotted path removes individual entries by key. Building the spec
  // dynamically is unavoidable — Mongo has no "unset by-key-list" op.
  const unsetSpec: Record<string, ''> = {}
  for (const id of testCaseIds) {
    unsetSpec[`workflowMetadata.${id}`] = ''
  }
  await TestSuite.updateMany(
    { testCaseIds: { $in: testCaseIds } },
    {
      $pull: { testCaseIds: { $in: testCaseIds } },
      $unset: unsetSpec,
    },
  )
}

/**
 * Add tests to a suite, after its current members, with each one's
 * workflow step label when the suite is a workflow. A test already in the
 * suite stays where it is. A copy of tests between variants uses it.
 */
export async function addMembers(
  suiteId: string,
  workspaceId: string,
  testCaseIds: readonly string[],
  workflowMetadata: Readonly<Record<string, IWorkflowMemberMetadata>> = {},
): Promise<void> {
  if (testCaseIds.length === 0) return
  const $set: Record<string, unknown> = { updatedAt: new Date() }
  for (const id of testCaseIds) {
    const meta = workflowMetadata[id]
    if (meta) $set[`workflowMetadata.${id}`] = meta
  }
  await TestSuite.updateOne(
    { _id: suiteId, workspaceId },
    { $addToSet: { testCaseIds: { $each: [...testCaseIds] } }, $set },
  )
}

/**
 * Put one test's membership in a variant's suites back to `suiteIds`:
 * removed from the variant's other suites, and added back to any of these
 * it left. Undo of a copy of tests uses it for each replaced test.
 */
export async function setMembershipInVariant(opts: {
  workspaceId: string
  variantId: string
  testCaseId: string
  suiteIds: readonly string[]
}): Promise<void> {
  const { workspaceId, variantId, testCaseId } = opts
  await TestSuite.updateMany(
    { workspaceId, variantId, testCaseIds: testCaseId, _id: { $nin: [...opts.suiteIds] } },
    { $pull: { testCaseIds: testCaseId }, $unset: { [`workflowMetadata.${testCaseId}`]: '' } },
  )
  if (opts.suiteIds.length > 0) {
    await TestSuite.updateMany(
      { workspaceId, variantId, _id: { $in: [...opts.suiteIds] } },
      { $addToSet: { testCaseIds: testCaseId } },
    )
  }
}

/** Delete those of these suites that hold no tests. Undo of a copy of
 * tests removes the suites the copy created, unless someone has added a
 * test to one since. Returns how many went. */
export async function deleteEmpty(suiteIds: readonly string[], workspaceId: string): Promise<number> {
  if (suiteIds.length === 0) return 0
  const res = await TestSuite.deleteMany({
    _id: { $in: [...suiteIds] },
    workspaceId,
    testCaseIds: { $size: 0 },
  })
  return res.deletedCount ?? 0
}

/**
 * Clear the testCaseIds array on every suite matching the given scope.
 * Used by the legacy `DELETE /api/test-cases` bulk-delete handler when a
 * variant's (or application's) cases are wiped — the suite ids no
 * longer reference live cases, so the array is reset rather than
 * pulled. Workspace-scoped because the route filters by workspaceId.
 *
 * Requires `applicationId` and/or `variantId` — calling with workspaceId
 * alone would wipe every suite in the workspace, which is never what a
 * bulk-delete route wants. Throws on the empty-scope case so the
 * mistake surfaces at the call site rather than silently nuking data.
 */
export async function clearTestCaseIdsByScope(opts: {
  workspaceId: string
  applicationId?: string
  variantId?: string
}): Promise<void> {
  if (!opts.applicationId && !opts.variantId) {
    throw new Error(
      'clearTestCaseIdsByScope: at least one of applicationId or variantId is required ' +
      '(workspace-only scope would wipe every suite in the workspace, never the intent)',
    )
  }
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.variantId) filter.variantId = opts.variantId
  else if (opts.applicationId) filter.applicationId = opts.applicationId
  // Empty testCaseIds → workflowMetadata can't have any valid keys, so
  // unset the whole field rather than leave orphans behind.
  await TestSuite.updateMany(filter, {
    $set: { testCaseIds: [] },
    $unset: { workflowMetadata: '' },
  })
}
