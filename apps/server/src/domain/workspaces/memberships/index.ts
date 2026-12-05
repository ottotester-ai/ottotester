/**
 * `domain/workspaces/memberships/` — owns the WorkspaceMembership
 * entity end-to-end. The sole positive permission seam at the
 * workspace tier (ADR 0010).
 *
 * Public surface:
 *
 *   • `workspaceMembershipRepository` — centralized access to the
 *     `WorkspaceMembership` Mongoose model. Repo-shape matches
 *     `domain/workspaces/workspaceRepository.ts` (named function
 *     exports, no class). Grant / update-role / revoke enforce the
 *     at-least-one-Admin invariant and the unique-(workspace,
 *     subject) invariant.
 *
 *   • Cascade helpers (`cascade.ts`) — `cascadeOnWorkspaceHardDelete`,
 *     `cascadeOnOrgMemberRemoval`, `cascadeOnTeamDelete`. Called by
 *     upstream deleters (workspace-delete, org-member-removal route,
 *     team-delete route). Cascades are caller-audited (the
 *     route writes a single summary audit row alongside the parent
 *     action).
 *
 *   • Typed errors — `LastWorkspaceAdminError` and
 *     `WorkspaceMembershipAlreadyExistsError`. Route handlers
 *     translate these to friendly 409 bodies instead of the raw
 *     Mongo duplicate-key shape.
 *
 *   • `maxRole(roles)` — the union/max resolution rule. The auth
 *     middleware uses it to combine a person's direct grant, the
 *     grants of their teams and an org Owner's implicit admin. Owned by
 *     this module so the resolution rule has a single source of truth.
 *
 * Layering rule: external imports of the `WorkspaceMembership`
 * Mongoose model from `db/models/WorkspaceMembership.ts` are
 * forbidden. Add new query / write shapes to this module.
 */

export type {
  IWorkspaceMembership,
  WorkspaceRole,
  GrantSubjectType,
  GrantOrigin,
} from '@server/db/models/WorkspaceMembership.js'

export {
  WORKSPACE_ROLES,
  WORKSPACE_ROLE_RANK,
} from '@server/db/models/WorkspaceMembership.js'

export type { GrantMembershipInput } from './workspaceMembershipRepository.js'

export {
  LastWorkspaceAdminError,
  WorkspaceMembershipAlreadyExistsError,
  WorkspaceMembershipNotFoundError,
  getDirectMembershipForUser,
  getMembership,
  listMembershipsForWorkspace,
  listDirectMembershipsForUser,
  listMembershipsForTeam,
  listTeamGrantsForWorkspace,
  listTeamGrantsForWorkspaces,
  countWorkspaceUserAdmins,
  grantMembership,
  updateMembershipRole,
  revokeMembership,
  maxRole,
} from './workspaceMembershipRepository.js'

export {
  cascadeOnWorkspaceHardDelete,
  cascadeOnOrgHardDelete,
  cascadeOnOrgMemberRemoval,
  cascadeOnTeamDelete,
} from './cascade.js'
