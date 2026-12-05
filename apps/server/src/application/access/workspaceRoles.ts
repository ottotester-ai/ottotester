/**
 * Workspace-access resolution — single source of truth for "which
 * workspaces can this user reach, and at what role?"
 *
 * Three resolution passes; MAX role wins (matches the
 * `requireWorkspaceMember` middleware exactly):
 *   1. Direct `WorkspaceMembership` grants.
 *   2. Team-mediated grants — max role across every team the user is
 *      in that holds a grant on the workspace.
 *   3. Org-Owner implicit reach — `admin` on every workspace in an
 *      org the user owns (the break-glass path).
 *
 * Scoped to the ACTIVE (non-soft-deleted) workspaces the caller
 * passes in, in the user's ACTIVE orgs — the same reachability
 * surface `requireWorkspaceMember` enforces. A workspace appearing in
 * the returned map is therefore one the user can actually open; a
 * workspace absent from it would 403 at the middleware.
 *
 * The caller passes `orgs` and `activeWorkspaces` rather than the
 * resolver re-fetching them: every call site (`/api/me`,
 * `/workspaces/me`, `/workspaces`) already needs those collections
 * for its own response, so taking them as parameters avoids a
 * duplicate Mongo round-trip per request. The resolver still owns the
 * per-user membership/team lookups, which no caller needs separately.
 *
 * Why this lives in `application/`: it orchestrates the
 * workspaceMemberships + teams domain repos into a cross-cutting
 * answer that `/api/me` and `/workspaces/*` both consume.
 */
import {
  listDirectMembershipsForUser,
  listTeamGrantsForWorkspaces,
  maxRole,
  type WorkspaceRole,
} from '@server/domain/workspaces/memberships/index.js'
import { listTeamsForUser } from '@server/domain/teams/index.js'

/** Minimal shape the resolver needs from a user's org row. */
export interface UserOrgRef {
  _id: string
  /** The user's role in this org — `'owner'` triggers Pass 3. */
  role: string
}

/** Minimal shape the resolver needs from an active workspace row. */
export interface ActiveWorkspaceRef {
  _id: string
  orgId: string
}

/** Resolve the user's effective workspace roles.
 *
 * @param userId            The user.
 * @param orgs              The user's ACTIVE orgs (with their role).
 * @param activeWorkspaces  The ACTIVE workspaces in those orgs.
 *
 * Returns a `{ [workspaceId]: WorkspaceRole }` map covering only the
 * workspaces the user can actually reach. A user with no orgs, or no
 * workspace grants of any kind, gets an empty map. */
export async function resolveWorkspaceRolesForUser(
  userId: string,
  orgs: readonly UserOrgRef[],
  activeWorkspaces: readonly ActiveWorkspaceRef[],
): Promise<Record<string, WorkspaceRole>> {
  if (orgs.length === 0) return {}

  const activeWsIds = new Set(activeWorkspaces.map((w) => w._id))
  const activeOwnerOrgIds = new Set(
    orgs.filter((o) => o.role === 'owner').map((o) => o._id),
  )

  // Index workspaces by org once, so the team-grant pass below is a
  // map lookup per org instead of a full `activeWorkspaces` scan per
  // org (O(orgs + workspaces) total, not O(orgs × workspaces)).
  const wsIdsByOrg = new Map<string, string[]>()
  for (const w of activeWorkspaces) {
    const arr = wsIdsByOrg.get(w.orgId) ?? []
    arr.push(w._id)
    wsIdsByOrg.set(w.orgId, arr)
  }

  // Per-workspace candidate roles, finalized via maxRole at the end.
  // Each pass contributes independently. `pushRole` drops anything
  // not in an active workspace.
  const rolesByWs = new Map<string, WorkspaceRole[]>()
  const pushRole = (wsId: string, role: WorkspaceRole) => {
    if (!activeWsIds.has(wsId)) return
    const arr = rolesByWs.get(wsId) ?? []
    arr.push(role)
    rolesByWs.set(wsId, arr)
  }

  // Pass 1 — direct user grants.
  const directGrants = await listDirectMembershipsForUser(userId)
  for (const grant of directGrants) {
    pushRole(grant.workspaceId, grant.role)
  }

  // Pass 2 — team-mediated grants. Two indexed queries per org
  // (listTeamsForUser + listTeamGrantsForWorkspaces); total Mongo
  // work is O(orgs), not O(orgs × workspaces).
  for (const org of orgs) {
    const userTeamIds = await listTeamsForUser(userId, org._id)
    if (userTeamIds.length === 0) continue
    const orgWorkspaceIds = wsIdsByOrg.get(org._id) ?? []
    if (orgWorkspaceIds.length === 0) continue
    const teamGrants = await listTeamGrantsForWorkspaces(orgWorkspaceIds, userTeamIds)
    for (const g of teamGrants) {
      pushRole(g.workspaceId, g.role)
    }
  }

  // Pass 3 — Owner implicit. Always 'admin', always wins.
  for (const ws of activeWorkspaces) {
    if (activeOwnerOrgIds.has(ws.orgId)) {
      pushRole(ws._id, 'admin')
    }
  }

  const out: Record<string, WorkspaceRole> = {}
  for (const [wsId, candidates] of rolesByWs) {
    const resolved = maxRole(candidates)
    if (resolved) out[wsId] = resolved
  }
  return out
}
