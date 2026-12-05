/**
 * applicationRepository — centralized access point for the `Application`
 * Mongoose model.
 *
 * Consolidates the previously-scattered direct accesses to `Application`
 * from the routes layer (full CRUD on `/api/applications`), the schedule
 * dispatcher (full-doc fetch at run setup to pull `templates`), and the
 * issue-tracking provider registry (type-only consumer of the
 * `IssueTrackingProvider` enum). Those three call sites no longer
 * reach into the model file directly — they go through the functions
 * exported here.
 *
 * One documented exception: `db/scoped.ts` (the workspace-scoped model
 * registry that drives the workspace cascade) imports `Application`
 * directly via a relative path. That module is internal `db/` plumbing
 * — it builds the cascade list — and is not a domain consumer in the
 * layered-architecture sense. The same exception holds for the other
 * scoped models that were consolidated earlier.
 *
 * Other `Application` call sites that still go through the
 * `db/models/index.js` barrel (e.g. `application/pipeline/orchestrator.ts`,
 * `application/pipeline/issueReporter.ts`, `infrastructure/git/appRepo.ts`,
 * `domain/testCases/caseRepository.ts`, root `index.ts`) are out of
 * scope here and left as follow-ups. The promote helper that used to
 * live under `infrastructure/util/` was relocated alongside this
 * repository (`./applicationContextPromote.ts`) and now routes its model
 * access through narrowly-typed app-context helpers
 * (`findAppContextById` + `promoteAppContextFields`) below — both
 * project to the three app-context fields only and refuse arbitrary
 * patches at the type level.
 *
 * Mirrors the shape of `domain/variants/variantRepository.ts`: module-
 * level functions, no class wrapper. CRUD-route reads return live
 * Mongoose documents because the route serializes the full shape and
 * the lifecycle is owned at the route layer; the scheduler's run-setup
 * read uses `lean<T>()` because the dispatcher only needs the `_id`
 * (generation templates are now resolved via `runTemplateRepo.findById`).
 */

import type { TestIntent } from '@server/db/models/TestPlan.js'
import {
  Application,
  UNREAD_REASON_MAX,
  countedOriginalBytes,
  type IApplication,
  type IIssueTracking,
  type IssueTrackingProvider,
  type IAppGitHubBinding,
  type IAppSlackBinding,
  type IAppIssueSourceBinding,
  type IssueSourceClassificationScheme,
  type IssueSourceSyncError,
  type IssueSyncErrorKey,
  type AppSlackEventSubscription,
  APP_SLACK_EVENT_SUBSCRIPTIONS,
  DOCUMENT_KINDS,
  SUGGESTED_KIND_REASON_MAX,
  PART_TITLE_MAX,
  normalizePartTitle,
  type DocumentKind,
  type IReferenceDocPart,
  type PartOrigin,
} from '@server/db/models/Application.js'
import { randomUUID } from 'crypto'
import { SIGNED_OUT_KEY, signedOutPartId } from './documentParts.js'

export { normalizePartTitle }

export type {
  DocumentKind,
  IReferenceDocPart,
  IApplication,
  IIssueTracking,
  IssueTrackingProvider,
  IAppGitHubBinding,
  IAppSlackBinding,
  IAppIssueSourceBinding,
  IssueSourceClassificationScheme,
  IssueSourceSyncError,
  IssueSyncErrorKey,
  AppSlackEventSubscription,
}

export { APP_SLACK_EVENT_SUBSCRIPTIONS, DOCUMENT_KINDS, SUGGESTED_KIND_REASON_MAX }

/** Who decided what a document counts as. `user` — the person picked
 * it. `suggested` — the proposer's suggestion, not yet confirmed.
 * `none` — nobody has said, so it counts as reference. */
export type DocumentKindSource = 'user' | 'suggested' | 'none'

/** What a reference document counts as, and who decided it. The one
 * place this rule lives: the user's choice, otherwise the proposer's
 * suggestion, otherwise `reference`. A document still being read, one
 * whose read failed, or one read before suggestions existed has neither
 * field and lands on the last branch.
 *
 * Takes only the three fields it reads, so a lean subdocument, a
 * serialized one and a test literal all fit. A stored value outside
 * the known kinds is ignored rather than trusted, the same as absent. */
export function effectiveDocumentKind(doc: {
  kind?: unknown
  suggestedKind?: unknown
}): { kind: DocumentKind; source: DocumentKindSource } {
  if (isDocumentKind(doc.kind)) return { kind: doc.kind, source: 'user' }
  if (isDocumentKind(doc.suggestedKind)) return { kind: doc.suggestedKind, source: 'suggested' }
  return { kind: 'reference', source: 'none' }
}

/** True when `value` is one of the three document kinds. */
export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === 'string' && (DOCUMENT_KINDS as readonly string[]).includes(value)
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Lean fetch by id, ignoring workspace scope. Used by the schedule
 * dispatcher at run setup — the dispatcher trusts the schedule's
 * `variantId → applicationId` chain (already workspace-scoped at
 * schedule creation) and reads the application for its `_id` to build
 * the `TestRunRequest`. Generation templates are now first-class
 * `RunTemplate` documents resolved via `runTemplateRepo.findById`.
 * Returns `null` when the application does not exist; the dispatcher
 * logs and skips. */
export async function findById(id: string): Promise<IApplication | null> {
  return Application.findById(id).lean<IApplication | null>()
}

/** Batch lean fetch by ids, ignoring workspace scope. Single Mongo
 * round-trip via `$in` instead of N parallel point lookups. Used by
 * the audit-reader's context resolver (`routes/admin/audit.ts`) to
 * resolve app names for a page of audit events. Returns rows in
 * whatever order Mongo emits them — callers should index by `_id`. */
export async function findManyByIds(ids: readonly string[]): Promise<IApplication[]> {
  if (ids.length === 0) return []
  return Application.find({ _id: { $in: [...ids] } }).lean<IApplication[]>()
}

/** Snapshot of just the three app-context fields the scanner
 * produces — paired with `promoteAppContextFields` for the rescan/
 * backfill hot path. */
export interface AppContextSnapshot {
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
}

/** Projection-only fetch of the three app-context fields, by id,
 * ignoring workspace scope. Used by `applicationContextPromote.ts` on
 * the rescan/backfill hot path — the caller only needs to consult the
 * existing values to apply the empty-only merge rule, so loading the
 * full (potentially large) Application doc would be wasted I/O.
 * Returns `null` when the application does not exist. */
export async function findAppContextById(
  id: string,
): Promise<AppContextSnapshot | null> {
  return Application.findById(id)
    .select('applicationSummary applicationDomain applicationUsageContext')
    .lean<AppContextSnapshot | null>()
}

/** Workspace-scoped fetch returning the live Mongoose document. Used by
 * the CRUD GET route (`GET /api/applications/:id`) which serializes the
 * full document back to the client. Returns `null` when the application
 * does not exist or belongs to a different workspace. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IApplication | null> {
  return Application.findOne({ _id: id, workspaceId })
}

/** List applications in a workspace, sorted by `updatedAt` desc to keep
 * the most-recently-touched apps at the top of the dashboard. Returns
 * live Mongoose documents — `routes/applications.ts` serializes the
 * full shape. */
export async function listByWorkspace(workspaceId: string): Promise<IApplication[]> {
  return Application.find({ workspaceId }).sort({ updatedAt: -1 })
}

/** An app whose issue source reads through a given connection. */
export interface AppUsingIssueConnection {
  id: string
  name: string
  connectionId: string
}

/** The apps in a workspace whose issue source reads through any of
 * `connectionIds`, sorted by name. A connection's disconnect asks this
 * first, and is refused while any app is found. */
export async function listAppsUsingIssueConnections(
  workspaceId: string,
  connectionIds: readonly string[],
): Promise<AppUsingIssueConnection[]> {
  if (connectionIds.length === 0) return []
  const docs = await Application.find({ workspaceId, 'issueSource.connectionId': { $in: [...connectionIds] } })
    .select('_id name issueSource.connectionId')
    .lean<Array<{ _id: unknown; name: string; issueSource?: { connectionId: string } }>>()
  return docs
    .map((d) => ({ id: String(d._id), name: d.name, connectionId: d.issueSource!.connectionId }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Minimal cross-workspace projection of every Application — used by
 * the worktree sweeper to map each on-disk repo back to
 * its org for per-org retention resolution. Returns just the fields
 * the sweeper needs (`_id`, `name`, `workspaceId`); the full shape
 * stays out of the sweeper's footprint. */
export async function listAllForSweep(): Promise<
  Array<{ _id: string; name: string; workspaceId: string }>
> {
  return Application.find({})
    .select('_id name workspaceId')
    .lean<Array<{ _id: string; name: string; workspaceId: string }>>()
}

/** Every app whose issue-source binding has continuous sync turned
 * on — the continuous-sync sweep's work list. Cross-workspace, like
 * `listAllForSweep`: a background job has no workspace context, so it
 * enumerates every tenant and resolves each connection workspace-scoped
 * afterward. Projects `_id` + `workspaceId` (needed to resolve the
 * connection) + the whole `issueSource` sub-doc (the sweep reads its
 * projects, mapped types, filter, and cursor), plus the scope version the
 * sweep checks its writes against. */
export interface SyncEnabledIssueSourceApp {
  _id: string
  workspaceId: string
  issueSource: IAppIssueSourceBinding
  issueSourceScopeVersion?: number
}
export async function listAppsWithSyncEnabledIssueSource(): Promise<SyncEnabledIssueSourceApp[]> {
  return Application.find({ 'issueSource.syncEnabled': true })
    .select('_id workspaceId issueSource issueSourceScopeVersion')
    .lean<SyncEnabledIssueSourceApp[]>()
}

/** An app that still holds the token and repo it used to open failed-test
 * issues with, before those issues went through the workspace connection. */
export interface AppWithSavedIssueToken {
  _id: string
  workspaceId: string
  createdAt: Date
  failedTestRepositoryId?: string | null
  issueTracking: { provider: string; token: string; repo: string }
}

/** Every app with a saved GitHub issue token, oldest first (creation time,
 * then id), so "the first token" means the same app on every run. Read
 * only by the startup step that moves these onto the workspace connection.
 *
 * The one read that returns the token: the schema path is
 * `select: false`, so it is asked for by name (`+issueTracking`). */
export async function listAppsWithSavedIssueToken(): Promise<AppWithSavedIssueToken[]> {
  return Application.find({
    'issueTracking.provider': 'github',
    'issueTracking.token': { $exists: true, $nin: [null, ''] },
  })
    .select('_id workspaceId createdAt failedTestRepositoryId +issueTracking')
    .sort({ createdAt: 1, _id: 1 })
    .lean<AppWithSavedIssueToken[]>()
}

/** Erase an app's saved issue token and repo, and set its failed-test
 * repository when one is given, in one write. Only touches an app that
 * still has a saved token, so a rerun after this wrote is a no-op. The
 * repository is filled only while the app has no pick at all, judged at
 * write time: a pick or a None (null) a user saved meanwhile is kept. */
export async function moveSavedIssueToken(appId: string, failedTestRepositoryId?: string): Promise<boolean> {
  const res = await Application.updateOne(
    { _id: appId, issueTracking: { $exists: true } },
    [
      {
        $set: {
          updatedAt: new Date(),
          ...(failedTestRepositoryId
            ? {
                failedTestRepositoryId: {
                  $cond: [{ $eq: [{ $type: '$failedTestRepositoryId' }, 'missing'] }, failedTestRepositoryId, '$failedTestRepositoryId'],
                },
              }
            : {}),
        },
      },
      { $unset: 'issueTracking' },
    ],
    // Mongoose refuses a staged update unless asked for one.
    { updatePipeline: true },
  )
  return res.modifiedCount > 0
}

/** Count Applications in a set of workspaces — the building block
 * the billing application-count reader uses. Single Mongo
 * round-trip via `$in`. Returns 0 for an empty input rather than
 * issuing a round-trip the driver would resolve to 0 anyway. The
 * org-level fan-out (resolve org → workspace ids → count) lives in
 * `application/billing/applicationCount.ts`, mirroring the
 * `countByWorkspaces` / `countTestScriptsForOrg` split. */
export async function countByWorkspaces(
  workspaceIds: readonly string[],
): Promise<number> {
  if (workspaceIds.length === 0) return 0
  return Application.countDocuments({ workspaceId: { $in: [...workspaceIds] } })
}

// ── Writes ─────────────────────────────────────────────────────────────

// The plain create and update below refuse operator and dotted keys
// through the shared check every workspace-scoped repository uses.
// Operator updates go through `applyUpdateOperatorsByIdInWorkspace`.
export { firstNonFieldKey, NonFieldKeyError, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { assertPlainFields } from '@server/db/scoped.js'

/** Input shape for `create` — mirrors the route handler's spread of
 * `req.body` plus the explicit `workspaceId` stamp. Kept loose
 * (`Partial<IApplication>`) because `routes/applications.ts` passes
 * through additional optional fields (`description`, `icon`,
 * `aiInstructions`, etc.) via `...req.body` and the schema validates
 * the final shape. (`templates` was removed; generation templates
 * are now first-class RunTemplate documents.) */
export interface CreateApplicationInput extends Partial<IApplication> {
  workspaceId: string
  name: string
}

/** Create a new application. The route handler relies on the schema's
 * `_id` default (`randomUUID`) and `createdAt`/`updatedAt` defaults;
 * callers pass `workspaceId` + `name` plus any optional fields from
 * `req.body`. Returns the live Mongoose document so the route can pass
 * it to `initOnAppCreate` (which reads `_id + name + workspaceId`) and
 * serialize it with status 201. */
export async function create(input: CreateApplicationInput): Promise<IApplication> {
  assertPlainFields(input)
  return Application.create(input)
}

/** Update an application by id, scoped to a workspace. Returns the
 * updated live document (or `null` when not found). Always stamps
 * `updatedAt`. Runs schema validators on the patch so a malformed
 * `issueTracking` payload surfaces as a `ValidationError` the route
 * handler maps to HTTP 400. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<IApplication | null> {
  assertPlainFields(patch)
  return Application.findOneAndUpdate(
    { _id: id, workspaceId },
    { ...patch, updatedAt: new Date() },
    { returnDocument: 'after', runValidators: true },
  )
}

/** Operator-aware update — used by the per-app integrations PATCH
 * route, which needs to `$set` one provider's binding and
 * `$unset` the other's in the same write. The plain
 * `updateOneByIdInWorkspace` above spreads bare patch fields with a
 * top-level `updatedAt`, which Mongo rejects when mixed with
 * `$set` / `$unset` operators ("field names cannot start with $").
 *
 * This helper folds the timestamp INTO the `$set` payload so the
 * resulting update document is well-formed regardless of which
 * combination of fields/unsets the caller passes. `runValidators`
 * still fires so a bad subdoc shape surfaces as a ValidationError
 * at the route layer.
 *
 * Pass `setFields: {}` to issue only an `$unset`; pass `unsetFields:
 * {}` for only a `$set`; both empty is a no-op + returns the doc
 * unchanged. */
export async function applyUpdateOperatorsByIdInWorkspace(
  id: string,
  workspaceId: string,
  ops: {
    setFields: Record<string, unknown>
    unsetFields: Record<string, unknown>
    /** Counters raised in the same update. Used for
     * `issueSourceScopeVersion`, which must go up atomically with the
     * binding write so two saves at the same moment get different numbers. */
    incFields?: Record<string, number>
  },
): Promise<IApplication | null> {
  const update: Record<string, unknown> = {}
  // Always stamp updatedAt — folded into $set so the document stays
  // an operator form (no top-level bare fields alongside operators).
  update.$set = { ...ops.setFields, updatedAt: new Date() }
  if (Object.keys(ops.unsetFields).length > 0) {
    update.$unset = ops.unsetFields
  }
  if (ops.incFields && Object.keys(ops.incFields).length > 0) {
    update.$inc = ops.incFields
  }
  return Application.findOneAndUpdate(
    { _id: id, workspaceId },
    update,
    { returnDocument: 'after', runValidators: true },
  )
}

/** Outcome of `pushReferenceDoc`. Two cap-exceeded variants
 * differentiate WHICH cap blocked the upload:
 *
 *   - `'text-cap-exceeded'` — the extracted-text aggregate
 *     (`totalTextCapBytes`) would be exceeded. Planner
 *     token-budget bound.
 *   - `'file-cap-exceeded'` — the original-file-size aggregate
 *     (`totalOriginalCapBytes`) would be exceeded. User-visible
 *     "X MB of 25 MB total" bound.
 *
 * Both map to HTTP 400 at the route layer but the per-cap
 * discriminator lets the route surface a precise message
 * naming the actual binding constraint. */
export type PushReferenceDocResult =
  | { kind: 'ok'; app: IApplication }
  | { kind: 'text-cap-exceeded'; existingTotalBytes: number }
  | { kind: 'file-cap-exceeded'; existingTotalOriginalBytes: number }
  | { kind: 'not-found' }

/** `countedOriginalBytes` summed over an application's documents, as a
 * database expression for the atomic capped saves. */
const COUNTED_ORIGINAL_BYTES = {
  $sum: {
    $map: {
      input: { $ifNull: ['$referenceDocs', []] },
      as: 'd',
      in: { $cond: [{ $ifNull: ['$$d.contents', false] }, 0, '$$d.originalSizeBytes'] },
    },
  },
}

/**
 * Record what a round of a document of existing tests made of its parts:
 * the ones the proposer couldn't turn into a proposed test get its reason,
 * marked as the proposer's so the next read tries them again; the ones it
 * did turn into one lose any reason it gave before. A reason the reader
 * gave (the file can't be read) is never touched here. Also records which
 * parts' proposed tests were written without some of their code, and
 * clears it from the ones written from all of it.
 */
export async function saveExistingTestReadResults(
  applicationId: string,
  referenceDocId: string,
  results: {
    unread: ReadonlyArray<{ partId: string; reason: string; missingImport?: string }>
    read: readonly string[]
    codeLeftOut?: readonly string[]
    codeComplete?: readonly string[]
  },
): Promise<void> {
  const $set: Record<string, unknown> = {}
  const $unset: Record<string, 1> = {}
  const arrayFilters: Array<Record<string, unknown>> = [{ 'doc.id': referenceDocId }]
  results.unread.forEach((u, k) => {
    $set[`referenceDocs.$[doc].parts.$[u${k}].unreadReason`] = u.reason.slice(0, UNREAD_REASON_MAX)
    $set[`referenceDocs.$[doc].parts.$[u${k}].unreadBy`] = 'proposer'
    const missing = `referenceDocs.$[doc].parts.$[u${k}].missingImport`
    if (u.missingImport) $set[missing] = u.missingImport.slice(0, PART_TITLE_MAX)
    else $unset[missing] = 1
    arrayFilters.push({ [`u${k}.id`]: u.partId, [`u${k}.unreadBy`]: { $ne: 'reader' } })
  })
  results.read.forEach((partId, k) => {
    $unset[`referenceDocs.$[doc].parts.$[r${k}].unreadReason`] = 1
    $unset[`referenceDocs.$[doc].parts.$[r${k}].unreadBy`] = 1
    $unset[`referenceDocs.$[doc].parts.$[r${k}].missingImport`] = 1
    arrayFilters.push({ [`r${k}.id`]: partId, [`r${k}.unreadBy`]: 'proposer' })
  })
  if (results.codeLeftOut?.length) {
    $set['referenceDocs.$[doc].parts.$[cut].codeLeftOut'] = true
    arrayFilters.push({ 'cut.id': { $in: [...results.codeLeftOut] } })
  }
  if (results.codeComplete?.length) {
    $unset['referenceDocs.$[doc].parts.$[whole].codeLeftOut'] = 1
    arrayFilters.push({ 'whole.id': { $in: [...results.codeComplete] } })
  }
  if (Object.keys($set).length === 0 && Object.keys($unset).length === 0) return
  await Application.updateOne(
    { _id: applicationId },
    { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
    { arrayFilters },
  ).exec()
}

/** What a signed-out half's title adds to its test's. */
const SIGNED_OUT_TITLE = ' (signed out)'

/**
 * Split a part of a document of existing tests in two, for a test that runs
 * both signed in and signed out. The part becomes the signed-in half, and a
 * part for the signed-out half is added right after it, with the part's key
 * and `#signed-out` and the id `signedOutPartId` makes. Called after both
 * halves' proposed tests are saved, so a stop never leaves a part with none.
 *
 * Only while the document's text is the one the read began on, and only once:
 * a second try, or two at once, add one part. The part is marked first, so a
 * stop between the two leaves a signed-in half whose other half the next try
 * adds. A document deleted meanwhile is left as it is. Returns whether this
 * call added the part.
 */
export async function addSplitPart(
  applicationId: string,
  referenceDocId: string,
  partId: string,
  textHash: string,
): Promise<boolean> {
  const found = await findReferenceDoc(applicationId, referenceDocId)
  if (!found || found.doc.contentHash !== textHash) return false
  const parts = found.doc.parts ?? []
  const at = parts.findIndex(p => p.id === partId)
  const part = parts[at]
  if (!part?.sourceTest || !part.sourceKey) return false
  const id = signedOutPartId(referenceDocId, part.sourceKey)
  const theDoc = { id: referenceDocId, contentHash: textHash }
  await Application.updateOne(
    { _id: applicationId, referenceDocs: { $elemMatch: theDoc } },
    { $set: { 'referenceDocs.$[doc].parts.$[part].sourceTest.signedIn': true } },
    { arrayFilters: [{ 'doc.id': referenceDocId }, { 'part.id': partId }] },
  ).exec()
  if (parts.some(p => p.id === id)) return false
  const half: IReferenceDocPart = {
    id,
    title: `${part.title.slice(0, PART_TITLE_MAX - SIGNED_OUT_TITLE.length)}${SIGNED_OUT_TITLE}`,
    origin: part.origin ?? 'document',
    sourceKey: `${part.sourceKey}${SIGNED_OUT_KEY}`,
    sourceTest: { ...part.sourceTest, signedIn: false },
  }
  const pushed = await Application.updateOne(
    // `parts.id` $ne: no part has the id yet.
    { _id: applicationId, referenceDocs: { $elemMatch: { ...theDoc, 'parts.id': { $ne: id } } } },
    { $push: { 'referenceDocs.$[doc].parts': { $each: [half], $position: at + 1 } } },
    { arrayFilters: [{ 'doc.id': referenceDocId }] },
  ).exec()
  return pushed.modifiedCount > 0
}

/** Atomically push a new reference doc onto an Application's
 * `referenceDocs` array, subject to TWO aggregate caps:
 *
 *   1. **Extracted-text total** (`totalTextCapBytes`) — bounds
 *      the planner's token budget. Sum of
 *      `referenceDocs.sizeBytes`.
 *   2. **Original-file total** (`totalOriginalCapBytes`) — bounds
 *      storage + upload time. Sum of
 *      `referenceDocs.originalSizeBytes`. User-visible: this is
 *      the "25 MB total per app" line in the UI.
 *
 * Both predicates are AND-folded into the `findOneAndUpdate`
 * filter via `$expr`, so concurrent uploads cannot both succeed
 * in a way that exceeds either cap — Mongo serializes update +
 * filter eval per document. Same atomic guarantee a
 * read-modify-write pattern lacks: two parallel 300 KB uploads
 * against a 500 KB cap would both pass a non-atomic precheck
 * (both observe the same pre-state) then both write, leaving
 * the app at 600 KB. With `$expr` in the filter, the second
 * update simply doesn't match.
 *
 * Returns a discriminated result so the route handler can return
 * the right HTTP status (400 for either cap-exceeded variant
 * with the precise reason, 404 for not-found, 201 for ok). */
export async function pushReferenceDoc(
  id: string,
  workspaceId: string,
  doc: NonNullable<IApplication['referenceDocs']>[number],
  totalTextCapBytes: number,
  totalOriginalCapBytes: number,
): Promise<PushReferenceDocResult> {
  // Atomic update: pushes `doc` only when BOTH aggregate caps
  // would remain at or under their limits after the push.
  // `$ifNull` covers the case where `referenceDocs` is undefined
  // on legacy apps with no uploads yet — `$sum` on null returns 0.
  const updated = await Application.findOneAndUpdate(
    {
      _id: id,
      workspaceId,
      $expr: {
        $and: [
          {
            $lte: [
              {
                $add: [
                  { $sum: { $ifNull: ['$referenceDocs.sizeBytes', []] } },
                  doc.sizeBytes,
                ],
              },
              totalTextCapBytes,
            ],
          },
          {
            $lte: [
              {
                $add: [
                  COUNTED_ORIGINAL_BYTES,
                  countedOriginalBytes(doc),
                ],
              },
              totalOriginalCapBytes,
            ],
          },
        ],
      },
    },
    {
      $push: { referenceDocs: doc },
      $set: { updatedAt: new Date() },
    },
    { returnDocument: 'after' },
  ).lean<IApplication | null>()

  if (updated) return { kind: 'ok', app: updated }

  // Update didn't match. Disambiguate the three rejection paths
  // (text cap, file cap, not-found) with a follow-up read. Two
  // round-trips for the rejection paths but the success path is
  // still one round-trip.
  const existing = await Application.findOne({ _id: id, workspaceId })
    .select('referenceDocs.sizeBytes referenceDocs.originalSizeBytes referenceDocs.contents')
    .lean<{
      referenceDocs?: Array<{ sizeBytes: number; originalSizeBytes: number; contents?: string }>
    }>()
  if (!existing) return { kind: 'not-found' }
  const refs = existing.referenceDocs ?? []
  const existingTotalBytes = refs.reduce((sum, d) => sum + d.sizeBytes, 0)
  const existingTotalOriginalBytes = refs.reduce((sum, d) => sum + countedOriginalBytes(d), 0)
  // Report the cap that would ACTUALLY be exceeded after this
  // upload. File-cap is the user-visible one (MB-scale numbers in
  // the empty-state hint + populated footer); checking it first
  // surfaces the more intuitive explanation when both caps are
  // tight.
  if (existingTotalOriginalBytes + countedOriginalBytes(doc) > totalOriginalCapBytes) {
    return { kind: 'file-cap-exceeded', existingTotalOriginalBytes }
  }
  return { kind: 'text-cap-exceeded', existingTotalBytes }
}

/** Outcome discriminator for `pullReferenceDoc`. Three outcomes:
 *
 *   - `'ok'`         — the doc was removed.
 *   - `'doc-not-found'` — the app exists but no doc with `docId` is
 *                      in its `referenceDocs` array.
 *   - `'app-not-found'` — no app with `(id, workspaceId)` exists.
 *
 * Matters for the HTTP layer: doc-not-found and app-not-found both
 * surface as 404 today, but a future change could distinguish them
 * (e.g. retry semantics differ). */
export type PullReferenceDocResult = 'ok' | 'doc-not-found' | 'app-not-found'

/** Atomically remove a reference doc from an Application's
 * `referenceDocs` array. Uses `$pull` so concurrent
 * upload-while-deleting can't lose the newly-uploaded doc — the
 * read-modify-write pattern this replaces would clobber a parallel
 * push by overwriting the whole array. */
export async function pullReferenceDoc(
  id: string,
  workspaceId: string,
  docId: string,
): Promise<PullReferenceDocResult> {
  const result = await Application.updateOne(
    { _id: id, workspaceId },
    {
      $pull: { referenceDocs: { id: docId } },
      $set: { updatedAt: new Date() },
    },
  )
  if (result.matchedCount === 0) return 'app-not-found'
  if (result.modifiedCount === 0) return 'doc-not-found'
  return 'ok'
}

/** Binding fields the sync writes. A binding save never touches them,
 * except to reset the position when the scope changed. */
const SERVER_MANAGED_BINDING_FIELDS = new Set(['lastSyncedAt', 'lastSyncError', 'syncBookmark', 'retryNotBefore'])

/**
 * The `$set` / `$unset` for saving an issue-source binding one field at a
 * time, for `applyUpdateOperatorsByIdInWorkspace`. Replacing the whole
 * sub-document would overwrite what a sync wrote after the caller last read
 * the app; writing each field leaves the sync's own fields as they are in
 * the database at that moment.
 *
 * The field list is read from the schema, not written out here, so a field
 * added to the binding later is saved without an edit to this function (a
 * hand-kept list would silently drop it). Every client field the binding
 * doesn't carry is unset, which matches the old whole-document replace.
 * `resetSyncPosition` clears `lastSyncedAt`, so the next sync reads the
 * whole scope.
 */
export function issueSourceBindingWrites(
  binding: IAppIssueSourceBinding,
  opts: { resetSyncPosition: boolean },
): { setFields: Record<string, unknown>; unsetFields: Record<string, ''> } {
  const sub = Application.schema.path('issueSource') as unknown as { schema: { paths: Record<string, unknown> } }
  const fields = Object.keys(sub.schema.paths).filter((f) => !SERVER_MANAGED_BINDING_FIELDS.has(f) && !f.includes('.'))
  const setFields: Record<string, unknown> = {}
  const unsetFields: Record<string, ''> = {}
  const values = binding as unknown as Record<string, unknown>
  for (const f of fields) {
    if (values[f] !== undefined) setFields[`issueSource.${f}`] = values[f]
    else unsetFields[`issueSource.${f}`] = ''
  }
  if (opts.resetSyncPosition) {
    setFields['issueSource.lastSyncedAt'] = null
    // A listing that was part-way through belongs to the old scope.
    unsetFields['issueSource.syncBookmark'] = ''
  }
  return { setFields, unsetFields }
}

/**
 * Set or clear an app's saved issue filter and nothing else on its tracker
 * settings, for the filter-only save. A full binding save writes every
 * field from what the caller read, so it would put back an older value for
 * a field someone else changed in between; this writes the filter alone.
 *
 * In the same write: the scope version goes up, as on every binding save,
 * so a sync sweep that started before it can't save its position over the
 * new scope; and with `resetSyncPosition` (the filter text changed) the
 * sync position is cleared, so the next sync reads the whole new scope.
 *
 * Matches only while the app has a tracker connected and its scope version
 * is still `opts.scopeVersion`, the one the caller read before checking the
 * filter. Any binding save or removal since then raises the version, so a
 * filter checked against one tracker can't land on another, and a stale
 * "same filter, keep the sync position" decision can't keep a position
 * that belongs to a newer scope. On a mismatch, or a removal, this returns
 * null and writes nothing, never a binding that holds only a filter.
 */
export async function setIssueSourceScopeFilter(
  id: string,
  workspaceId: string,
  scopeFilter: string | undefined,
  opts: { resetSyncPosition: boolean; scopeVersion: number },
): Promise<IApplication | null> {
  const set: Record<string, unknown> = { updatedAt: new Date() }
  const unset: Record<string, ''> = {}
  if (scopeFilter) set['issueSource.scopeFilter'] = scopeFilter
  else unset['issueSource.scopeFilter'] = ''
  if (opts.resetSyncPosition) {
    set['issueSource.lastSyncedAt'] = null
    unset['issueSource.syncBookmark'] = ''
  }
  return Application.findOneAndUpdate(
    { _id: id, workspaceId, issueSource: { $exists: true }, ...scopeVersionFilter(opts.scopeVersion) },
    {
      $set: set,
      ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      $inc: { issueSourceScopeVersion: 1 },
    },
    { returnDocument: 'after', runValidators: true },
  )
}

/** Match an application whose scope version is still `scopeVersion`. A
 * missing field reads as 0, and Mongo's `null` matches a missing field. */
function scopeVersionFilter(scopeVersion: number): Record<string, unknown> {
  return scopeVersion === 0
    ? { issueSourceScopeVersion: { $in: [0, null] } }
    : { issueSourceScopeVersion: scopeVersion }
}

/** Advance the issue-source sync high-water mark after a page of
 * the sweep is fully enqueued. By id (the sweep enumerated the app itself,
 * cross-workspace) but guarded three ways: the binding must still exist (a
 * concurrent unbind can't resurrect a partial `issueSource` sub-doc), the
 * scope version must still be the one the sweep started with (an edit, or a
 * removal and re-add, since then means this position belongs to an old
 * scope), and the cursor only moves FORWARD — a slow/stale page can never
 * rewind a newer mark. Idempotent: re-applying the same or an older
 * `lastSyncedAt` is a no-op. */
export async function advanceIssueSourceSyncCursor(
  applicationId: string,
  lastSyncedAt: Date,
  scopeVersion: number,
): Promise<void> {
  await Application.updateOne(
    {
      _id: applicationId,
      'issueSource.connectionId': { $exists: true },
      ...scopeVersionFilter(scopeVersion),
      $or: [
        { 'issueSource.lastSyncedAt': null },
        { 'issueSource.lastSyncedAt': { $lt: lastSyncedAt } },
      ],
    },
    { $set: { 'issueSource.lastSyncedAt': lastSyncedAt, updatedAt: new Date() } },
  )
}

/** Move the saved sync time back to `lastSyncedAt` when it is later, so
 * the next listing starts no later than that. The only write that moves it
 * backward; guarded like the forward one. */
export async function lowerIssueSourceSyncCursor(
  applicationId: string,
  lastSyncedAt: Date,
  scopeVersion: number,
): Promise<void> {
  await Application.updateOne(
    {
      _id: applicationId,
      'issueSource.connectionId': { $exists: true },
      ...scopeVersionFilter(scopeVersion),
      'issueSource.lastSyncedAt': { $gt: lastSyncedAt },
    },
    { $set: { 'issueSource.lastSyncedAt': lastSyncedAt, updatedAt: new Date() } },
  )
}

/** Save, or clear with `null`, where an unfinished listing stopped
 * (`syncBookmark`). Guarded like the cursor, so a sweep that began before
 * an edit can't leave a bookmark into the old scope. */
export async function saveIssueSourceSyncBookmark(
  applicationId: string,
  scopeVersion: number,
  bookmark: { cursor: string; since?: Date | null; startedAt?: Date | null } | null,
): Promise<void> {
  await Application.updateOne(
    {
      _id: applicationId,
      'issueSource.connectionId': { $exists: true },
      ...scopeVersionFilter(scopeVersion),
    },
    bookmark === null
      ? { $unset: { 'issueSource.syncBookmark': '' }, $set: { updatedAt: new Date() } }
      : { $set: { 'issueSource.syncBookmark': bookmark, updatedAt: new Date() } },
  )
}

/** Record a label binding's mapped labels that no bound project has any
 * more, and their current names, after a sync. Guarded like the cursor, so
 * a sweep that began before an edit can't report on labels the admin has
 * since changed. */
export async function recordIssueSourceLabelCheck(
  applicationId: string,
  scopeVersion: number,
  missingLabelIds: string[],
  labelNames: Record<string, string>,
): Promise<void> {
  await Application.updateOne(
    {
      _id: applicationId,
      'issueSource.connectionId': { $exists: true },
      ...scopeVersionFilter(scopeVersion),
    },
    { $set: { 'issueSource.missingLabelIds': missingLabelIds, 'issueSource.labelNames': labelNames, updatedAt: new Date() } },
  )
}

/** Record how one binding's automatic sync ended: `null` after a
 * success clears the failure line, a key after a failure sets it with the
 * current time. Guarded like the cursor: the binding must still exist and
 * the scope version must still match, so a sweep that began before an edit
 * can't report on a scope it never read. A canceled sync calls neither. */
export async function recordIssueSourceSyncResult(
  applicationId: string,
  scopeVersion: number,
  error: IssueSyncErrorKey | null,
  subject?: string,
  /** For `rate_limited`: when sync starts again. Also saved as the
   * binding's `retryNotBefore`, so sweeps skip it until then. */
  retryAt?: Date,
): Promise<void> {
  await Application.updateOne(
    {
      _id: applicationId,
      'issueSource.connectionId': { $exists: true },
      ...scopeVersionFilter(scopeVersion),
    },
    error === null
      ? { $set: { 'issueSource.lastSyncError': null, 'issueSource.retryNotBefore': null, updatedAt: new Date() } }
      : {
          $set: {
            'issueSource.lastSyncError': {
              at: new Date(), messageKey: error, ...(subject ? { subject } : {}), ...(retryAt ? { retryAt } : {}),
            },
            ...(retryAt ? { 'issueSource.retryNotBefore': retryAt } : {}),
            updatedAt: new Date(),
          },
        },
  )
}

// ── Reference-doc extraction state ───────────────────────────────────
// Helpers the candidate-proposer transport calls to read the ref
// doc's text + filename, drive the per-doc extractionStatus state
// machine, and persist the post-extraction backgroundContext +
// proposer version metadata. Atomic positional-update Mongo ops
// (`$set` with the `referenceDocs.$` positional selector) so
// concurrent ref-doc-pull during extraction can't lose the status
// transition AND a partial subdoc shape can't slip through.

import type {
  IReferenceDoc,
  IReferenceDocReadProgress,
  ReferenceDocExtractionStatus,
  ExtractionFailureKind,
} from '@server/db/models/Application.js'

/** Shape returned by `findReferenceDoc`. The transport needs the
 * doc's text + filename to call the proposer; we also surface the
 * full subdoc so future fields (extraction status, prior background)
 * are visible without another round trip. */
export interface FoundReferenceDoc {
  workspaceId: string
  applicationId: string
  doc: IReferenceDoc
  /** The DOCUMENT's allowed kinds of test. Carried here
   * so the proposer transport does not need a second read. Absent means
   * the product default, every kind — resolved as
   * `?? DEFAULT_PROPOSER_INTENTS` at the transport. */
  proposerIntents?: TestIntent[]
}

/** Look up a single reference-doc subdoc by (applicationId, docId).
 * Returns null when either the application or the doc doesn't
 * exist — the transport treats both as terminal (`dead` row, no
 * retry) since there's no recovery from a ref-doc that was deleted
 * between enqueue and dispatch.
 *
 * Note: this is called by the outbox transport, which doesn't know
 * the workspaceId at dispatch time (the outbox row carries it; the
 * lookup is by app+doc). We project the workspaceId back out so the
 * transport can populate it on candidate writes. */
export async function findReferenceDoc(
  applicationId: string,
  referenceDocId: string,
): Promise<FoundReferenceDoc | null> {
  const app = await Application.findOne(
    { _id: applicationId, 'referenceDocs.id': referenceDocId },
    { workspaceId: 1, 'referenceDocs.$': 1 },
  ).lean<{
    _id: string
    workspaceId: string
    referenceDocs?: IReferenceDoc[]
  } | null>()
  if (!app) return null
  const doc = app.referenceDocs?.[0]
  if (!doc) return null
  return {
    workspaceId: app.workspaceId,
    applicationId,
    doc,
    // The per-DOCUMENT kinds (or absent → the transport applies the
    // default, `DEFAULT_PROPOSER_INTENTS`). Replaces the old app-level read.
    // Length, not truthiness: a (bad) stored `[]` is truthy and would
    // forward as "no restriction", bypassing the default — treat it as
    // absent.
    ...(doc.proposerIntents?.length ? { proposerIntents: doc.proposerIntents } : {}),
  }
}

/** Look up a single link-sourced reference doc by its normalized
 * `sourceUrl`. Backs the duplicate-URL guard on the add-link
 * route: identity is the operator's original pasted URL, normalized
 * (host + trailing slash, case-insensitive) by the route before it
 * reaches here. Only `origin === 'link'` docs carry a `sourceUrl`, so
 * the `$elemMatch` also constrains on origin to avoid matching an
 * upload that somehow shares the string. Returns the matched subdoc,
 * or null when no link doc with that URL is saved on the app. */
export async function findReferenceDocBySourceUrl(
  applicationId: string,
  normalizedUrl: string,
): Promise<IReferenceDoc | null> {
  const app = await Application.findOne(
    {
      _id: applicationId,
      referenceDocs: { $elemMatch: { origin: 'link', sourceUrl: normalizedUrl } },
    },
    { 'referenceDocs.$': 1 },
  ).lean<{ referenceDocs?: IReferenceDoc[] } | null>()
  return app?.referenceDocs?.[0] ?? null
}

/** Outcome of `updateReferenceDocContent` (Refresh). Mirrors
 * `PushReferenceDocResult`'s cap discriminators so the route can
 * surface the precise binding constraint; adds `suggestionsStale` on
 * the ok path so the route knows whether the refreshed content
 * changed (drives the "content changed — re-propose" nudge). */
export type UpdateReferenceDocContentResult =
  | { kind: 'ok'; suggestionsStale: boolean }
  | { kind: 'text-cap-exceeded' }
  | { kind: 'file-cap-exceeded' }
  | { kind: 'not-found' }

/** Replace a link doc's saved snapshot with a freshly-fetched one
 * (the Refresh action). Only called AFTER a successful fetch +
 * extract — a failed Refresh never reaches here, so the prior
 * snapshot survives untouched.
 *
 * Three behaviors the route relies on:
 *
 *   1. **Stale-suggestions flag.** Compares the new `contentHash`
 *      against the one already stored on the doc (the doc carries a
 *      SHA-256 of its extracted text; we reuse it, not a new hash).
 *      When they differ the content changed, so the doc's existing
 *      candidate suggestions no longer match — set `suggestionsStale
 *      = true`. When they match, the field is left exactly as it was
 *      (a no-change Refresh must not clear a nudge from an earlier
 *      still-unaddressed change; only a proposer run clears it).
 *
 *   2. **Cap re-validation against the delta.** A refreshed doc that
 *      grew must not bust the per-app extracted-text (500 KB) or
 *      original-size (25 MB) aggregate caps. We validate the caps
 *      against `new − old` for THIS doc, and fold the same delta
 *      into the update filter via `$expr` so a concurrent upload
 *      can't slip the app over a cap between our read and write.
 *
 *   3. **Atomic positional write.** Mirrors the `referenceDocs.$`
 *      positional pattern the extraction-status helpers use.
 *
 * Written through this single helper — the Refresh route never
 * hand-assembles the update (one-builder-per-entity discipline). */
export async function updateReferenceDocContent(
  applicationId: string,
  workspaceId: string,
  referenceDocId: string,
  input: {
    text: string
    sizeBytes: number
    originalSizeBytes: number
    mimeType: string
    extractorVersion: string
    contentHash: string
    fetchedAt: Date
  },
  totalTextCapBytes: number,
  totalOriginalCapBytes: number,
): Promise<UpdateReferenceDocContentResult> {
  // Read the current snapshot's sizes + hash so we can compute the
  // per-doc delta and the changed/unchanged decision. Project the
  // whole array's sizes for the aggregate totals plus the target
  // doc's own fields.
  const existing = await Application.findOne(
    { _id: applicationId, workspaceId, 'referenceDocs.id': referenceDocId },
    { referenceDocs: 1 },
  ).lean<{ referenceDocs?: IReferenceDoc[] } | null>()
  if (!existing?.referenceDocs) return { kind: 'not-found' }
  const oldDoc = existing.referenceDocs.find(d => d.id === referenceDocId)
  if (!oldDoc) return { kind: 'not-found' }

  const existingTextTotal = existing.referenceDocs.reduce((s, d) => s + d.sizeBytes, 0)
  const existingOriginalTotal = existing.referenceDocs.reduce((s, d) => s + countedOriginalBytes(d), 0)
  const newTextTotal = existingTextTotal - oldDoc.sizeBytes + input.sizeBytes
  // Only a link is refreshed, and a link counts its whole size.
  const newOriginalTotal =
    existingOriginalTotal - countedOriginalBytes(oldDoc) + input.originalSizeBytes
  // File cap first — the user-visible MB-scale bound, same ordering
  // `pushReferenceDoc` uses so the surfaced reason is the intuitive one.
  if (newOriginalTotal > totalOriginalCapBytes) return { kind: 'file-cap-exceeded' }
  if (newTextTotal > totalTextCapBytes) return { kind: 'text-cap-exceeded' }

  const changed = oldDoc.contentHash !== input.contentHash

  const set: Record<string, unknown> = {
    'referenceDocs.$.text': input.text,
    'referenceDocs.$.sizeBytes': input.sizeBytes,
    'referenceDocs.$.originalSizeBytes': input.originalSizeBytes,
    'referenceDocs.$.mimeType': input.mimeType,
    'referenceDocs.$.extractorVersion': input.extractorVersion,
    'referenceDocs.$.contentHash': input.contentHash,
    'referenceDocs.$.fetchedAt': input.fetchedAt,
    updatedAt: new Date(),
  }
  // Only RAISE the stale flag on a real change. A no-change Refresh
  // leaves the field alone so an earlier, still-unaddressed change's
  // nudge isn't silently cleared (only a proposer run clears it).
  if (changed) {
    set['referenceDocs.$.suggestionsStale'] = true
    // Name the cause. Two things raise this flag now, and the nudge
    // reads differently for each.
    set['referenceDocs.$.staleReason'] = 'content'
  }
  // A person confirmed the requirements of the old text, not this one.
  // The next read finds them again and they wait for a fresh review.
  const unset: Record<string, ''> = changed ? { 'referenceDocs.$.partsConfirmedAt': '' } : {}

  const updated = await Application.findOneAndUpdate(
    {
      _id: applicationId,
      workspaceId,
      'referenceDocs.id': referenceDocId,
      // Atomic backstop against a concurrent upload growing the app's
      // totals between our read and this write. Delta = whole-array
      // sum minus THIS doc's old size plus its new size.
      $expr: {
        $and: [
          {
            $lte: [
              {
                $add: [
                  {
                    $subtract: [
                      { $sum: { $ifNull: ['$referenceDocs.sizeBytes', []] } },
                      oldDoc.sizeBytes,
                    ],
                  },
                  input.sizeBytes,
                ],
              },
              totalTextCapBytes,
            ],
          },
          {
            $lte: [
              {
                $add: [
                  {
                    $subtract: [
                      COUNTED_ORIGINAL_BYTES,
                      oldDoc.originalSizeBytes,
                    ],
                  },
                  input.originalSizeBytes,
                ],
              },
              totalOriginalCapBytes,
            ],
          },
        ],
      },
    },
    changed ? { $set: set, $unset: unset } : { $set: set },
    { returnDocument: 'after' },
  ).lean<IApplication | null>()

  if (updated) return { kind: 'ok', suggestionsStale: changed }
  // The guarded write didn't match despite the JS pre-check passing —
  // a concurrent upload grew the app over a cap (or the doc was just
  // deleted). Re-read to disambiguate not-found from cap-exceeded.
  const stillThere = await Application.findOne(
    { _id: applicationId, workspaceId, 'referenceDocs.id': referenceDocId },
    { _id: 1 },
  ).lean<{ _id: string } | null>()
  if (!stillThere) return { kind: 'not-found' }
  return { kind: 'file-cap-exceeded' }
}

/** Flip the ref doc's `extractionStatus` to a new value. Used by
 * the transport for `pending → extracting` and (on error) `→
 * retrying` or `→ failed`. The `done` transition is handled by
 * `markReferenceDocExtracted` which also persists the
 * backgroundContext + proposer version + extractedAt timestamp.
 *
 * Clears `extractionFailureReason` on any NON-`failed` transition
 * so a doc that previously failed and is now retrying doesn't
 * carry stale failure text into the new attempt. The failed →
 * pending → extracting → done happy path therefore looks like:
 *
 *   failed (with reason)
 *     → pending  (reason cleared)
 *     → extracting (still clear)
 *     → done (still clear)
 */
export async function setReferenceDocExtractionStatus(
  applicationId: string,
  referenceDocId: string,
  status: ReferenceDocExtractionStatus,
  opts: {
    failureReason?: string
    /** With `retrying` or `failed`: why, as the kind the screen words. */
    failureKind?: ExtractionFailureKind
    /** With `retrying`: when the next try starts. */
    retryAt?: Date
    /** With `failed`: how many tries were made. */
    tries?: number
  } = {},
): Promise<void> {
  const set: Record<string, unknown> = {
    'referenceDocs.$.extractionStatus': status,
    updatedAt: new Date(),
  }
  const unset: Record<string, unknown> = {}
  // Each field is set or unset one at a time: a field left off both
  // lists keeps a stale value from an earlier read.
  const failing = status === 'failed' || status === 'retrying'
  if (failing && opts.failureReason !== undefined) {
    // Stamp the reason. Cap at 500 chars so a giant stack trace doesn't
    // bloat the app doc. Same cap the outbox primitive applies to its
    // own failureReason field. Server-side only; the screen words the kind.
    set['referenceDocs.$.extractionFailureReason'] = opts.failureReason.slice(0, 500)
  } else if (!failing) {
    // Any other transition clears stale failure text so the
    // operator-visible state isn't "extracting + the last failure
    // reason is still attached." `$unset` is a no-op when the field
    // isn't present.
    unset['referenceDocs.$.extractionFailureReason'] = 1
  }
  if (failing && opts.failureKind) set['referenceDocs.$.extractionFailureKind'] = opts.failureKind
  else unset['referenceDocs.$.extractionFailureKind'] = 1
  if (status === 'retrying' && opts.retryAt) set['referenceDocs.$.extractionRetryAt'] = opts.retryAt
  else unset['referenceDocs.$.extractionRetryAt'] = 1
  if (status === 'failed' && opts.tries !== undefined) set['referenceDocs.$.extractionTries'] = opts.tries
  else unset['referenceDocs.$.extractionTries'] = 1
  const update: Record<string, unknown> = { $set: set }
  if (Object.keys(unset).length > 0) update.$unset = unset
  await Application.updateOne(
    { _id: applicationId, 'referenceDocs.id': referenceDocId },
    update,
  )
}

/** Save where a read in rounds has got to (see
 * `IReferenceDocReadProgress`). Replaces the whole record. */
export async function saveReferenceDocReadProgress(
  applicationId: string,
  referenceDocId: string,
  progress: IReferenceDocReadProgress,
): Promise<void> {
  await Application.updateOne(
    { _id: applicationId, 'referenceDocs.id': referenceDocId },
    { $set: { 'referenceDocs.$.readProgress': progress, updatedAt: new Date() } },
  )
}

/** Forget a read's progress, so the next read starts from the first part.
 * A plain re-read does this; "Read the rest" does not. */
export async function clearReferenceDocReadProgress(
  applicationId: string,
  referenceDocId: string,
): Promise<void> {
  await Application.updateOne(
    { _id: applicationId, 'referenceDocs.id': referenceDocId },
    { $unset: { 'referenceDocs.$.readProgress': 1 } },
  )
}

/** Persist the proposer's per-doc output back onto the subdoc — the
 * `backgroundContext` summary and the version/timestamp metadata —
 * and flip `extractionStatus` to `done`. Clears any
 * `extractionFailureReason` from a prior failed attempt. */
export async function markReferenceDocExtracted(
  applicationId: string,
  referenceDocId: string,
  input: {
    backgroundContext?: string
    proposerVersion: string
    /** How many suggestions this read discarded for having a kind the
     * application does not allow. Omit when no filter was in
     * force; pass 0 when one was and nothing was discarded, so the
     * difference between "not filtered" and "filtered, none dropped"
     * survives. */
    skippedByKindCount?: number
    /** What the proposer thinks the document counts as. Omit when the
     * read gave no usable suggestion; any earlier suggestion is then
     * removed, so the screen never shows a reason this read did not
     * give. The user's own choice (`kind`) is never touched here. */
    suggestedKind?: DocumentKind
    /** One-line reason for `suggestedKind`. Ignored without a kind; cut
     * to `SUGGESTED_KIND_REASON_MAX` characters. */
    suggestedKindReason?: string
  },
): Promise<void> {
  const set: Record<string, unknown> = {
    'referenceDocs.$.extractionStatus': 'done' as ReferenceDocExtractionStatus,
    'referenceDocs.$.proposerVersion': input.proposerVersion,
    'referenceDocs.$.extractedAt': new Date(),
    // Proposer completion means this doc's suggestions are fresh
    // against its saved content again — clear the "content changed —
    // re-propose" nudge a prior Refresh may have raised. No-op
    // for upload docs, which never set the flag.
    'referenceDocs.$.suggestionsStale': false,
    updatedAt: new Date(),
  }
  if (input.backgroundContext !== undefined) {
    set['referenceDocs.$.backgroundContext'] = input.backgroundContext
  }
  if (input.skippedByKindCount !== undefined) {
    set['referenceDocs.$.skippedByKindCount'] = input.skippedByKindCount
  }
  const unset: Record<string, unknown> = {
    // The read is finished; a later read starts from the first part.
    'referenceDocs.$.readProgress': 1,
    'referenceDocs.$.extractionFailureReason': 1,
    'referenceDocs.$.extractionFailureKind': 1,
    'referenceDocs.$.extractionRetryAt': 1,
    'referenceDocs.$.extractionTries': 1,
    // The reason goes with the flag. A doc that has just been
    // re-read is not stale for ANY cause, and leaving the reason behind
    // would have the next nudge explain a staleness that no longer
    // exists.
    'referenceDocs.$.staleReason': 1,
  }
  if (input.skippedByKindCount === undefined) {
    // No filter in force: drop any count a previous filtered read left,
    // rather than letting a stale number describe this one.
    unset['referenceDocs.$.skippedByKindCount'] = 1
  }
  // The suggestion belongs to the read that made it. A new read replaces
  // it, or removes it when this read had none. The reason only ever
  // travels with a kind.
  const suggestedKind = isDocumentKind(input.suggestedKind) ? input.suggestedKind : undefined
  const reason = suggestedKind ? input.suggestedKindReason?.trim().slice(0, SUGGESTED_KIND_REASON_MAX) : undefined
  if (suggestedKind) {
    set['referenceDocs.$.suggestedKind'] = suggestedKind
  } else {
    unset['referenceDocs.$.suggestedKind'] = 1
  }
  if (reason) {
    set['referenceDocs.$.suggestedKindReason'] = reason
  } else {
    unset['referenceDocs.$.suggestedKindReason'] = 1
  }
  await Application.updateOne(
    { _id: applicationId, 'referenceDocs.id': referenceDocId },
    { $set: set, $unset: unset },
  )
}

/** Set or clear the per-document allowed kinds of test.
 *
 * `intents === null` clears the override — the document reverts to the
 * product default (`DEFAULT_PROPOSER_INTENTS`); a non-empty array stores the override
 * verbatim (the route validates it and refuses an empty array).
 *
 * When the document has already been read (`extractionStatus === 'done'`)
 * the change marks THAT document out of date (`staleReason: 'settings'`),
 * so the existing per-doc nudge invites a re-propose — the same machinery
 * a link-content change uses, scoped to one doc. A not-yet-read document
 * has no suggestions to update, so it is not nudged. Deliberately does
 * NOT re-read: reading is real LLM spend, invited by the nudge, never
 * triggered by a settings change.
 *
 * A document of existing tests has no kinds to choose: its read proposes
 * each test as it is. Storing some would change nothing but the nudge, and
 * the read it invites is paid for nothing. So it is refused here, the one
 * place that raises the nudge for settings, and nothing is written.
 *
 * Uses the positional `$` (the query matches one doc by id), the same
 * shape as `updateReferenceDocContent`'s per-doc stale write. Replaces the
 * earlier app-wide `markAllReferenceDocsStaleForSettings` — the choice
 * moved off the application onto each document. */
export async function setReferenceDocProposerIntents(
  applicationId: string,
  workspaceId: string,
  referenceDocId: string,
  intents: TestIntent[] | null,
): Promise<{ kind: 'ok' } | { kind: 'not-found' } | { kind: 'existing-tests' }> {
  const existing = await Application.findOne(
    { _id: applicationId, workspaceId, 'referenceDocs.id': referenceDocId },
    { 'referenceDocs.$': 1 },
  ).lean<{ referenceDocs?: IReferenceDoc[] } | null>()
  const oldDoc = existing?.referenceDocs?.[0]
  if (!oldDoc) return { kind: 'not-found' }
  if (oldDoc.contents === 'existing-tests') return { kind: 'existing-tests' }

  // No-op guard: if the effective kinds don't change, write nothing and
  // raise no nudge. The UI guards this too, but a direct API caller
  // shouldn't get a "Re-propose" nudge for a selection that didn't move.
  const current = oldDoc.proposerIntents ?? []
  const requested = intents ?? []
  const sameKinds =
    current.length === requested.length && requested.every(k => current.includes(k))
  if (sameKinds) return { kind: 'ok' }

  const set: Record<string, unknown> = { updatedAt: new Date() }
  const unset: Record<string, unknown> = {}
  if (intents === null) {
    unset['referenceDocs.$.proposerIntents'] = 1
  } else {
    set['referenceDocs.$.proposerIntents'] = intents
  }
  // Only an already-read doc has suggestions the change could invalidate.
  if (oldDoc.extractionStatus === 'done') {
    set['referenceDocs.$.suggestionsStale'] = true
    set['referenceDocs.$.staleReason'] = 'settings'
  }

  const update: Record<string, unknown> = { $set: set }
  if (Object.keys(unset).length > 0) update.$unset = unset

  const res = await Application.updateOne(
    { _id: applicationId, workspaceId, 'referenceDocs.id': referenceDocId },
    update,
  )
  return res.matchedCount > 0 ? { kind: 'ok' } : { kind: 'not-found' }
}

/** Save what the user says a document counts as.
 *
 * Always writes, even when the value equals the current suggestion:
 * clicking the suggested option is how a user confirms it, and that
 * click has to turn "Suggested by OttoTester" into "You chose this."
 *
 * Touches nothing else on the document. The kind only decides where
 * the document's parts are counted, so it does not re-read the
 * document, raise the out-of-date nudge, or change its test ideas. */
export async function setReferenceDocKind(
  applicationId: string,
  workspaceId: string,
  referenceDocId: string,
  kind: DocumentKind,
): Promise<{ kind: 'ok' } | { kind: 'not-found' }> {
  const res = await Application.updateOne(
    { _id: applicationId, workspaceId, 'referenceDocs.id': referenceDocId },
    { $set: { 'referenceDocs.$.kind': kind, updatedAt: new Date() } },
  )
  return res.matchedCount > 0 ? { kind: 'ok' } : { kind: 'not-found' }
}

/** How `saveReferenceDocParts` treats a saved part the given parts do
 * not match. `{ keepPartIds }` is a re-read: keep the listed parts (a
 * surviving proposed test still points at them) and mark them "No longer
 * in the document"; remove the rest. `'keep-all'` is the boot pass, which only
 * ever adds parts. */
export type SavePartsMode = { keepPartIds: ReadonlySet<string> } | 'keep-all'

/** One part to save: its title, where it came from, and, for a part
 * from the document's structure, the key that identifies it there. */
export interface PartToSave {
  title: string
  origin: PartOrigin
  sourceKey?: string
  /** The passage the part rests on, checked to be in the text. */
  quote?: string
}

/** What `saveReferenceDocParts` did. `text-changed` means the document's
 * text is no longer the text the read worked from, so nothing was saved:
 * the caller retries on the new text rather than pinning parts to it. */
export type SavePartsResult =
  | { kind: 'saved'; parts: IReferenceDocPart[] }
  | { kind: 'not-found' }
  | { kind: 'text-changed' }

/** Save a document's parts and return them as saved. The one place parts
 * are matched and given ids:
 *
 *   - a title is cut to `PART_TITLE_MAX`; a blank one is skipped
 *   - two parts with the same `sourceKey`, or with no key and titles that
 *     normalize the same, are one part
 *   - a part with a `sourceKey` keeps the id of the saved part with that
 *     key, and takes its title from the document
 *   - otherwise it may match a saved part by `normalizePartTitle`, but
 *     only when one of the two has no key: two parts the document tells
 *     apart are never merged by title. That covers a model split and a
 *     part saved before keys existed. A title match keeps the saved
 *     part's title, key and origin
 *   - a matched part keeps its id and loses its "no longer in the
 *     document" mark; an unmatched one gets a new id
 *   - a saved part nothing matched is handled per `mode`
 *
 * With `textHash`, the save happens only while the document's
 * `contentHash` still equals it, and records it as `partsContentHash`, so
 * later reads of the same text reuse these parts. Without it (the boot
 * pass), there is no check and nothing is recorded.
 *
 * Writes the field even when the list is empty, so a document that was
 * read and has no parts is told apart from one never given parts. Re-reads
 * of one document run one at a time (one outbox row per document), so the
 * read-then-write here does not race another proposer write. */
export async function saveReferenceDocParts(
  applicationId: string,
  referenceDocId: string,
  parts: readonly PartToSave[],
  mode: SavePartsMode,
  options: { textHash?: string } = {},
): Promise<SavePartsResult> {
  const { textHash } = options
  const docFilter = {
    _id: applicationId,
    referenceDocs: { $elemMatch: textHash !== undefined ? { id: referenceDocId, contentHash: textHash } : { id: referenceDocId } },
  }
  const found = await Application.findOne(docFilter, { 'referenceDocs.$': 1 })
    .lean<{ referenceDocs?: IReferenceDoc[] } | null>()
  const doc = found?.referenceDocs?.[0]
  if (!doc) return await missingOrChanged(applicationId, referenceDocId, textHash)

  const saved = doc.parts ?? []
  const savedByKey = new Map(saved.filter(p => p.sourceKey).map(p => [p.sourceKey!, p]))
  const savedByTitle = new Map<string, IReferenceDocPart>()
  for (const p of saved) {
    const key = normalizePartTitle(p.title)
    if (!savedByTitle.has(key)) savedByTitle.set(key, p)
  }
  const claimed = new Set<string>()
  const seen = new Set<string>()
  const next: IReferenceDocPart[] = []
  for (const part of parts) {
    const title = part.title.trim().slice(0, PART_TITLE_MAX).trim()
    const titleKey = normalizePartTitle(title)
    if (!titleKey) continue
    const identity = part.sourceKey ? `key:${part.sourceKey}` : `title:${titleKey}`
    if (seen.has(identity)) continue
    seen.add(identity)
    let match = part.sourceKey ? savedByKey.get(part.sourceKey) : undefined
    if (!match) {
      const byTitle = savedByTitle.get(titleKey)
      if (byTitle && (!part.sourceKey || !byTitle.sourceKey)) match = byTitle
    }
    if (match && claimed.has(match.id)) match = undefined
    if (match) claimed.add(match.id)
    // A returned part is in the document, so it carries no missing mark.
    if (match && !part.sourceKey) {
      // Matched by title from a part with no key (a model split, or the
      // boot pass): the saved part keeps its title, key and origin. An old
      // part with no recorded origin takes this one.
      // A person's untick (`excluded`) is kept too. The quote is this
      // read's: it is the evidence for the text as it is now.
      const { missingFromSourceAt: _cleared, ...kept } = match
      next.push({ ...kept, origin: match.origin ?? part.origin, ...(part.quote ? { quote: part.quote } : {}) })
    } else {
      next.push({
        id: match?.id ?? randomUUID(),
        title,
        origin: part.origin,
        ...(part.sourceKey ? { sourceKey: part.sourceKey } : {}),
        ...(part.quote ? { quote: part.quote } : {}),
        ...(match?.excluded ? { excluded: true } : {}),
      })
    }
  }
  const now = new Date()
  for (const part of saved) {
    if (claimed.has(part.id)) continue
    if (mode === 'keep-all') {
      next.push(part)
    } else if (mode.keepPartIds.has(part.id)) {
      // Keep an earlier mark: the date says when it first went missing.
      next.push({ ...part, missingFromSourceAt: part.missingFromSourceAt ?? now })
    }
  }

  const set: Record<string, unknown> = { 'referenceDocs.$.parts': next, updatedAt: now }
  const update: Record<string, unknown> = { $set: set }
  if (textHash !== undefined) {
    set['referenceDocs.$.partsContentHash'] = textHash
    // A new list for this text needs a person's review before it counts.
    update.$unset = { 'referenceDocs.$.partsConfirmedAt': 1 }
  }
  const res = await Application.updateOne(docFilter, update)
  // The text changed (or the document went) between the read and the write.
  if (res.matchedCount === 0) return await missingOrChanged(applicationId, referenceDocId, textHash)
  return { kind: 'saved', parts: next }
}

/** What `confirmReferenceDocParts` did. */
export type ConfirmPartsResult =
  | { kind: 'confirmed'; excludedPartIds: string[] }
  | { kind: 'not-found' }
  | { kind: 'text-changed' }

/** A person confirms a document's parts: the ones in `keptPartIds` count,
 * the other parts still in the document are marked `excluded`, and the
 * document is stamped `partsConfirmedAt`. Only parts still in the
 * document with a quote can be kept; an id that is not one is ignored.
 * Parts no longer in the document are left as they are: they never count.
 *
 * Saved only while the parts are still those of the reviewed text: the
 * write is conditional on `partsContentHash` equalling `reviewedTextHash`,
 * so a review of an older list cannot confirm a newer one. Returns the
 * excluded ids, so the caller can archive their proposed tests.
 *
 * `kind`, when given, is what the person said the document is in the same
 * review. It is saved in the same conditional write, so a refused confirm
 * leaves the type as it was too. */
export async function confirmReferenceDocParts(
  applicationId: string,
  referenceDocId: string,
  keptPartIds: readonly string[],
  reviewedTextHash: string,
  kind?: DocumentKind,
): Promise<ConfirmPartsResult> {
  const filter = {
    _id: applicationId,
    // Both: the list was found from the reviewed text, and the document
    // still holds that text. A refresh changes `contentHash` before any
    // read replaces the list.
    referenceDocs: { $elemMatch: { id: referenceDocId, partsContentHash: reviewedTextHash, contentHash: reviewedTextHash } },
  }
  const found = await Application.findOne(filter, { 'referenceDocs.$': 1 })
    .lean<{ referenceDocs?: IReferenceDoc[] } | null>()
  const doc = found?.referenceDocs?.[0]
  if (!doc) {
    const exists = await Application.exists({ _id: applicationId, 'referenceDocs.id': referenceDocId })
    return exists ? { kind: 'text-changed' } : { kind: 'not-found' }
  }
  const keep = new Set(keptPartIds)
  const excludedPartIds: string[] = []
  const parts = (doc.parts ?? []).map(p => {
    if (p.missingFromSourceAt) return p
    const kept = keep.has(p.id) && Boolean(p.quote)
    if (!kept) excludedPartIds.push(p.id)
    const { excluded: _old, ...rest } = p
    return kept ? rest : { ...rest, excluded: true }
  })
  const now = new Date()
  const res = await Application.updateOne(filter, {
    $set: {
      'referenceDocs.$.parts': parts,
      'referenceDocs.$.partsConfirmedAt': now,
      ...(kind ? { 'referenceDocs.$.kind': kind } : {}),
      updatedAt: now,
    },
  })
  if (res.matchedCount === 0) return { kind: 'text-changed' }
  return { kind: 'confirmed', excludedPartIds }
}

/** Whether a document's text is still the text a read started from.
 * A read that reuses saved parts writes no parts, so it calls this before
 * saving its proposed tests, the same guard `saveReferenceDocParts` puts
 * on the other reads. */
export async function checkReferenceDocText(
  applicationId: string,
  referenceDocId: string,
  textHash: string,
): Promise<'current' | 'text-changed' | 'not-found'> {
  const current = await Application.exists({
    _id: applicationId,
    referenceDocs: { $elemMatch: { id: referenceDocId, contentHash: textHash } },
  })
  if (current) return 'current'
  return (await missingOrChanged(applicationId, referenceDocId, textHash)).kind
}

/** Why a parts save found no document: it was deleted, or (with a text
 * hash) its text changed since the read began. */
async function missingOrChanged(
  applicationId: string,
  referenceDocId: string,
  textHash: string | undefined,
): Promise<{ kind: 'not-found' } | { kind: 'text-changed' }> {
  if (textHash === undefined) return { kind: 'not-found' }
  const exists = await Application.exists({ _id: applicationId, 'referenceDocs.id': referenceDocId })
  return exists ? { kind: 'text-changed' } : { kind: 'not-found' }
}

/** Every reference document, with what the boot pass that builds parts
 * needs to decide whether to touch it. Streams by application. */
export async function* iterateReferenceDocsForParts(): AsyncIterable<{
  applicationId: string
  referenceDocId: string
  filename: string
  hasParts: boolean
}> {
  const cursor = Application.find(
    { 'referenceDocs.0': { $exists: true } },
    { 'referenceDocs.id': 1, 'referenceDocs.filename': 1, 'referenceDocs.parts.id': 1 },
  )
    .lean<{
      _id: string
      referenceDocs?: Array<{ id: string; filename: string; parts?: unknown[] }>
    }>()
    .cursor()
  for await (const app of cursor) {
    for (const d of app.referenceDocs ?? []) {
      yield {
        applicationId: app._id,
        referenceDocId: d.id,
        filename: d.filename,
        hasParts: Array.isArray(d.parts),
      }
    }
  }
}

/** Yield every (workspaceId, applicationId, referenceDocId) tuple
 * where the ref doc lacks an `extractionStatus === 'done'` /
 * `'failed'` marker — used by the boot-time backfill to enqueue
 * proposer jobs for pre-3A reference docs. Streams via a cursor
 * (workspace cascades + future big-data installs make a load-all
 * approach risky); the backfill processes one tuple at a time and
 * gives the outbox dedup index the final say on what actually
 * enqueues. */
export async function* iterateReferenceDocsNeedingExtraction(): AsyncIterable<{
  workspaceId: string
  applicationId: string
  referenceDocId: string
}> {
  const cursor = Application.find(
    {
      // Doc has at least one referenceDoc whose extractionStatus is
      // missing OR is in a non-terminal pending/extracting state
      // (the dispatcher will pick up the in-flight ones via lease
      // expiry, but enqueuing again is harmless — the partial dedup
      // index on the outbox blocks duplicates).
      referenceDocs: {
        $elemMatch: {
          extractionStatus: { $nin: ['done', 'failed'] },
        },
      },
    },
    { workspaceId: 1, 'referenceDocs.id': 1, 'referenceDocs.extractionStatus': 1 },
  )
    .lean<{
      _id: string
      workspaceId: string
      referenceDocs?: Array<{ id: string; extractionStatus?: string }>
    }>()
    .cursor()

  for await (const app of cursor) {
    const docs = app.referenceDocs ?? []
    for (const d of docs) {
      // Match the same filter the find above used — defense-in-depth
      // for the case where the cursor's projection oddity returns
      // some terminal-status docs.
      if (d.extractionStatus === 'done' || d.extractionStatus === 'failed') continue
      yield { workspaceId: app.workspaceId, applicationId: app._id, referenceDocId: d.id }
    }
  }
}

/** Patch shape accepted by `promoteAppContextFields`. Type-level
 * whitelist of the three app-context string fields the scanner
 * produces — accepting `Record<string, unknown>` would let unrelated
 * fields slip through without runValidators catching them. */
export interface AppContextFieldsPatch {
  applicationSummary?: string
  applicationDomain?: string
  applicationUsageContext?: string
}

/** Promote scan-derived app-context fields onto an Application by id,
 * WITHOUT a workspace scope. Caller (`applicationContextPromote.ts`)
 * already trusts the `variantId → applicationId` chain (workspace-
 * scoped at the call site) and only needs to apply the narrow
 * three-field patch keyed by `_id`. Always stamps `updatedAt`.
 * Skipping `runValidators` mirrors the original promote helper's
 * behavior — the patch shape is constrained at the type level
 * (`AppContextFieldsPatch`), so re-validating the entire (possibly
 * large) Application document on every promote would be wasted work.
 * Returns the matched-count contract of `updateOne`; callers that
 * need the post-update doc should re-read. */
export async function promoteAppContextFields(
  id: string,
  patch: AppContextFieldsPatch,
): Promise<{ matchedCount: number; modifiedCount: number }> {
  const res = await Application.updateOne(
    { _id: id },
    { $set: { ...patch, updatedAt: new Date() } },
  )
  return { matchedCount: res.matchedCount, modifiedCount: res.modifiedCount }
}

// ── Deletes ────────────────────────────────────────────────────────────

/** Delete a single application scoped to a workspace. Returns the
 * deleted document or `null` when not found. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IApplication | null> {
  return Application.findOneAndDelete({ _id: id, workspaceId })
}
