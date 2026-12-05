/**
 * `domain/teams/` — owns the Team and TeamMember entities end-to-end
 * (see ADR 0010).
 *
 * Public surface:
 *
 *   • `teamRepository` — centralized access to the `Team` Mongoose
 *     model. CRUD + the typed errors (`TeamNameAlreadyExistsError`,
 *     `TeamNotFoundError`) that route handlers translate to friendly
 *     409 / 404 bodies.
 *
 *   • `teamMembershipRepository` — centralized access to the
 *     `TeamMember` Mongoose model. add / remove / list +
 *     `listTeamsForUser` — the hot path consumed by the auth
 *     middleware's team-mediated-grant resolution.
 *
 *   • Cascade helpers (`cascade.ts`) — `cascadeOnTeamDelete` (removes
 *     every TeamMember for the deleted team) and
 *     `cascadeOnOrgMemberRemoval` (removes every TeamMember for the
 *     removed user within teams of the affected org). Called by
 *     upstream deleters; the route writes a single summary audit row
 *     alongside the parent action.
 *
 * Layering rule: external imports of the `Team` and `TeamMember`
 * Mongoose models from `db/models/*.ts` are forbidden. Add new query
 * / write shapes to this module.
 */

export type { ITeam } from '@server/db/models/Team.js'
export type { ITeamMember } from '@server/db/models/TeamMember.js'

export type {
  CreateTeamInput,
  UpdateTeamInput,
} from './teamRepository.js'

export {
  TeamNameAlreadyExistsError,
  TeamNotFoundError,
  getTeamById,
  listTeamsInOrg,
  createTeam,
  updateTeam,
  deleteTeam,
} from './teamRepository.js'

export {
  TeamMembershipAlreadyExistsError,
  TeamMembershipNotFoundError,
  listTeamMembers,
  listTeamsForUser,
  addTeamMember,
  removeTeamMember,
} from './teamMembershipRepository.js'

export {
  cascadeOnTeamDelete,
  cascadeOnOrgMemberRemoval,
} from './cascade.js'
