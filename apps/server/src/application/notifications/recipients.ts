/**
 * Recipient resolution for fan-out notifications (ADR 0012).
 *
 * Some events (run.failed, run.regressed, member.invited) fan out
 * to every user with access to a workspace. "Access" includes both
 * direct user memberships AND users reached via a team grant on
 * that workspace. The fan-out helper resolves the union and
 * deduplicates before notify() is called per-user — the cost is
 * O(memberships + team-memberships), small.
 *
 * Sits in `application/` rather than `domain/` because it composes
 * two repositories (workspaceMembershipRepository +
 * teamMembershipRepository) for a use-case purpose. The domain
 * repos stay single-purpose.
 */
import * as workspaceMembershipRepo from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import * as teamMembershipRepo from '@server/domain/teams/teamMembershipRepository.js'
import * as orgRepo from '@server/domain/orgs/orgRepository.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import { listSuperadminUserIds } from '@server/infrastructure/auth/superadminBootstrap.js'
import type { NotificationScope } from './events/scope.js'
import type { WorkspaceRole } from '@server/db/models/WorkspaceMembership.js'
import type { OrgRole } from '@server/db/models/Org.js'

/** Every userId that has direct or team-mediated access to a
 * workspace. Deduplicated. Order is undefined (caller shouldn't
 * depend on it).
 *
 * Includes inactive memberships only insofar as the underlying repo
 * does — `listMembershipsForWorkspace` returns everything; if a
 * future revocation soft-deletes, that filter belongs in the repo,
 * not here. For v1 the workspace membership model is hard-delete on
 * revoke (the row is gone), so no filtering needed at this layer. */
export async function resolveWorkspaceMemberUserIds(
  workspaceId: string,
): Promise<string[]> {
  const memberships = await workspaceMembershipRepo.listMembershipsForWorkspace(workspaceId)

  const userIds = new Set<string>()
  const teamIds: string[] = []
  for (const m of memberships) {
    if (m.subjectType === 'user') {
      userIds.add(m.subjectId)
    } else if (m.subjectType === 'team') {
      teamIds.push(m.subjectId)
    }
  }

  if (teamIds.length > 0) {
    // listTeamMembers returns one team's members; loop per team
    // because the repo doesn't expose a batched variant. For a
    // workspace with a handful of team grants this is fine; if it
    // ever shows up in profiles, add a batched
    // listMembersForTeams(ids) at the team-repo layer rather than
    // workaround here.
    const perTeam = await Promise.all(teamIds.map(id => teamMembershipRepo.listTeamMembers(id)))
    for (const members of perTeam) {
      for (const tm of members) {
        userIds.add(tm.userId)
      }
    }
  }

  return Array.from(userIds)
}

// ── Scoped recipient resolvers (role-scoping) ─────────────

/** Context the per-event-fire scope resolver needs. Different scope
 * kinds use different subsets; the resolver picks what it needs.
 *
 * `workspaceId` — required for workspace and creatorAndTeam scopes
 *   (the workspace the event fires in).
 * `orgId` — required for org scope (the org the event fires in).
 * `creatorUserId` — required for creatorAndTeam (the entity author).
 * `teamId` — required for direct team scope.
 */
export interface RecipientContext {
  workspaceId?: string
  orgId?: string
  creatorUserId?: string
  teamId?: string
}

/** Recipient set for a single event fire, deduplicated. Empty array
 * means no one is eligible (the dispatcher treats this as a quiet
 * no-op — not an error). */
export async function resolveScopedRecipients(
  scope: NotificationScope,
  ctx: RecipientContext,
): Promise<string[]> {
  switch (scope.kind) {
    case 'superadmin':
      return resolveSuperadminRecipients()

    case 'workspace':
      if (!ctx.workspaceId) {
        console.warn('[notifications] workspace-scoped event fired without workspaceId — no recipients')
        return []
      }
      return resolveWorkspaceRoleRecipients(ctx.workspaceId, scope.roles)

    case 'org':
      if (!ctx.orgId) {
        console.warn('[notifications] org-scoped event fired without orgId — no recipients')
        return []
      }
      return resolveOrgRoleRecipients(ctx.orgId, scope.roles)

    case 'team':
      if (!ctx.teamId) {
        console.warn('[notifications] team-scoped event fired without teamId — no recipients')
        return []
      }
      return resolveTeamRecipients(ctx.teamId)

    case 'creatorAndTeam':
      if (!ctx.creatorUserId) {
        console.warn('[notifications] creatorAndTeam event fired without creatorUserId — no recipients')
        return []
      }
      if (!ctx.workspaceId) {
        console.warn('[notifications] creatorAndTeam event fired without workspaceId — only creator notified')
        return [ctx.creatorUserId]
      }
      return resolveCreatorAndTeamRecipients(ctx.creatorUserId, ctx.workspaceId)
  }
}

async function resolveSuperadminRecipients(): Promise<string[]> {
  return listSuperadminUserIds()
}

/** Users with at least one of the named roles on this workspace.
 * Resolves direct user memberships AND team-mediated grants: a team
 * grant with role `admin` makes every team member an admin on the
 * workspace for this purpose. */
async function resolveWorkspaceRoleRecipients(
  workspaceId: string,
  roles: readonly WorkspaceRole[],
): Promise<string[]> {
  const memberships = await workspaceMembershipRepo.listMembershipsForWorkspace(workspaceId)
  const roleSet = new Set<WorkspaceRole>(roles)

  const userIds = new Set<string>()
  const teamRolePromises: Array<Promise<void>> = []
  for (const m of memberships) {
    if (!roleSet.has(m.role as WorkspaceRole)) continue
    if (m.subjectType === 'user') {
      userIds.add(m.subjectId)
    } else if (m.subjectType === 'team') {
      teamRolePromises.push(
        teamMembershipRepo.listTeamMembers(m.subjectId).then((members) => {
          for (const tm of members) userIds.add(tm.userId)
        }),
      )
    }
  }
  await Promise.all(teamRolePromises)

  // Org-owner implicit workspace `admin` (an org owner once opted
  // in to the run.completed email via Settings but received no
  // email). The auth middleware
  // (`infrastructure/auth/middleware.ts:531-537`) grants org
  // owners admin on every workspace in their org without
  // requiring an explicit `WorkspaceMembership` doc. The
  // notification matrix already mirrored this for
  // VISIBILITY (so the row appears); this resolver mirrors it
  // for ACTUAL DELIVERY (so the email arrives) — same
  // implicit-admin rule, three places.
  //
  // Scoped to events whose role set includes 'admin'. Events
  // restricted to e.g. 'tester' only don't grant the implicit
  // path (an org owner isn't an implicit tester).
  if (roleSet.has('admin')) {
    const workspace = await workspaceRepo.getWorkspaceByIdActive(workspaceId)
    if (workspace) {
      const orgMembers = await orgRepo.listMembersWithRoleForOrg(workspace.orgId)
      for (const m of orgMembers) {
        if (m.role === 'owner') userIds.add(m.userId)
      }
    }
  }

  return Array.from(userIds)
}

async function resolveOrgRoleRecipients(
  orgId: string,
  roles: readonly OrgRole[],
): Promise<string[]> {
  // Better Auth's `members` collection stores `{userId, organizationId,
  // role}` per row. Org repo already exposes a "member userIds for
  // org" helper but it doesn't filter by role; we filter here.
  const roleSet = new Set<OrgRole>(roles)
  const all = await orgRepo.listMembersWithRoleForOrg(orgId)
  const userIds = new Set<string>()
  for (const { userId, role } of all) {
    if (roleSet.has(role)) userIds.add(userId)
  }
  return Array.from(userIds)
}

async function resolveTeamRecipients(teamId: string): Promise<string[]> {
  const members = await teamMembershipRepo.listTeamMembers(teamId)
  const userIds = new Set<string>()
  for (const m of members) userIds.add(m.userId)
  return Array.from(userIds)
}

/** Creator + members of every team the creator is in that ALSO has
 * a grant on the workspace. Workspace boundary matters — without
 * it, a creator's team-mates in another workspace would get notified
 * about a schedule failure they have no access to investigate.
 *
 * The creator is included only while they can still open the workspace:
 * a direct member, on a team granted to it, or an owner of its org (who
 * reaches every workspace in it). A schedule's creator was writable
 * through its update route before that route refused it, and a creator
 * who has since left the workspace should not keep getting its alerts. */
async function resolveCreatorAndTeamRecipients(
  creatorUserId: string,
  workspaceId: string,
): Promise<string[]> {
  const userIds = new Set<string>()

  // listTeamsForUser returns team-id strings directly (it's the
  // auth middleware's hot path — flat shape avoids per-request
  // object allocation).
  const teamIds = await teamMembershipRepo.listTeamsForUser(creatorUserId)

  // Keep only teams that have a workspace grant — filters out teams
  // the creator is in but that don't apply to this workspace.
  const grants = teamIds.length > 0
    ? await workspaceMembershipRepo.listTeamGrantsForWorkspace(workspaceId, teamIds)
    : []
  const grantedTeamIds = new Set(grants.map((g) => g.subjectId))

  if (grantedTeamIds.size > 0 || (await canOpenWorkspaceDirectly(creatorUserId, workspaceId))) {
    userIds.add(creatorUserId)
  }
  if (grantedTeamIds.size === 0) return Array.from(userIds)

  const memberLists = await Promise.all(
    Array.from(grantedTeamIds).map((id) => teamMembershipRepo.listTeamMembers(id)),
  )
  for (const list of memberLists) {
    for (const tm of list) userIds.add(tm.userId)
  }
  return Array.from(userIds)
}

/** True when `userId` can open the workspace without a team: a direct
 * member, or an owner of the workspace's org. */
async function canOpenWorkspaceDirectly(userId: string, workspaceId: string): Promise<boolean> {
  if (await workspaceMembershipRepo.getDirectMembershipForUser(workspaceId, userId)) return true
  const workspace = await workspaceRepo.getWorkspaceByIdActive(workspaceId)
  if (!workspace) return false
  return (await orgRepo.getMemberRoleInActiveOrg(workspace.orgId, userId)) === 'owner'
}
