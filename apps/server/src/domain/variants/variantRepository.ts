/**
 * variantRepository — centralized access point for the `Variant`
 * Mongoose model.
 *
 * Consolidates the previously-scattered direct accesses to `Variant` from
 * routes (CRUD), the schedule dispatcher (full-doc lookup at run setup),
 * the orchestrator (narrow projection for workspace + scan + Agent
 * Prompt), the planner / scanner agents (type imports for `IScanResult`),
 * the variant-scoped hints route (existence check), and the start-run
 * middleware (`workspaceId` projection). No other `domain/`,
 * `application/`, `infrastructure/`, or `routes/` module reads or
 * writes the `Variant` model directly — every read/write goes through
 * one of the functions exported here.
 *
 * The auth-binding helpers (`findAuthBindingById*`, `setAuthBindingById`,
 * `listAllForAuthBindingMigration`, `VariantAuthBindingRow`) were
 * removed along with the deleted `Variant.loginFixtureBinding`
 * field — the per-credential surface is now canonical.
 *
 * One documented exception: `db/scoped.ts` (the workspace-scoped model
 * registry that drives the workspace cascade) imports `Variant`
 * directly via a relative path. That module is internal `db/` plumbing
 * — it builds the cascade list — and is not a domain consumer in the
 * layered-architecture sense. The same exception holds for the other
 * scoped models that were consolidated earlier.
 *
 * Mirrors the shape established by `domain/systemFixtures/fixtureRepository.ts`
 * and `domain/testSuites/suiteRepository.ts`: module-level functions, no
 * class wrapper, `lean<T>()` projections where callers don't need a full
 * Mongoose document. A rescan saves its result through `saveScanResult`,
 * and its state through the scan job functions below.
 */

import {
  Variant,
  type IVariant,
  type IVariantPage,
  type IVariantBrowser,
  type IVariantNotificationOverride,
  type VariantStatus,
  type IScanResult,
  type IScanJob,
} from '@server/db/models/Variant.js'
import { assertPlainFields } from '@server/db/scoped.js'

export type {
  IVariant,
  IVariantPage,
  IVariantBrowser,
  IVariantNotificationOverride,
  VariantStatus,
  IScanResult,
  IScanJob,
}

/** The variant fields only the server writes. A create or update that
 * sends one is refused, here and at the route: a caller who could write
 * `scanJob` could clear another scan's claim. */
const SERVER_OWNED_FIELDS = ['scanJob', 'previousScanJob'] as const

/** The server-owned field a create or update input carries, or null. */
export function serverOwnedFieldIn(input: Record<string, unknown> | null | undefined): string | null {
  if (!input) return null
  return SERVER_OWNED_FIELDS.find(field => Object.prototype.hasOwnProperty.call(input, field)) ?? null
}

function assertNoServerOwnedFields(input: Record<string, unknown>): void {
  const field = serverOwnedFieldIn(input)
  if (field) throw new Error(`'${field}' is set by the server and can't be written through a create or update.`)
}

// ── Projection types ───────────────────────────────────────────────────

/** Projection used by `index.ts`'s `resolveStartRunWorkspace`
 * middleware — only `workspaceId` is read so the request can be routed
 * to the right tenant before any handler-level logic runs.
 *
 * `workspaceId` is intentionally optional: pre-tenancy variants (and
 * any docs that haven't been backfilled yet) lack the field, and the
 * middleware explicitly handles the missing case. Typing it as
 * required would lie about the data and lure callers into trusting a
 * field that may not be there. */
export interface VariantWorkspaceIdRow {
  _id: string
  workspaceId?: string
}

/** Projection used by the pipeline orchestrator's run setup
 * (`startTestRun`). The orchestrator reads `workspaceId` to scope every
 * downstream call, `applicationId` to assert request/variant agreement,
 * `baseUrl` for the run target, `scan` as the per-variant audit trail
 * for the lazy app-context backfill, and `aiInstructions` as the
 * per-variant Agent Prompt threaded into healer + analyzer prompts.
 * The canonical app-context fields (summary / domain / usageContext)
 * come from the Application doc — not this projection. */
export interface VariantRunSetupRow {
  _id: string
  // Optional for the same reason as `VariantWorkspaceIdRow.workspaceId`:
  // pre-tenancy / un-backfilled docs may lack the field, and
  // `executeTestRun` explicitly checks `if (!variantDoc?.workspaceId)`
  // and throws when it's absent.
  workspaceId?: string
  applicationId: string
  baseUrl: string
  scan?: IScanResult
  aiInstructions?: string
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Full lean fetch by id, ignoring workspace scope. Used where no
 * workspace is known yet, such as the schedule dispatcher and the run
 * builder. The routes check a saved `variantId` against the workspace,
 * but a caller that knows which workspace the variant must be in still
 * compares `workspaceId` itself: an older row, or one written another
 * way, may name a variant elsewhere. */
export async function findById(id: string): Promise<IVariant | null> {
  return Variant.findById(id).lean<IVariant | null>()
}

/** Batch lean fetch by ids, ignoring workspace scope. Single Mongo
 * round-trip via `$in` instead of N parallel point lookups. Used by
 * the audit-reader's context resolver (`routes/admin/audit.ts`) to
 * resolve variant names for a page of audit events. Returns rows in
 * whatever order Mongo emits them — callers should index by `_id`. */
export async function findManyByIds(ids: readonly string[]): Promise<IVariant[]> {
  if (ids.length === 0) return []
  return Variant.find({ _id: { $in: [...ids] } }).lean<IVariant[]>()
}

/** Workspace-scoped fetch returning the live Mongoose document (NOT a
 * lean projection) so the rescan route can mutate `variant.scan` /
 * `variant.updatedAt` and call `.save()`. The CRUD GET / update / scan
 * paths in `routes/variants.ts` all share this helper — its callers are
 * the layer that actually owns the lifecycle, so handing back a live
 * doc keeps the request hot path on a single read. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IVariant | null> {
  return Variant.findOne({ _id: id, workspaceId })
}

/** Lean projection of just `_id + workspaceId`. Used by the start-run
 * middleware (`resolveStartRunWorkspace` in `index.ts`) to route the
 * request to the right tenant before workspace-aware middleware runs.
 * Returns `null` when the variant does not exist. */
export async function findWorkspaceIdById(
  id: string,
): Promise<VariantWorkspaceIdRow | null> {
  return Variant.findById(id)
    .select('_id workspaceId')
    .lean<VariantWorkspaceIdRow | null>()
}

/** Lean projection used by the pipeline orchestrator's run setup. See
 * `VariantRunSetupRow` for the field set + rationale. */
export async function findRunSetupById(
  id: string,
): Promise<VariantRunSetupRow | null> {
  return Variant.findById(id)
    .select('_id workspaceId applicationId baseUrl scan aiInstructions')
    .lean<VariantRunSetupRow | null>()
}

/** Existence check scoped to a workspace. Used by `routes/hints.ts` to
 * confirm a query-string `variantId` belongs to the active workspace
 * before forwarding to the hint repository (which doesn't carry
 * workspace context). */
export async function existsByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  return Boolean(await Variant.exists({ _id: id, workspaceId }))
}

/** List variants in a workspace, optionally narrowed by application.
 * Sorted oldest-first to keep the dropdown order stable across reads.
 * Returns live Mongoose documents — `routes/variants.ts` serializes
 * the full shape.
 *
 * Active-only by default: rows with `archivedAt` set are excluded. Pass
 * `includeArchived: true` for admin-tooling callers that want the full
 * set; for the "Archived" tab UI use `listArchivedByWorkspace` instead. */
export async function listByWorkspace(opts: {
  workspaceId: string
  applicationId?: string
  includeArchived?: boolean
}): Promise<IVariant[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (!opts.includeArchived) filter.archivedAt = { $exists: false }
  return Variant.find(filter).sort({ createdAt: 1 })
}

/** List ONLY archived variants in a workspace — backs the "Archived"
 * tab in the Variants UI. Sorted by archivedAt desc so the most-recently
 * archived appears first. */
export async function listArchivedByWorkspace(opts: {
  workspaceId: string
  applicationId?: string
}): Promise<IVariant[]> {
  const filter: Record<string, unknown> = {
    workspaceId: opts.workspaceId,
    archivedAt: { $type: 'date' },
  }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  return Variant.find(filter).sort({ archivedAt: -1 })
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input shape for `create` — mirrors the route handler's spread of
 * `req.body` plus the explicit fields the route stamps (`workspaceId`,
 * `icon`, `_id` fallback, timestamps). Kept loose (`Partial<IVariant>`)
 * because the variant routes pass through additional optional fields
 * (`description`, `pathPrefix`, `browser`, etc.) via `...req.body`
 * and the schema validates the final shape. */
export interface CreateVariantInput extends Partial<IVariant> {
  _id: string
  workspaceId: string
  applicationId: string
  name: string
  baseUrl: string
}

/** Create a new variant. The route handler resolves a favicon and
 * stamps `_id`/timestamps before calling. Returns the live Mongoose
 * document so the route can serialize it with status 201. */
export async function create(input: CreateVariantInput): Promise<IVariant> {
  assertPlainFields(input)
  assertNoServerOwnedFields(input as unknown as Record<string, unknown>)
  return Variant.create(input)
}

/** Update a variant by id, scoped to a workspace. Returns the updated
 * live document (or null when not found). Always stamps `updatedAt`.
 * Refuses a patch that sets a server-owned field (`scanJob`). A rescan
 * saves its result through `saveScanResult` instead. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<IVariant | null> {
  assertPlainFields(patch)
  assertNoServerOwnedFields(patch)
  return Variant.findOneAndUpdate(
    { _id: id, workspaceId },
    { ...patch, updatedAt: new Date() },
    { returnDocument: 'after' },
  )
}

// ── Scans started through the API (`IScanJob`) ──────────────────────────

/** Claim a variant for a new scan: set `scanJob` to running, and move the
 * scan it replaces, which has ended, to `previousScanJob`. One update,
 * matched on the job being replaced (by its id, or its absence) and on no
 * scan running, so two claims at once can't both start and a claim can't
 * move a job that changed under it. Returns `{ started: true }` with the
 * new job, `{ started: false }` with the job already running, or null when
 * the variant isn't in the workspace. */
export async function startScanJob(
  variantId: string,
  workspaceId: string,
  job: { id: string; startedBy?: string },
): Promise<{ started: true; job: IScanJob } | { started: false; job: IScanJob } | null> {
  // Each pass reads the current job and claims only if it is still that
  // job: a few passes cover a race with another claim or a scan ending.
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await findScanJob(variantId, workspaceId)
    if (current === null) return null
    if (current?.state === 'running') return { started: false, job: current }
    const next: IScanJob = { id: job.id, state: 'running', startedAt: new Date(), ...(job.startedBy ? { startedBy: job.startedBy } : {}) }
    const claimed = await Variant.findOneAndUpdate(
      current
        ? { _id: variantId, workspaceId, 'scanJob.id': current.id, 'scanJob.state': { $ne: 'running' } }
        : { _id: variantId, workspaceId, scanJob: { $exists: false } },
      { $set: { scanJob: next, ...(current ? { previousScanJob: current } : {}) } },
      { returnDocument: 'after' },
    ).lean<IVariant | null>()
    if (claimed?.scanJob?.id === job.id) return { started: true, job: claimed.scanJob }
  }
  return null
}

/** The variant's latest scan job: `undefined` when it never had one, null
 * when the variant isn't in the workspace. */
export async function findScanJob(variantId: string, workspaceId: string): Promise<IScanJob | undefined | null> {
  const row = await Variant.findOne({ _id: variantId, workspaceId }, { scanJob: 1 }).lean<Pick<IVariant, 'scanJob'> | null>()
  return row ? row.scanJob : null
}

/** The variant's latest scan job, the one before it, and its saved scan,
 * from one read, so a job's state and the scan it saved come from the
 * same moment. Null when the variant isn't in the workspace. */
export async function findScanState(
  variantId: string,
  workspaceId: string,
): Promise<Pick<IVariant, 'scanJob' | 'previousScanJob' | 'scan'> | null> {
  return Variant.findOne({ _id: variantId, workspaceId }, { scanJob: 1, previousScanJob: 1, scan: 1 })
    .lean<Pick<IVariant, 'scanJob' | 'previousScanJob' | 'scan'> | null>()
}

/** Record how a scan ended. Matches the job's own id, so an old scan that
 * ends late can't overwrite a newer scan's state. */
export async function finishScanJob(
  variantId: string,
  jobId: string,
  outcome: { state: 'done' } | { state: 'failed'; error: string },
): Promise<void> {
  await Variant.updateOne(
    { _id: variantId, 'scanJob.id': jobId, 'scanJob.state': 'running' },
    {
      $set: {
        'scanJob.state': outcome.state,
        'scanJob.finishedAt': new Date(),
        ...(outcome.state === 'failed' ? { 'scanJob.error': outcome.error } : {}),
      },
    },
  )
}

/** Mark every scan still running as failed with `error`. For server
 * startup: a scan runs in the server process, so one marked running when
 * the server starts was interrupted. The same step runs do
 * (`reapOrphanedRunningRuns`). Returns how many it marked. */
export async function reapInterruptedScanJobs(error: string): Promise<number> {
  const result = await Variant.updateMany(
    { 'scanJob.state': 'running' },
    { $set: { 'scanJob.state': 'failed', 'scanJob.finishedAt': new Date(), 'scanJob.error': error } },
  )
  return result.modifiedCount ?? 0
}

/** Save a finished scan's result on the variant, only while that scan
 * (`jobId`) still holds the claim and is running. A scan whose claim was
 * taken away (marked failed at a restart while it was still finishing on
 * another server copy, then replaced) saves nothing, so it can't overwrite
 * a newer scan's result. Returns whether it saved. */
export async function saveScanResult(
  variantId: string,
  workspaceId: string,
  jobId: string,
  scan: IScanResult,
): Promise<boolean> {
  const res = await Variant.updateOne(
    { _id: variantId, workspaceId, 'scanJob.id': jobId, 'scanJob.state': 'running' },
    { $set: { scan, updatedAt: new Date() } },
  )
  return res.matchedCount > 0
}

/** Replace the variant's `notificationOverrides` array. Pass an
 * empty array to drop every override; pass
 * `undefined` via `$unset` upstream if a future caller needs to
 * collapse to the strict "field absent" state. Today's route layer
 * normalizes empty → empty array (write the field but with no rows),
 * which the resolver treats identically to absent. Returns the
 * post-update live document (or null when not found). */
export async function updateNotificationOverrides(
  id: string,
  workspaceId: string,
  overrides: IVariantNotificationOverride[],
): Promise<IVariant | null> {
  return Variant.findOneAndUpdate(
    { _id: id, workspaceId },
    { $set: { notificationOverrides: overrides, updatedAt: new Date() } },
    { returnDocument: 'after', runValidators: true },
  )
}

/** Memoize a login URL the planner (or generator pre-check) discovered
 * and CONFIRMED maps to a curated system sign-in helper, so the next run
 * resolves it deterministically at run-start (L2) instead of paying the
 * exploration again — the planner-write-back seam. Appends to
 * `scan.authCandidates` with `source:'planner'`, idempotent by URL: the
 * `$ne` filter no-ops a URL already recorded (regardless of its existing
 * source), so the list never grows unbounded across runs.
 *
 * No-op when the variant has no scan yet (`scan` $exists guard) — pushing
 * into a missing `scan` would create a partial subdoc that violates the
 * schema's required `scannedAt`; the next real scan populates the list
 * anyway. Variant-scoped by construction (keyed by `_id`). Best-effort:
 * the caller swallows errors so a memo write can never fail the run. */
export async function recordDiscoveredAuthUrl(variantId: string, url: string): Promise<void> {
  const normalized = normalizeAuthUrl(url)
  if (!normalized) return
  await Variant.updateOne(
    { _id: variantId, scan: { $exists: true }, 'scan.authCandidates.url': { $ne: normalized } },
    {
      $push: { 'scan.authCandidates': { url: normalized, source: 'planner' } },
      $set: { updatedAt: new Date() },
    },
  )
}

/** Normalize a discovered login URL to `origin + pathname` — strip the
 * query string and fragment. IdP/OIDC authorize URLs carry per-run
 * `state`/`nonce` params; persisting the full URL would defeat the `$ne`
 * dedup (every run's URL differs) and grow `scan.authCandidates` without
 * bound. Catalog matching is hostname-only, so dropping the query loses
 * nothing for resolution and yields a stable, human-readable memo.
 * Returns '' for an empty/malformed URL (caller skips). */
function normalizeAuthUrl(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return `${u.origin}${u.pathname}`
  } catch {
    return ''
  }
}

/** Remove a discovered sign-in URL from a variant's `scan.authCandidates`
 * — the operator dismissing a wrong or noisy detection from the
 * Credentials panel. Workspace-scoped. Matches on the exact stored `url`
 * (the caller sends the full stored value, not the display form).
 * Idempotent: pulling a URL that isn't present is a no-op. Returns the
 * updated variant, or null when not found in the workspace. */
export async function removeDiscoveredAuthUrl(
  variantId: string,
  workspaceId: string,
  url: string,
): Promise<IVariant | null> {
  if (!url.trim()) return null
  return Variant.findOneAndUpdate(
    { _id: variantId, workspaceId },
    { $pull: { 'scan.authCandidates': { url } }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

// ── Archive (soft-delete) + restore ─────────────────────────────────────

/** Soft-archive a single variant scoped to a workspace. Sets `archivedAt`
 * via `$set` with a filter that requires `archivedAt: { $exists: false }`
 * so repeated calls leave the timestamp pointing at the FIRST archive —
 * otherwise the recovery countdown would reset every time someone
 * clicked Delete again. Mirrors `softDeleteWorkspace`'s idempotency
 * shape. Returns the post-archive document, or null when not found OR
 * when the variant was already archived. */
export async function archiveOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IVariant | null> {
  return Variant.findOneAndUpdate(
    { _id: id, workspaceId, archivedAt: { $exists: false } },
    { $set: { archivedAt: new Date(), updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

/** Clear `archivedAt`, returning the variant to active state.
 * Field-presence design: active rows have NO `archivedAt`, so recovery
 * is `$unset`, not `$set: null`. Returns the post-restore document, or
 * null when not found. Idempotent. */
export async function restoreOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IVariant | null> {
  return Variant.findOneAndUpdate(
    { _id: id, workspaceId },
    { $unset: { archivedAt: '' }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

// ── Deletes (hard) ──────────────────────────────────────────────────────

/** Hard-delete a single variant scoped to a workspace. Returns the
 * deleted document or null when not found. Routes do NOT call this —
 * they archive instead. The sweep job and admin tooling are the
 * intended callers. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<IVariant | null> {
  return Variant.findOneAndDelete({ _id: id, workspaceId })
}

/** IDs of variants whose archive window has expired — input to the
 * daily hard-delete sweep. Defensive `$type: 'date'` per
 * `listSuiteIdsPastArchiveWindow`. */
export async function listVariantIdsPastArchiveWindow(cutoff: Date): Promise<string[]> {
  const docs = await Variant.find(
    { archivedAt: { $type: 'date', $lte: cutoff } },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  return docs.map(d => d._id)
}

/** Bulk hard-delete by id — used by the sweep job. Returns the count
 * of variants actually removed. */
export async function hardDeleteByIds(ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  const r = await Variant.deleteMany({ _id: { $in: [...ids] } })
  return r.deletedCount ?? 0
}
