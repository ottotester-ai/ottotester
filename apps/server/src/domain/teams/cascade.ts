/**
 * Team cascade helpers.
 *
 * Mirrors `domain/workspaces/memberships/cascade.ts`. Each helper is
 * the "stuff to do to teams/teamMembers when something else gets
 * deleted" — kept here so the team module owns its own cleanup
 * logic and upstream deleters just call one helper.
 *
 * Caller composition:
 *
 *   - team delete       → `cascadeOnTeamDelete(teamId)` (this file)
 *                         + `cascadeOnTeamDelete(teamId)` from
 *                         `domain/workspaces/memberships/cascade.ts`
 *                         + `deleteTeam(teamId)` from `teamRepository`
 *
 *   - org-member remove → `cascadeOnOrgMemberRemoval(userId, orgId)`
 *                         (this file)
 *                         + `cascadeOnOrgMemberRemoval(userId,
 *                         workspaceIdsInOrg)` from
 *                         `domain/workspaces/memberships/cascade.ts`
 *                         + `auth.api.removeMember(...)` (Better
 *                         Auth org-plugin)
 *
 * The helpers themselves do NOT write audit rows — the caller
 * decides whether to audit as one summary row or per-row. The
 * routes use a single summary row on the parent action; the meta
 * carries the removed count.
 */
import { TeamMember } from '@server/db/models/TeamMember.js'
import { Team } from '@server/db/models/Team.js'

/** Remove every TeamMember row for this team. The Team row itself
 * is removed by `teamRepository.deleteTeam` after this helper
 * (route composition; see jsdoc above). Returns the count for the
 * caller's audit/log line. */
export async function cascadeOnTeamDelete(
  teamId: string,
): Promise<{ removed: number }> {
  const r = await TeamMember.deleteMany({ teamId }).exec()
  return { removed: r.deletedCount ?? 0 }
}

/** Remove every TeamMember row for this user within teams of the
 * given org. Mirrors `cascadeOnOrgMemberRemoval` in
 * `domain/workspaces/memberships/cascade.ts`.
 *
 * The two-query implementation (find this user's team ids, narrow
 * to teams in this org, then deleteMany on the narrowed set) is
 * intentional — the TeamMember collection doesn't carry `orgId`
 * itself, so the scoping happens via a Team-collection lookup. Both
 * queries are indexed (`userId` on TeamMember, `orgId` on Team).
 *
 * Returns the affected team ids so the caller can include them in
 * audit meta (the routes do exactly that — the org-member-removed
 * audit row carries the count and the affected team ids). */
export async function cascadeOnOrgMemberRemoval(
  userId: string,
  orgId: string,
): Promise<{ removed: number; affectedTeamIds: string[] }> {
  // First, every team this user belongs to (across all orgs). Lean
  // generic typed to the projection so the in-memory shape matches
  // what the query actually returns.
  const memberships = await TeamMember.find({ userId })
    .select({ _id: 1, teamId: 1 })
    .lean<Array<{ _id: string; teamId: string }>>()
  if (memberships.length === 0) {
    return { removed: 0, affectedTeamIds: [] }
  }
  const candidateTeamIds = memberships.map((m) => m.teamId)
  // Narrow to teams in this org — TeamMember doesn't carry orgId so
  // the scoping happens via the Team collection.
  const inOrg = await Team.find({ _id: { $in: candidateTeamIds }, orgId })
    .select({ _id: 1 })
    .lean<Array<{ _id: string }>>()
  if (inOrg.length === 0) {
    return { removed: 0, affectedTeamIds: [] }
  }
  // Set-based membership check — `.includes()` inside `.filter()`
  // would be O(memberships × teamIdsInOrg); a Set keeps it linear in
  // memberships.
  const teamIdsInOrg = new Set(inOrg.map((t) => t._id))
  const targetIds = memberships
    .filter((m) => teamIdsInOrg.has(m.teamId))
    .map((m) => m._id)
  if (targetIds.length === 0) {
    return { removed: 0, affectedTeamIds: [] }
  }
  const r = await TeamMember.deleteMany({ _id: { $in: targetIds } }).exec()
  return {
    removed: r.deletedCount ?? 0,
    affectedTeamIds: Array.from(teamIdsInOrg),
  }
}
