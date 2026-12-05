/**
 * Workspace lifecycle, soft-delete, and active-state queries.
 *
 * Primary import site for the `Workspace` Mongoose model. Mirrors the
 * shape of `domain/orgs/orgRepository.ts`. Routes, the auth middleware,
 * the default-workspace boot migration, and the pre-Phase-4 bootstrap
 * script all consume this module — centralizing the access here keeps
 * lifecycle logic in one place and avoids the routes/middleware import
 * cycle.
 *
 * Documented exceptions to the "only this module imports `Workspace`"
 * rule (intentional, kept narrow):
 *   1. `domain/orgs/orgRepository.ts` dynamic-imports `Workspace`
 *      inside `hardDeleteOrgCascade` to walk + delete workspaces under
 *      an org being hard-deleted. A synchronous import via this
 *      module's barrel would form a cycle through
 *      `listDeletedWorkspacesForUser`, which already dynamic-imports
 *      back into `domain/orgs/`. Symmetric cycle-avoidance.
 *   2. `infrastructure/auth/__tests__/phase5c2.integration.test.ts`
 *      uses `Workspace.countDocuments` to assert that
 *      `hardDeleteOrgCascade` physically removes rows from the
 *      collection — Mongoose-level integration behavior, not a
 *      repository-shape concern.
 *
 * Workspace soft-delete is identical in shape to org soft-delete:
 * setting `deletedAt = now` makes the workspace inaccessible at the
 * middleware seam (`requireWorkspaceMember` returns 410 Gone), and
 * `recoverWorkspace` flips it back. Hard-delete cascade after the
 * 30-day recovery window is owned by a scheduled job.
 *
 * Workspace `_id` is always a UUID string.
 * No `asId()`/`ObjectId` coercion needed — that's an `orgRepository`
 * concern because Better Auth's adapter stores org `_id` as ObjectId.
 */
import { randomUUID } from 'crypto'
import { Workspace, type IWorkspace, MIGRATION_WORKSPACE_NAME } from '@server/db/models/Workspace.js'

// ── Types ────────────────────────────────────────────────────────────

/** Typed input for `createWorkspace`. `_id` is generated when omitted
 * so callers don't need to import `randomUUID` separately. The
 * timestamps are stamped by the schema's `default: Date.now`. */
export interface CreateWorkspaceInput {
  /** Override the generated UUID. Only used by the pre-Phase-4
   * bootstrap script and tests; routes should let the helper assign
   * one. */
  _id?: string
  orgId: string
  name: string
}

// ── Writes ───────────────────────────────────────────────────────────

/** Creates a new workspace. Generates a UUID `_id` when the caller
 * doesn't supply one. Returns the live Mongoose document because
 * `routes/orgs.ts`'s POST endpoint echoes the created shape directly
 * to the client (timestamps stamped server-side). */
export async function createWorkspace(input: CreateWorkspaceInput): Promise<IWorkspace> {
  return Workspace.create({
    _id: input._id ?? randomUUID(),
    orgId: input.orgId,
    name: input.name,
  })
}

/** Rename a workspace by id and return the updated Mongoose doc, or
 * null if no workspace with that id exists. Stamps `updatedAt` to the
 * current time. Soft-deleted workspaces are NOT filtered out here —
 * the route guards via `requireWorkspaceMember` reject access to
 * soft-deleted rows before we get this far, so any row that reaches
 * this helper is by definition active. */
export async function updateWorkspaceNameById(
  workspaceId: string,
  name: string,
): Promise<IWorkspace | null> {
  return Workspace.findByIdAndUpdate(
    workspaceId,
    { $set: { name, updatedAt: new Date() } },
    { returnDocument: 'after' },
  )
}

/** Bootstrap-only helper for `scripts/bootstrapOrgFromExisting.ts`.
 * Sets `workspace.orgId` on the (single, pre-Phase-4) workspace to
 * point at the freshly-minted org. Stamps `updatedAt`. Not for use
 * outside the one-shot bootstrap path — workspace<->org binding is
 * fixed at creation time in the normal flow. */
export async function setWorkspaceOrgIdById(
  workspaceId: string,
  orgId: string,
): Promise<void> {
  await Workspace.updateOne(
    { _id: workspaceId },
    { $set: { orgId, updatedAt: new Date() } },
  )
}

// ── Reads ────────────────────────────────────────────────────────────

/** Returns the workspace **only** if it isn't soft-deleted. Use this
 * from the request hot path (middleware + standard routes); the
 * recovery flow uses `getWorkspaceByIdIncludingDeleted` instead.
 *
 * `{ $exists: false }` matches active workspaces (the field is
 * absent on those — see schema comment). Recovered workspaces also
 * land here via `recoverWorkspace`, which `$unset`s the field. */
export async function getWorkspaceByIdActive(
  workspaceId: string,
): Promise<IWorkspace | null> {
  return Workspace.findOne({
    _id: workspaceId,
    deletedAt: { $exists: false },
  }).lean<IWorkspace>()
}

/** Lean fetch of just a workspace's owning orgId. Used by the
 * agent-work boundaries that start from a workspaceId (variant scan,
 * candidate-proposer dispatch) to resolve the org's model tier. Returns
 * null when the workspace is missing or carries no orgId. */
export async function getOrgIdForWorkspace(workspaceId: string): Promise<string | null> {
  const ws = await Workspace.findById(workspaceId).select('orgId').lean<{ orgId?: string }>()
  return ws?.orgId ?? null
}

/** Returns the workspace regardless of its `deletedAt`. The
 * recovery page is the only intended caller. */
export async function getWorkspaceByIdIncludingDeleted(
  workspaceId: string,
): Promise<IWorkspace | null> {
  return Workspace.findOne({ _id: workspaceId }).lean<IWorkspace>()
}

/** Batch fetch by ids, returning even soft-deleted workspaces.
 * Single Mongo round-trip via `$in` instead of N parallel point
 * lookups. Used by the audit-reader's context resolver
 * (`routes/admin/audit.ts`) — investigators looking at a historical
 * event on a now-deleted workspace should still see the name, not
 * a bare id. Returns rows in whatever order Mongo emits them —
 * callers should index by `_id`. */
export async function getWorkspacesByIdsIncludingDeleted(
  ids: readonly string[],
): Promise<IWorkspace[]> {
  if (ids.length === 0) return []
  return Workspace.find({ _id: { $in: [...ids] } }).lean<IWorkspace[]>()
}

/** Sets `deletedAt = now`. Idempotent by intent: the filter
 * `{ $exists: false }` skips already-deleted workspaces so repeated
 * calls leave the timestamp pointing at the FIRST soft-delete —
 * otherwise the recovery countdown would reset every time someone
 * clicked Delete again. The integration test in
 * `infrastructure/auth/__tests__/phase5c1.integration.test.ts` covers
 * this. */
export async function softDeleteWorkspace(workspaceId: string): Promise<void> {
  await Workspace.updateOne(
    { _id: workspaceId, deletedAt: { $exists: false } },
    { $set: { deletedAt: new Date(), updatedAt: new Date() } },
  )
}

/** Removes the `deletedAt` field, returning the workspace to active
 * state. Field-presence design: active rows have NO `deletedAt`
 * field, so recovery means `$unset`, not `$set: null`. Idempotent —
 * `$unset` on an already-absent field is a no-op. */
export async function recoverWorkspace(workspaceId: string): Promise<void> {
  await Workspace.updateOne(
    { _id: workspaceId },
    { $unset: { deletedAt: '' }, $set: { updatedAt: new Date() } },
  )
}

/** Lists every non-soft-deleted workspace in an org, sorted by
 * createdAt for stable order. */
export async function listWorkspacesInOrg(orgId: string): Promise<IWorkspace[]> {
  return Workspace.find({ orgId, deletedAt: { $exists: false } })
    .sort({ createdAt: 1 })
    .lean<IWorkspace[]>()
}

/** Lists every non-soft-deleted workspace whose `orgId` is in the
 * given set. Used by `/api/workspaces` (list-everything) and
 * `/api/workspaces/me` (default-workspace probe). Sorted by
 * (orgId asc, createdAt asc) so callers can pick the earliest
 * workspace in the earliest org without re-sorting. */
export async function listWorkspacesInOrgs(orgIds: string[]): Promise<IWorkspace[]> {
  if (orgIds.length === 0) return []
  return Workspace.find({ orgId: { $in: orgIds }, deletedAt: { $exists: false } })
    .sort({ orgId: 1, createdAt: 1 })
    .lean<IWorkspace[]>()
}

/** Fetch workspaces by id. Includes soft-deleted rows on purpose:
 * callers resolving display names for historical data (the quality
 * detail reports) want the name even for a workspace deleted
 * after the run it scoped. */
export async function findManyByIds(ids: readonly string[]): Promise<IWorkspace[]> {
  if (ids.length === 0) return []
  return Workspace.find({ _id: { $in: [...ids] } }).lean<IWorkspace[]>()
}

/** Project-only variant of `listWorkspacesInOrgs` returning just the
 * workspace ids. Used by the capacity counters and the org routes,
 * which count or walk an organization's workspaces. Skips the full doc
 * payload because the callers only need the ids. */
export async function listWorkspaceIdsInOrgs(orgIds: string[]): Promise<string[]> {
  if (orgIds.length === 0) return []
  const docs = await Workspace.find(
    { orgId: { $in: orgIds }, deletedAt: { $exists: false } },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  return docs.map(w => w._id)
}

/** Bootstrap-only enumeration: every workspace in the collection,
 * regardless of `deletedAt`. The pre-Phase-4 bootstrap script uses
 * this to assert "exactly one workspace exists" before splicing in
 * the new org. Not appropriate for any other caller — production
 * code should always go through a workspace-scoped or org-scoped
 * read. */
export async function listAllWorkspaces(): Promise<IWorkspace[]> {
  return Workspace.find({}).lean<IWorkspace[]>()
}

/** Boot-migration-only lookup: returns the workspace that the
 * pre-tenancy default-workspace migration backfills against, or null
 * for fresh installs. Returns a live Mongoose document because the
 * migration loops `Workspace`-scoped models against the resolved
 * `_id`. Filters use `name` only (no org context, no `deletedAt`
 * guard) because at boot time the migration workspace is one of one
 * — there is no tenant universe yet to disambiguate. */
export async function getMigrationWorkspace(): Promise<IWorkspace | null> {
  return Workspace.findOne({ name: MIGRATION_WORKSPACE_NAME })
}

/** Lists soft-deleted workspaces the user can recover, AND whose
 * recovery window hasn't expired yet. Eligibility: workspace is
 * soft-deleted AND its parent org is currently active AND the user
 * is owner+admin of that org. (If the parent org is itself
 * soft-deleted, the user recovers the org first; the workspaces
 * underneath become accessible through that recovery, not through
 * this endpoint.)
 *
 * `$type: 'date'` is the structural correctness guard now that the
 * schema no longer defaults `deletedAt` to `null`: active rows have
 * no field at all, so `$exists: true` would also work. `$type: 'date'`
 * is the more defensive choice (rejects any future shape bugs that
 * leak a string or number in). The `$gte` window filter prevents
 * recovery beyond the recovery window even if the cron sweep has
 * been paused. */
export async function listDeletedWorkspacesForUser(userId: string): Promise<Array<{
  _id: string
  orgId: string
  name: string
  deletedAt: Date
  recoverableUntil: number
}>> {
  const [{ listOrgsForUser }, { RECOVERY_WINDOW_MS }] = await Promise.all([
    import('@server/domain/orgs/orgRepository.js'),
    import('@server/db/models/Org.js'),
  ])
  const orgs = await listOrgsForUser(userId)
  const adminOrgIds = orgs
    .filter(o => o.role === 'owner' || o.role === 'admin')
    .map(o => o._id)
  if (adminOrgIds.length === 0) return []

  const windowStart = new Date(Date.now() - RECOVERY_WINDOW_MS)
  const docs = await Workspace.find({
    orgId: { $in: adminOrgIds },
    deletedAt: { $type: 'date', $gte: windowStart },
  })
    .sort({ deletedAt: -1 })
    .lean<IWorkspace[]>()

  return docs.map(w => ({
    _id: w._id,
    orgId: w.orgId,
    name: w.name,
    deletedAt: w.deletedAt as Date,
    recoverableUntil: (w.deletedAt as Date).getTime() + RECOVERY_WINDOW_MS,
  }))
}

/** IDs of workspaces whose own recovery window has expired — input
 * to the cron sweep. Workspaces under an org that's also expired
 * get caught by the org-cascade path, but no harm in deleting them
 * here first; the cascade is idempotent.
 *
 * `$type: 'date'` is intentional even after the schema-level fix.
 * The original bug (commit c54d406) was that `default: null` on
 * the schema wrote `deletedAt: null` to every active row, and
 * `null < Date` in BSON, so `{ $lte: cutoff }` matched all of them.
 * The structural fix removes the default, but `$type: 'date'`
 * stays as a belt-and-suspenders against any future shape bug
 * that lets a non-Date value sneak in — the consequence (hard-
 * deleting active data) is severe enough to warrant both. */
export async function listWorkspacesPastRecoveryWindow(): Promise<string[]> {
  const { RECOVERY_WINDOW_MS } = await import('@server/db/models/Org.js')
  const cutoff = new Date(Date.now() - RECOVERY_WINDOW_MS)
  const docs = await Workspace.find(
    { deletedAt: { $type: 'date', $lte: cutoff } },
    { _id: 1 },
  ).lean()
  return docs.map(w => w._id as unknown as string)
}

/** Hard-delete a single workspace + every workspace-scoped doc under
 * it. Driven by the model registry so adding a new scoped model
 * picks up cascade for free. Idempotent: re-running on an
 * already-gone workspace is a no-op. */
export async function hardDeleteWorkspaceCascade(
  workspaceId: string,
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ scopedDocs: number; workspaceDeleted: boolean }> {
  const { getWorkspaceScopedModels } = await import('@server/db/scoped.js')
  const models = await getWorkspaceScopedModels()

  let scopedDocs = 0
  for (const Model of models) {
    const r = await Model.deleteMany({ workspaceId })
    scopedDocs += r.deletedCount ?? 0
  }
  // Workspace memberships (access-control plane, not in the data-
  // plane scoped-models registry) — own cleanup helper so the
  // membership module owns its own delete shape.
  const { cascadeOnWorkspaceHardDelete } = await import(
    '@server/domain/workspaces/memberships/index.js'
  )
  const { removed: membershipDocs } = await cascadeOnWorkspaceHardDelete(workspaceId)
  const wsDel = await Workspace.deleteOne({ _id: workspaceId })
  log(
    'info',
    `cascade: workspace ${workspaceId} → ${scopedDocs} scoped doc(s), ${membershipDocs} membership row(s); workspace deleted=${wsDel.deletedCount ?? 0}`,
  )
  return { scopedDocs, workspaceDeleted: (wsDel.deletedCount ?? 0) > 0 }
}
