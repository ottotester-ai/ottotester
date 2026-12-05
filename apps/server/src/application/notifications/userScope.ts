/**
 * "Which events is a user EVER a potential recipient of?"
 *
 * Drives the Settings → Notifications matrix UI (don't show rows
 * the user can't receive) and the PUT validation (reject writes to
 * out-of-scope events as defense-in-depth — a stale frontend build
 * shouldn't be able to poison the pref doc with rows that have no
 * runtime meaning).
 *
 * Resolution model: a user is in-scope for an event if they could
 * EVER be a recipient under that event's scope kind. We don't
 * narrow by per-event context (e.g. "is this user in workspace X")
 * — the matrix is a per-user surface, not a per-workspace surface,
 * and we use the user's BEST role across all workspaces / orgs to
 * decide visibility. This matches ADR 0012's "Per-user only in v1"
 * decision (no per-workspace preferences in scope).
 *
 * Concrete per-scope-kind logic:
 *   - `superadmin`     → in-scope iff `user.isSuperadmin`
 *   - `workspace:[r]`  → in-scope iff user has any workspace where
 *                        their role ∈ r (anywhere they're a member)
 *   - `org:[r]`        → in-scope iff user has any org with role ∈ r
 *   - `team`           → in-scope if user is a member of any team
 *                        (the matrix doesn't know which team)
 *   - `creatorAndTeam` → in-scope for every user (anyone can create
 *                        an entity and become eligible)
 */
import {
  EVENT_METADATA,
  type NotificationEventMetadata,
} from './events/metadata.js'
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { NotificationScope } from './events/scope.js'
import * as workspaceMembershipRepo from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import * as orgRepo from '@server/domain/orgs/orgRepository.js'
import * as teamMembershipRepo from '@server/domain/teams/teamMembershipRepository.js'
import { listSuperadminUserIds } from '@server/infrastructure/auth/superadminBootstrap.js'
import {
  WORKSPACE_ROLE_RANK,
  type WorkspaceRole,
} from '@server/db/models/WorkspaceMembership.js'
import type { OrgRole } from '@server/db/models/Org.js'

/** A snapshot of the user's role facts used for scope visibility
 * checks. Captured once per request so a single matrix render
 * doesn't issue N repo calls. */
export interface UserScopeFacts {
  isSuperadmin: boolean
  /** Set of every workspace role the user holds anywhere (direct or
   * via team grant). Used by `workspace:[roles]` scope visibility. */
  workspaceRoles: Set<WorkspaceRole>
  /** Set of every org role the user holds anywhere. Used by
   * `org:[roles]` scope visibility. */
  orgRoles: Set<string>
  /** True if the user belongs to at least one team. Used by `team`
   * scope visibility (which doesn't know which team in matrix
   * context). */
  hasAnyTeamMembership: boolean
}

export async function loadUserScopeFacts(userId: string): Promise<UserScopeFacts> {
  // Issue lookups in parallel — they're independent and the route
  // layer's overall budget for the matrix GET is small. Superadmin
  // membership check uses the existing list-and-include helper
  // (Better Auth doesn't surface the flag on UserRow today).
  const [superadminIds, directMemberships, orgs, teamIds] = await Promise.all([
    listSuperadminUserIds(),
    workspaceMembershipRepo.listDirectMembershipsForUser(userId),
    orgRepo.listOrgsForUser(userId),
    teamMembershipRepo.listTeamsForUser(userId),
  ])

  const isSuperadmin = superadminIds.includes(userId)

  const workspaceRoles = new Set<WorkspaceRole>()
  for (const m of directMemberships) {
    workspaceRoles.add(m.role as WorkspaceRole)
  }
  // Team-mediated grants also count for matrix visibility — if the
  // user gets `admin` on a workspace via a team, they should see
  // workspace:[admin] events in the matrix. Lookups for each team
  // are independent → fire in parallel so a user on N teams doesn't
  // pay serialized latency on every matrix GET / PUT.
  if (teamIds.length > 0) {
    const grantsPerTeam = await Promise.all(
      teamIds.map((teamId) => workspaceMembershipRepo.listMembershipsForTeam(teamId)),
    )
    for (const grants of grantsPerTeam) {
      for (const g of grants) {
        workspaceRoles.add(g.role as WorkspaceRole)
      }
    }
  }

  const orgRoles = new Set<string>()
  for (const o of orgs) {
    orgRoles.add(o.role)
  }

  // Org-owner implicit workspace `admin`. The auth middleware
  // (`infrastructure/auth/middleware.ts:531-537`) grants org owners
  // an implicit workspace-admin role at request time, regardless of
  // whether they have an explicit `WorkspaceMembership` doc. This
  // facts loader must mirror that — otherwise an org owner with no
  // explicit workspace memberships sees ZERO workspace-scoped
  // events in their Notifications matrix (no row for `run.failed`,
  // `run.regressed`, `run.completed`), even though they ARE in fact
  // in-scope to receive them.
  //
  // The implicit-admin path means org owners always have at LEAST
  // workspace-admin visibility; explicit memberships + team grants
  // can only add MORE role values, never remove this baseline.
  if (orgRoles.has('owner')) {
    workspaceRoles.add('admin')
  }

  return {
    isSuperadmin,
    workspaceRoles,
    orgRoles,
    hasAnyTeamMembership: teamIds.length > 0,
  }
}

/** Visibility predicate. Returns true if the user could ever be
 * a recipient of an event with this scope. */
export function isScopeVisibleToUser(
  scope: NotificationScope,
  facts: UserScopeFacts,
): boolean {
  switch (scope.kind) {
    case 'superadmin':
      return facts.isSuperadmin
    case 'workspace':
      return scope.roles.some((r) => facts.workspaceRoles.has(r))
    case 'org':
      return scope.roles.some((r) => facts.orgRoles.has(r as never))
    case 'team':
      return facts.hasAnyTeamMembership
    case 'creatorAndTeam':
      // Anyone can be a creator → anyone is potentially in-scope.
      return true
  }
}

/** Settings-matrix backing query: every event metadata the user
 * should see a row for. Stable sort by group + label for UI
 * determinism. */
export async function listEventsInScopeForUser(
  userId: string,
): Promise<NotificationEventMetadata[]> {
  const facts = await loadUserScopeFacts(userId)
  const visible = Object.values(EVENT_METADATA).filter((meta) =>
    isScopeVisibleToUser(meta.scope, facts),
  )
  visible.sort((a, b) => {
    if (a.group !== b.group) return a.group.localeCompare(b.group)
    return a.label.localeCompare(b.label)
  })
  return visible
}

/** PUT validator: does this user have visibility on this event?
 * Loads the facts once if not provided. Defense-in-depth — the
 * matrix UI already hides the row, but a stale build / hand-crafted
 * POST can still try, and we reject. */
export async function isEventVisibleToUser(
  userId: string,
  eventType: NotificationEventType,
  cachedFacts?: UserScopeFacts,
): Promise<boolean> {
  const facts = cachedFacts ?? (await loadUserScopeFacts(userId))
  const meta = EVENT_METADATA[eventType]
  if (!meta) return false
  return isScopeVisibleToUser(meta.scope, facts)
}

/** One role the viewer holds on a named workspace or org. The `role`
 * stays the raw enum value (`'admin'`, `'owner'`, …) — the frontend
 * maps it to plain-language copy ("Workspace Admin", "Org Owner") so
 * the customer-facing wording lives in one place and the API stays a
 * stable typed contract. */
export interface RoleContextEntry {
  /** Display name of the workspace / org the role is held on. */
  name: string
  /** Role enum value the user holds on that entity. */
  role: string
}

/** The viewer's resolved role context, surfaced on the Notifications
 * settings screen so the operator can see WHY a given set of events
 * appears (making the role derivation visible).
 *
 * Each list holds only roles the viewer actually has, so the frontend
 * renders a badge per real role and never invents one. An empty
 * context (no workspaces, no orgs, not a Global Admin) is possible for
 * a brand-new user and renders no strip. */
export interface UserRoleContext {
  /** Workspaces the viewer can reach via a direct or team-mediated
   * membership, with their best role on each. Org-owner *implicit*
   * workspace-admin reach is deliberately NOT expanded into a
   * per-workspace entry here — an owner of an org with many
   * workspaces would otherwise flood the strip with one badge per
   * workspace. The `orgs` entry (Org Owner) already explains that
   * reach, and the per-group badge on the Runs section names the
   * workspace scope independently. */
  workspaces: RoleContextEntry[]
  /** Orgs the viewer belongs to, with their role on each. */
  orgs: RoleContextEntry[]
  /** True iff the viewer is on the superadmin allowlist. Surfaced as
   * the "Global Admin" badge — never the word "superadmin" in UI. */
  isGlobalAdmin: boolean
}

/** "Describe my roles" — the serializable role context behind the
 * Notifications screen's role-context strip. Resolves
 * entity NAMES (not just ids) so the strip reads "Workspace Admin ·
 * Acme Web" rather than a bare id.
 *
 * Sibling of `loadUserScopeFacts`: that helper collapses roles into
 * flat Sets for the visibility predicate, deliberately discarding
 * which workspace each role came from. This helper needs the per-
 * workspace breakdown + names, so it issues its own reads rather than
 * forcing the facts loader to carry data its consumers don't use. The
 * two share the same source rows (direct memberships, team grants,
 * orgs, the superadmin allowlist); merging them would couple two
 * different projections for no real saving on a cold settings read. */
export async function describeRolesForUser(userId: string): Promise<UserRoleContext> {
  const [superadminIds, directMemberships, teamIds, orgs] = await Promise.all([
    listSuperadminUserIds(),
    workspaceMembershipRepo.listDirectMembershipsForUser(userId),
    teamMembershipRepo.listTeamsForUser(userId),
    orgRepo.listOrgsForUser(userId),
  ])

  // Best workspace role per workspace, across direct grants and every
  // team-mediated grant (a user can reach a workspace through several
  // teams). MAX wins — same resolution rule the middleware applies.
  const roleByWorkspace = new Map<string, WorkspaceRole>()
  const consider = (workspaceId: string, role: WorkspaceRole) => {
    const current = roleByWorkspace.get(workspaceId)
    if (!current || WORKSPACE_ROLE_RANK[role] > WORKSPACE_ROLE_RANK[current]) {
      roleByWorkspace.set(workspaceId, role)
    }
  }
  for (const m of directMemberships) consider(m.workspaceId, m.role as WorkspaceRole)
  if (teamIds.length > 0) {
    const grantsPerTeam = await Promise.all(
      teamIds.map((teamId) => workspaceMembershipRepo.listMembershipsForTeam(teamId)),
    )
    for (const grants of grantsPerTeam) {
      for (const g of grants) consider(g.workspaceId, g.role as WorkspaceRole)
    }
  }

  // Resolve workspace names in one batched read; drop any workspace
  // that no longer resolves (deleted out from under a stale grant).
  const workspaceDocs = await workspaceRepo.findManyByIds([...roleByWorkspace.keys()])
  const nameByWorkspace = new Map(workspaceDocs.map((w) => [w._id, w.name]))
  const workspaces: RoleContextEntry[] = []
  for (const [workspaceId, role] of roleByWorkspace) {
    const name = nameByWorkspace.get(workspaceId)
    if (name) workspaces.push({ name, role })
  }
  workspaces.sort((a, b) => a.name.localeCompare(b.name))

  const orgEntries: RoleContextEntry[] = orgs
    .map((o) => ({ name: o.name, role: o.role as OrgRole }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return {
    workspaces,
    orgs: orgEntries,
    isGlobalAdmin: superadminIds.includes(userId),
  }
}
