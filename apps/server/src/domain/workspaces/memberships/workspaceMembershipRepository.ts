/**
 * WorkspaceMembership lifecycle and queries — the only module that
 * imports the `WorkspaceMembership` Mongoose model. Mirrors the
 * shape of `domain/workspaces/workspaceRepository.ts`.
 *
 * Full-replacement access model (ADR 0010): a row here is the sole
 * positive permission seam at the workspace tier, with one
 * structural exception (org Owners get implicit `admin` reach
 * resolved at the middleware seam). The repo does not implement the
 * implicit-Owner fallback — that's the middleware's job because it
 * crosses the workspace/org domain boundary. The repo's job is to
 * own the rows.
 *
 * A grant's subject is a user or a team (`subjectType`). Team grants
 * are stored here too, and the auth middleware reads them with
 * `listTeamGrantsForWorkspace` and combines them with a person's direct
 * grant through `maxRole`.
 *
 * At-least-one-Admin invariant: `revokeMembership` and
 * `updateMembershipRole` both refuse the operation if it would
 * leave the workspace with zero `admin`-role memberships. Only
 * direct user grants are counted, not admins who are one through a
 * team. Mirrors the at-least-one-Owner invariant at the org tier.
 */
import { randomUUID } from 'crypto'
import {
  WorkspaceMembership,
  type IWorkspaceMembership,
  type WorkspaceRole,
  type GrantSubjectType,
  type GrantOrigin,
  WORKSPACE_ROLE_RANK,
} from '@server/db/models/WorkspaceMembership.js'

// ── Types ────────────────────────────────────────────────────────────

export interface GrantMembershipInput {
  workspaceId: string
  subjectType: GrantSubjectType
  subjectId: string
  role: WorkspaceRole
  grantedBy: string
  grantedOrigin?: GrantOrigin
  /** Override the generated UUID. Tests + workspace-create
   * transaction. */
  _id?: string
}

/** Thrown when a write would violate the at-least-one-Admin
 * invariant on a workspace (the last `admin`-role membership can't
 * be revoked or demoted without promoting a successor first). The
 * route handlers translate this to a 409 with an explanatory body. */
export class LastWorkspaceAdminError extends Error {
  readonly workspaceId: string
  constructor(workspaceId: string) {
    super(
      `Cannot demote or revoke the last admin of workspace ${workspaceId}. ` +
        `Promote another member to admin first.`,
    )
    this.name = 'LastWorkspaceAdminError'
    this.workspaceId = workspaceId
  }
}

/** Thrown when grant would create a duplicate row for
 * `(workspaceId, subjectType, subjectId)`. The unique index also
 * catches this; the typed error gives the route a friendlier
 * 409 path that doesn't leak the Mongo error shape. */
export class WorkspaceMembershipAlreadyExistsError extends Error {
  constructor(workspaceId: string, subjectType: GrantSubjectType, subjectId: string) {
    super(
      `${subjectType} ${subjectId} already has a membership on workspace ${workspaceId}. ` +
        `Use updateMembershipRole to change the role.`,
    )
    this.name = 'WorkspaceMembershipAlreadyExistsError'
  }
}

/** Thrown when update / revoke target a `(workspace, subject)` pair
 * with no existing row. Routes catch and translate to 404. Throwing
 * (rather than returning a sentinel) is load-bearing for audit
 * correctness — the `auditedAction` wrapper records `result: 'failure'`
 * on a throw, but `result: 'success'` on a return-of-null. A review
 * once caught a silent success on not-found here. */
export class WorkspaceMembershipNotFoundError extends Error {
  readonly workspaceId: string
  readonly subjectType: GrantSubjectType
  readonly subjectId: string
  constructor(workspaceId: string, subjectType: GrantSubjectType, subjectId: string) {
    super(
      `No membership found for ${subjectType} ${subjectId} on workspace ${workspaceId}.`,
    )
    this.name = 'WorkspaceMembershipNotFoundError'
    this.workspaceId = workspaceId
    this.subjectType = subjectType
    this.subjectId = subjectId
  }
}

// ── Reads ─────────────────────────────────────────────────────────────

/** The user's direct WorkspaceMembership row for this workspace, or
 * null. Does NOT consult team-mediated grants or the implicit-Owner
 * fallback — callers needing the effective role go through the
 * middleware's resolver. */
export async function getDirectMembershipForUser(
  workspaceId: string,
  userId: string,
): Promise<IWorkspaceMembership | null> {
  return WorkspaceMembership.findOne({
    workspaceId,
    subjectType: 'user',
    subjectId: userId,
  }).exec()
}

/** Polymorphic point-lookup for a single `(workspace, subject)`
 * membership row, regardless of subject type. Used by the
 * polymorphic-subject PATCH / DELETE routes. Serves the unique
 * index on `(workspaceId, subjectType, subjectId)` as an O(1) point
 * read — replaces a previous in-memory filter over
 * `listMembershipsForTeam(subjectId)` that scaled with the number
 * of workspaces the team was granted into. */
export async function getMembership(
  workspaceId: string,
  subjectType: GrantSubjectType,
  subjectId: string,
): Promise<IWorkspaceMembership | null> {
  return WorkspaceMembership.findOne({ workspaceId, subjectType, subjectId }).exec()
}

/** Every membership row for this workspace — direct users and team
 * grants. Used by the workspace-members UI and the cascade helpers. */
export async function listMembershipsForWorkspace(
  workspaceId: string,
): Promise<IWorkspaceMembership[]> {
  return WorkspaceMembership.find({ workspaceId }).exec()
}

/** Every direct-user membership for this user. Drives the workspace
 * switcher and the org-member-removal cascade. Team-mediated grants
 * are NOT included — those are resolved per-workspace by joining
 * team membership to team grants. */
export async function listDirectMembershipsForUser(
  userId: string,
): Promise<IWorkspaceMembership[]> {
  return WorkspaceMembership.find({ subjectType: 'user', subjectId: userId }).exec()
}

/** Every membership row granted to a team. Used by the team-delete
 * cascade. */
export async function listMembershipsForTeam(
  teamId: string,
): Promise<IWorkspaceMembership[]> {
  return WorkspaceMembership.find({ subjectType: 'team', subjectId: teamId }).exec()
}

/** Every team-mediated membership on a workspace for any of the
 * given team ids. The hot path consumed by the auth middleware's
 * team-mediated-grant resolution — a single $in lookup
 * after the per-request `listTeamsForUser` returns the candidate
 * team set. Empty input is a no-op (no query, no result). */
export async function listTeamGrantsForWorkspace(
  workspaceId: string,
  teamIds: readonly string[],
): Promise<IWorkspaceMembership[]> {
  if (teamIds.length === 0) return []
  return WorkspaceMembership.find({
    workspaceId,
    subjectType: 'team',
    subjectId: { $in: [...teamIds] },
  }).exec()
}

/** Batch variant of `listTeamGrantsForWorkspace` — returns every
 * team-mediated membership across a set of workspaces for any of
 * the given team ids in a single $in lookup. Used by `/api/me`'s
 * workspaceRoles computation, where the per-workspace
 * loop was an N+1 pattern (one query per workspace × per org).
 * One batched query per org reduces /api/me's Mongo load to
 * O(orgs) instead of O(orgs × workspaces). */
export async function listTeamGrantsForWorkspaces(
  workspaceIds: readonly string[],
  teamIds: readonly string[],
): Promise<IWorkspaceMembership[]> {
  if (workspaceIds.length === 0 || teamIds.length === 0) return []
  return WorkspaceMembership.find({
    workspaceId: { $in: [...workspaceIds] },
    subjectType: 'team',
    subjectId: { $in: [...teamIds] },
  }).exec()
}

/** Count of direct-user `admin`-role memberships on the workspace.
 * Used to enforce the at-least-one-Admin invariant on demote /
 * revoke. Admins who are one only through a team are not counted, so
 * the check errs on the side of refusing. This helper is the single
 * place to widen if team-mediated admins should count. */
export async function countWorkspaceUserAdmins(workspaceId: string): Promise<number> {
  return WorkspaceMembership.countDocuments({
    workspaceId,
    subjectType: 'user',
    role: 'admin',
  }).exec()
}

/** Count of DISTINCT user subjects holding direct memberships across
 * the given workspaces. Drives the `maxUserAccounts`
 * limit dimension — one human counted once regardless of how many
 * workspaces they belong to, and team-mediated grants excluded so a
 * single team grant doesn't inflate the count.
 *
 * Mongo `distinct` returns the unique subjectId values; the array
 * length is the count. An empty input returns `0` without a query. */
export async function countDistinctUserSubjectsInWorkspaces(
  workspaceIds: readonly string[],
): Promise<number> {
  if (workspaceIds.length === 0) return 0
  const ids = await WorkspaceMembership.distinct('subjectId', {
    workspaceId: { $in: [...workspaceIds] },
    subjectType: 'user',
  })
  return ids.length
}

// ── Writes ────────────────────────────────────────────────────────────

/** Grant a fresh membership. Throws `WorkspaceMembershipAlreadyExistsError`
 * on duplicate. Caller is responsible for the audit row (the route
 * wraps in `auditedAction`). */
export async function grantMembership(
  input: GrantMembershipInput,
): Promise<IWorkspaceMembership> {
  const _id = input._id ?? randomUUID()
  try {
    const doc = await WorkspaceMembership.create({
      _id,
      workspaceId: input.workspaceId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      role: input.role,
      grantedBy: input.grantedBy,
      grantedOrigin: input.grantedOrigin ?? 'direct',
    })
    return doc
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new WorkspaceMembershipAlreadyExistsError(
        input.workspaceId,
        input.subjectType,
        input.subjectId,
      )
    }
    throw err
  }
}

/** Update an existing membership's role. Returns the updated doc;
 * throws `WorkspaceMembershipNotFoundError` if no row matched,
 * `LastWorkspaceAdminError` if the change would leave the workspace
 * with zero admins.
 *
 * **Race-window narrowing for the last-admin invariant.** The codebase
 * doesn't currently use Mongo transactions (no replica-set assumption
 * baked into the dev environment), so the count-then-act pattern has
 * a sliver where two concurrent admin demotions can both observe
 * another admin pre-update and then both commit, leaving zero admins.
 * To narrow this window:
 *   1. Apply the update atomically via `findOneAndUpdate` (with the
 *      filter constraining the pre-state to `role: 'admin'` when the
 *      change matters — only admin demotions trigger this path).
 *   2. Re-count admins post-update. If the invariant is violated,
 *      revert the row to `admin` and throw.
 * The remaining race is bounded to the post-update / pre-revert
 * window. A third concurrent reader could briefly see zero admins
 * before the revert lands, but the persisted-state invariant holds.
 * A full transactional fix lands once the codebase adopts replica-
 * set-aware sessions broadly.
 */
export async function updateMembershipRole(
  workspaceId: string,
  subjectType: GrantSubjectType,
  subjectId: string,
  newRole: WorkspaceRole,
): Promise<IWorkspaceMembership> {
  // Fast read: figure out whether this is the admin-demote path.
  const existing = await WorkspaceMembership.findOne({ workspaceId, subjectType, subjectId }).exec()
  if (!existing) {
    throw new WorkspaceMembershipNotFoundError(workspaceId, subjectType, subjectId)
  }

  const isAdminDemote =
    existing.subjectType === 'user' && existing.role === 'admin' && newRole !== 'admin'

  if (!isAdminDemote) {
    // Promotions and lateral moves can't violate the invariant — write
    // straight through.
    existing.role = newRole
    await existing.save()
    return existing
  }

  // Admin-demote path: atomic update + post-check + compensating revert.
  // The atomic update ensures we don't write on top of a concurrent
  // demotion (the filter pins `role: 'admin'`, so a racing demote that
  // already changed the role will cause this update to no-op).
  const updated = await WorkspaceMembership.findOneAndUpdate(
    { _id: existing._id, role: 'admin' },
    { $set: { role: newRole } },
    { returnDocument: 'after' },
  ).exec()
  if (!updated) {
    // Concurrent demote already changed this row. Re-read and return
    // the current state (caller's intent is satisfied — the role is
    // no longer admin) without reverting.
    const current = await WorkspaceMembership.findById(existing._id).exec()
    if (!current) {
      throw new WorkspaceMembershipNotFoundError(workspaceId, subjectType, subjectId)
    }
    return current
  }

  // Post-update invariant check
  const adminsLeft = await countWorkspaceUserAdmins(workspaceId)
  if (adminsLeft < 1) {
    // Compensating revert
    await WorkspaceMembership.updateOne({ _id: updated._id }, { $set: { role: 'admin' } }).exec()
    throw new LastWorkspaceAdminError(workspaceId)
  }
  return updated
}

/** Revoke a membership. Throws `WorkspaceMembershipNotFoundError`
 * if no row matched, `LastWorkspaceAdminError` if the revocation
 * would leave the workspace with zero admins.
 *
 * Race-window narrowing for admin revocation uses the same
 * delete-then-re-count-then-revert pattern documented on
 * `updateMembershipRole`. The revert path re-inserts the row with
 * its original `_id`, `subjectId`, role, and grant provenance so
 * a successful revoke followed by a failed-and-reverted concurrent
 * revoke is indistinguishable from "the second one never ran"
 * (modulo refreshed `createdAt`/`updatedAt` timestamps, a minor
 * cosmetic drift that doesn't affect correctness).
 */
export async function revokeMembership(
  workspaceId: string,
  subjectType: GrantSubjectType,
  subjectId: string,
): Promise<void> {
  if (subjectType === 'user') {
    const existing = await WorkspaceMembership.findOne({
      workspaceId,
      subjectType: 'user',
      subjectId,
    }).exec()
    if (!existing) {
      throw new WorkspaceMembershipNotFoundError(workspaceId, 'user', subjectId)
    }

    if (existing.role !== 'admin') {
      await existing.deleteOne()
      return
    }

    // Admin revocation: delete first, then re-count, revert if needed.
    // Same shape as updateMembershipRole's admin-demote path.
    await existing.deleteOne()
    const adminsLeft = await countWorkspaceUserAdmins(workspaceId)
    if (adminsLeft < 1) {
      // Compensating revert — re-insert preserving identity.
      await WorkspaceMembership.create({
        _id: existing._id,
        workspaceId: existing.workspaceId,
        subjectType: existing.subjectType,
        subjectId: existing.subjectId,
        role: existing.role,
        grantedBy: existing.grantedBy,
        grantedOrigin: existing.grantedOrigin,
        // createdAt/updatedAt will be regenerated; minor cosmetic drift.
      })
      throw new LastWorkspaceAdminError(workspaceId)
    }
    return
  }

  // Team revocation has no last-admin guard at the per-team level —
  // a team's removal from a workspace is always allowed; the
  // workspace at-least-one-Admin invariant is upheld by the
  // user-admin count above (a workspace whose only admin reach is
  // via a single team is a fragile design; team grants will revisit).
  const r = await WorkspaceMembership.deleteOne({
    workspaceId,
    subjectType: 'team',
    subjectId,
  }).exec()
  if ((r.deletedCount ?? 0) === 0) {
    throw new WorkspaceMembershipNotFoundError(workspaceId, 'team', subjectId)
  }
}

// ── Resolution helpers ───────────────────────────────────────────────

/** Pick the most-permissive role from a list. The auth middleware
 * passes it a person's direct grant, their teams' grants and an org
 * Owner's implicit admin. The helper lives here so the resolution rule
 * is unambiguously owned by the membership repo. */
export function maxRole(roles: readonly WorkspaceRole[]): WorkspaceRole | null {
  if (roles.length === 0) return null
  let best = roles[0]
  for (const r of roles) {
    if (WORKSPACE_ROLE_RANK[r] > WORKSPACE_ROLE_RANK[best]) best = r
  }
  return best
}

// ── Internals ────────────────────────────────────────────────────────

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}
