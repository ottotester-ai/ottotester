/**
 * Read/update layer over Better Auth's `organization` and `member`
 * collections, plus this app's soft-delete extension.
 *
 * Single import site for the `Org` Mongoose collection access. Both the
 * org route handlers and `infrastructure/auth/middleware.ts` consume
 * this module; centralizing the access here keeps lifecycle logic in
 * one place and avoids the routes/middleware import cycle that would
 * otherwise force one to import from the other.
 *
 * Inserts go through Better Auth's Organization plugin API
 * (`auth.api.createOrganization(...)`) — never write directly here.
 * That keeps invariants like slug uniqueness, member ownership, and
 * audit hooks in one place.
 *
 * ID coercion: Better Auth's MongoDB adapter stores `_id` (and any
 * field referencing one) as `ObjectId` when the value is 24 hex chars.
 * The Phase 4 bootstrap script, by contrast, hand-seeded the
 * `OttoTester Internal` org with a UUID string `_id`. We have to query both
 * shapes, so `asId()` returns an `ObjectId` for 24-hex-char inputs and
 * a raw string otherwise. Skip this and queries silently miss.
 */
import mongoose from 'mongoose'
import type { OrgDoc, OrgWithRole, MemberDoc, OrgRole } from '@server/db/models/Org.js'

const ObjectId = mongoose.Types.ObjectId
type ObjectId = mongoose.Types.ObjectId

function db() {
  const handle = mongoose.connection.db
  if (!handle) {
    throw new Error('[orgs] mongoose.connection.db is undefined; ensure connectDB() resolved before calling repository methods.')
  }
  return handle
}

// Plural collection names per the standardization migration. Better
// Auth's defaults are singular but `betterAuth.ts` overrides them via
// `modelName: 'organizations'/'members'`. The boot migration
// `renameCollectionsToPlural` moves any pre-existing legacy data over.
const orgColl = () => db().collection<OrgDoc>('organizations')
const memberColl = () => db().collection<MemberDoc>('members')

/** 24-hex-char ids are stored as `ObjectId` by Better Auth's adapter;
 * UUID strings (Phase 4 bootstrap) stay as plain strings. Query types
 * have to match storage types or Mongo silently misses. */
export function asId(id: string): ObjectId | string {
  return /^[a-f0-9]{24}$/i.test(id) ? new ObjectId(id) : id
}
export function asIdList(ids: string[]): Array<ObjectId | string> {
  return ids.map(asId)
}

/** Read-side normalizer: id-shaped fields can come back from Mongo as
 * either an `ObjectId` (Better Auth storage) or a string (Phase 4
 * bootstrap rows). Map both to a string so application code only ever
 * compares string-to-string. */
export function idToString(value: unknown): string {
  if (value && typeof (value as { toHexString?: () => string }).toHexString === 'function') {
    return (value as ObjectId).toHexString()
  }
  return String(value)
}

/** Returns every userId + role pair for an org. Drives role-scoped
 * notification fan-out — `member.invited` notifies only org
 * owners/admins, not every member. */
export async function listMembersWithRoleForOrg(
  orgId: string,
): Promise<Array<{ userId: string; role: OrgRole }>> {
  const rows = await memberColl()
    .find({ organizationId: asId(orgId) } as never)
    .project<{ userId: unknown; role: OrgRole }>({ userId: 1, role: 1 })
    .toArray()
  return rows.map((r) => ({ userId: idToString(r.userId), role: r.role }))
}

/** The org OWNER's userId, or null when the org has no owner member (a
 * malformed / mid-deletion org). The personal-org owner is who the signup
 * onboarding grant is keyed to: the self-heal path knows only the
 * orgId, so it resolves the owner here to compute `signup:<userId>`. Reuses
 * the `asId` / `idToString` coercion the members reads all share (Better
 * Auth stores ids as ObjectId or string). */
export async function findOwnerUserId(orgId: string): Promise<string | null> {
  const m = await memberColl().findOne(
    { organizationId: asId(orgId), role: 'owner' } as never,
  )
  if (!m?.userId) return null
  return idToString(m.userId)
}

/** Returns every userId with membership in an org. Used by
 * `member.invited` fan-out — when someone is invited
 * to an org, every existing org member is notified. Deduplicated
 * via the Set, though in practice a user only has one membership
 * per org. */
export async function listMemberUserIdsForOrg(orgId: string): Promise<string[]> {
  const rows = await memberColl()
    .find({ organizationId: asId(orgId) } as never)
    .project<{ userId: unknown }>({ userId: 1 })
    .toArray()
  const ids = new Set<string>()
  for (const r of rows) ids.add(idToString(r.userId))
  return Array.from(ids)
}

/** Count EVERY org membership row for a user, across active AND
 * soft-deleted orgs. Matches both id shapes Better Auth may persist
 * (string and 24-hex ObjectId), like the orphan re-check in
 * `deleteOrphanUser`, so it never under-counts. Used by the permanent
 * account-delete pre-flight: if a membership would survive the
 * active-org cleanup (e.g. a leftover soft-deleted org from a prior
 * positive-window era), the delete is refused before anything is
 * destroyed, rather than stranding the account with its orgs gone. */
export async function countOrgMembershipsForUser(userId: string): Promise<number> {
  const shapes: Array<ObjectId | string> = [userId]
  if (/^[a-f0-9]{24}$/i.test(userId)) shapes.push(new ObjectId(userId))
  return memberColl().countDocuments({ userId: { $in: shapes } } as never)
}

/** Returns every non-soft-deleted org the user is a member of, with
 * the user's role per org. Sorted by org createdAt ascending so the
 * frontend's "first / default" pick is stable. */
export async function listOrgsForUser(userId: string): Promise<OrgWithRole[]> {
  const memberships = await memberColl()
    .find({ userId: asId(userId) } as never)
    .toArray()
  if (memberships.length === 0) return []

  const orgIdStrings = memberships.map(m => idToString(m.organizationId))
  const orgs = await orgColl()
    .find({
      _id: { $in: asIdList(orgIdStrings) },
      deletedAt: { $exists: false },
    } as never)
    .sort({ createdAt: 1 })
    .toArray()

  const roleByOrg = new Map(memberships.map(m => [idToString(m.organizationId), m.role]))
  return orgs
    .map(o => ({ ...o, _id: idToString(o._id) }))
    .filter(o => roleByOrg.has(o._id))
    .map(o => ({ ...o, role: roleByOrg.get(o._id)! }))
}

/** Single org by id, *only* if not soft-deleted. Returns null when
 * the org doesn't exist OR is in its recovery window — both are
 * "gone" from a callable-API standpoint. Use
 * `getOrgByIdIncludingDeleted` from the recovery flow when you need
 * to read soft-deleted records.
 *
 * Field-presence design: active orgs have NO `deletedAt` field.
 * `{ $exists: false }` is more explicit than `{ deletedAt: null }`
 * (which works because Mongo treats missing == null in equality
 * but is ambiguous about intent). */
export async function getOrgById(orgId: string): Promise<OrgDoc | null> {
  const doc = await orgColl().findOne({
    _id: asId(orgId),
    deletedAt: { $exists: false },
  } as never)
  if (!doc) return null
  return { ...doc, _id: idToString(doc._id) }
}

/** Same as `getOrgById` but also returns soft-deleted records.
 * Phase 5c's recovery page is the only intended caller. */
export async function getOrgByIdIncludingDeleted(orgId: string): Promise<OrgDoc | null> {
  const doc = await orgColl().findOne({ _id: asId(orgId) } as never)
  if (!doc) return null
  return { ...doc, _id: idToString(doc._id) }
}

/** Look up an org by its (globally-unique) slug, INCLUDING soft-deleted
 * rows. The personal-org provisioner uses this to make its
 * create idempotent across the recovery edge case: a user whose only
 * org is soft-deleted reads as org-less, but their deterministic
 * personal-org slug still occupies the unique index — so the provisioner
 * must detect the existing (soft-deleted) row and NOT mint a duplicate.
 * Including soft-deleted rows is the whole point; do not add a
 * `deletedAt` filter here. */
export async function findOrgBySlugIncludingDeleted(slug: string): Promise<OrgDoc | null> {
  const doc = await orgColl().findOne({ slug } as never)
  if (!doc) return null
  return { ...doc, _id: idToString(doc._id) }
}

/** Batch fetch by ids, returning even soft-deleted orgs. Single
 * Mongo round-trip via `$in` instead of N parallel point lookups.
 * Used by the audit-reader's context resolver
 * (`routes/admin/audit.ts`) — investigators looking at a historical
 * event on a now-deleted org should still see the name, not a bare
 * id. `asIdList` handles the ObjectId / string ambiguity that
 * Better Auth's adapter emits. Returns rows in whatever order Mongo
 * emits them — callers should index by `_id`. */
export async function getOrgsByIdsIncludingDeleted(ids: readonly string[]): Promise<OrgDoc[]> {
  if (ids.length === 0) return []
  const docs = await orgColl()
    .find({ _id: { $in: asIdList([...ids]) } } as never)
    .toArray()
  return docs.map((d) => ({ ...d, _id: idToString(d._id) })) as OrgDoc[]
}

/** Every active (non-soft-deleted) org, sorted by `createdAt` asc.
 *
 * The cross-org superadmin surfaces (`/api/admin/orgs` directory,
 * `/api/admin/billing/usage`) need the full active-org list. The
 * directory route hand-rolled this query inline against the raw
 * `organizations` collection; this function lifts that into the
 * `domain/orgs` module — the one owner of the `Org` collection — so a
 * second cross-org consumer (the billing-usage view) reuses it
 * rather than duplicating the `{ deletedAt: { $exists: false } }`
 * filter and the `idToString` normalization. */
export async function listActiveOrgs(): Promise<OrgDoc[]> {
  const docs = await orgColl()
    .find({ deletedAt: { $exists: false } } as never)
    .sort({ createdAt: 1 })
    .toArray()
  return docs.map((d) => ({ ...d, _id: idToString(d._id) })) as OrgDoc[]
}

/** User's role in an org **assuming the org has already been
 * validated as active** by the caller. Use this when middleware has
 * already called `getOrgById` (which filters out soft-deleted orgs)
 * — saves a redundant org lookup per request. Returns null if the
 * user is not a member. */
export async function getMemberRoleInActiveOrg(
  orgId: string,
  userId: string,
): Promise<OrgRole | null> {
  const m = await memberColl().findOne({
    organizationId: asId(orgId),
    userId: asId(userId),
  } as never)
  return m?.role ?? null
}

/** Convenience wrapper: validates the org is active AND the user is
 * a member. Use only when the caller hasn't already loaded the org. */
export async function getMemberRole(
  orgId: string,
  userId: string,
): Promise<OrgRole | null> {
  const org = await getOrgById(orgId)
  if (!org) return null
  return getMemberRoleInActiveOrg(orgId, userId)
}

/** Resolve a Better Auth `members._id` (the public memberId the
 * REST routes accept) to the underlying `userId`. Used by the
 * org-member-removal flow to capture the affected userId BEFORE
 * Better Auth's `removeMember` deletes the row, so the downstream
 * cascade hooks know whose grants and team memberships to clean up.
 * Returns null when the memberId doesn't exist OR isn't a member of
 * the given org (cross-org safety — the same memberId shouldn't be
 * usable to look up a member of a different org). Introduced for
 * the org-member-remove cascade wiring. */
export async function findMemberUserId(
  orgId: string,
  memberId: string,
): Promise<string | null> {
  const m = await memberColl().findOne({
    _id: asId(memberId),
    organizationId: asId(orgId),
  } as never)
  if (!m?.userId) return null
  return idToString(m.userId)
}

/** Sets `deletedAt = now`. Members keep their `member` records intact
 * (hybrid soft-delete; recovery is a single bit-flip). Filter on
 * `{ $exists: false }` so a re-delete doesn't reset the recovery
 * clock — the second click is a no-op. */
export async function softDeleteOrg(orgId: string): Promise<void> {
  await orgColl().updateOne(
    { _id: asId(orgId), deletedAt: { $exists: false } } as never,
    { $set: { deletedAt: new Date() } },
  )
}

/** Removes the `deletedAt` field, returning the org to active state.
 * Field-presence design: active orgs have NO `deletedAt` field, so
 * recovery means `$unset`, not `$set: null`. Idempotent. */
export async function recoverOrg(orgId: string): Promise<void> {
  await orgColl().updateOne(
    { _id: asId(orgId) } as never,
    { $unset: { deletedAt: '' } },
  )
}

/** Lists every soft-deleted org the user was an OWNER of, AND whose
 * recovery window hasn't expired yet. Members of a deleted org can't
 * recover it (locked decision §10 — owner only), so they're filtered
 * out at this seam.
 *
 * Two predicates that look subtly redundant but matter:
 *   - `deletedAt: { $type: 'date' }` — narrowest match. Better Auth's
 *     active org docs don't have a `deletedAt` field at all; a naive
 *     `$ne: null` would match those (BSON treats missing == null in
 *     equality), surfacing active orgs as "deleted." `$type: 'date'`
 *     only matches docs where the field actually holds a Date value.
 *   - `deletedAt: { $gte: windowStart }` — enforces the recovery
 *     window even if the cron sweep has been delayed. We don't trust
 *     the sweep's runtime to be the gate.
 *
 * Returns a join-shape: org doc + `recoverableUntil` (ms epoch) so
 * the page can render countdowns without re-deriving the constant. */
export async function listDeletedOrgsForUser(userId: string): Promise<Array<{
  _id: string
  name: string
  slug: string
  deletedAt: Date
  recoverableUntil: number
}>> {
  const memberships = await memberColl()
    .find({ userId: asId(userId), role: 'owner' } as never)
    .toArray()
  if (memberships.length === 0) return []

  const { RECOVERY_WINDOW_MS } = await import('@server/db/models/Org.js')
  const windowStart = new Date(Date.now() - RECOVERY_WINDOW_MS)

  const orgIdStrings = memberships.map(m => idToString(m.organizationId))
  const orgs = await orgColl()
    .find({
      _id: { $in: asIdList(orgIdStrings) },
      deletedAt: { $type: 'date', $gte: windowStart },
    } as never)
    .sort({ deletedAt: -1 })
    .toArray()

  return orgs.map(o => ({
    _id: idToString(o._id),
    name: o.name,
    slug: o.slug,
    deletedAt: o.deletedAt as Date,
    recoverableUntil: (o.deletedAt as Date).getTime() + RECOVERY_WINDOW_MS,
  }))
}

/** IDs of orgs whose recovery window has expired — the cron sweep's
 * input set. Returns string ids only; the cascade does its own
 * per-org lookups.
 *
 * `$type: 'date'` guards against the `null < Date` BSON ordering
 * pitfall: a naive `{ $lte: cutoff }` would match `deletedAt: null`
 * (the default for active rows) and instruct the sweep to
 * **hard-delete every active org**. Restricting to actual Date
 * values is the safety belt that keeps active data alive. */
export async function listOrgsPastRecoveryWindow(): Promise<string[]> {
  const { RECOVERY_WINDOW_MS } = await import('@server/db/models/Org.js')
  const cutoff = new Date(Date.now() - RECOVERY_WINDOW_MS)
  const orgs = await orgColl()
    .find(
      { deletedAt: { $type: 'date', $lte: cutoff } } as never,
      { projection: { _id: 1 } },
    )
    .toArray()
  return orgs.map(o => idToString(o._id))
}

/** Hard-delete an org and everything under it. Cascade order:
 *
 *   1. For every workspace under the org (regardless of its own
 *      `deletedAt` — all go), delete every workspace-scoped doc in
 *      every collection registered in `getWorkspaceScopedModels`,
 *      then drop the workspace itself.
 *   2. Delete every `member` record pointing at the org.
 *   3. Delete the `organization` doc.
 *
 * Each step is independently safe to re-run — if the process dies
 * mid-cascade, the next sweep picks up from wherever the previous
 * left off. */
export async function hardDeleteOrgCascade(
  orgId: string,
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ workspaces: number; members: number; scopedDocs: number }> {
  const [{ Workspace }, { getWorkspaceScopedModels }, { OrganizationSettings }] = await Promise.all([
    import('@server/db/models/Workspace.js'),
    import('@server/db/scoped.js'),
    import('@server/db/models/OrganizationSettings.js'),
  ])

  const workspaces = await Workspace.find({ orgId }, { _id: 1 }).lean()
  const wsIds = workspaces.map(w => w._id as unknown as string)

  let scopedDocs = 0
  if (wsIds.length > 0) {
    const models = await getWorkspaceScopedModels()
    for (const Model of models) {
      const r = await Model.deleteMany({ workspaceId: { $in: wsIds } })
      scopedDocs += r.deletedCount ?? 0
    }
    const wsDel = await Workspace.deleteMany({ _id: { $in: wsIds } })
    // WorkspaceMembership rows for the deleted workspaces — this path
    // runs the bulk `Workspace.deleteMany` directly rather than
    // looping `hardDeleteWorkspaceCascade` per workspace, so the
    // workspace-scoped membership cascade in that helper doesn't fire.
    // Use the bulk-aware membership cascade.
    const { cascadeOnOrgHardDelete } = await import(
      '@server/domain/workspaces/memberships/index.js'
    )
    const { removed: membershipRows } = await cascadeOnOrgHardDelete(wsIds)
    log(
      'info',
      `cascade: dropped ${wsDel.deletedCount ?? 0} workspace(s) and ${membershipRows} membership row(s) under org ${orgId}`,
    )
  }

  // Org-keyed sidecar docs (currently OrganizationSettings) — not
  // workspace-scoped, so they need explicit cleanup here or they
  // outlive their owning org indefinitely.
  await OrganizationSettings.deleteMany({ orgId })
  // Late-charge lookups for the organization alone. They may have no
  // workspace, so the workspace cascade above can miss them, and one left
  // behind would add spend to an organization that no longer exists.
  const { deleteOrgLookups } = await import('@server/domain/spend/callChargeLookupOutboxRepository.js')
  await deleteOrgLookups(orgId)

  const memDel = await memberColl().deleteMany({ organizationId: asId(orgId) } as never)
  const orgDel = await orgColl().deleteOne({ _id: asId(orgId) } as never)
  log(
    'info',
    `cascade: org ${orgId} → ${wsIds.length} workspace(s), ${scopedDocs} scoped doc(s), ${memDel.deletedCount ?? 0} member(s); org deleted=${orgDel.deletedCount ?? 0}`,
  )
  return { workspaces: wsIds.length, members: memDel.deletedCount ?? 0, scopedDocs }
}
