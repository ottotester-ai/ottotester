/**
 * `application/access/` — workspace + global-tier access resolution.
 *
 * Orchestrates the org / workspace / membership / team domain repos
 * into the one question every workspace-scoped surface needs: "which
 * workspaces can this user reach, at what role?" See
 * `workspaceRoles.ts` for the resolution rules.
 *
 * Also home to the cross-collection projection helpers for
 * superadmin grants — sees both the grant repo and
 * the Better-Auth-owned `users` collection, which is exactly the
 * "orchestration across a domain boundary" shape `application/`
 * owns.
 *
 * And home to the check every workspace write runs on the ids it names
 * (`workspaceReferences.ts`): that an app, variant, CI connection, suite
 * or test it points at is in the same workspace. Routes import that file
 * directly rather than through this index, which would load the
 * membership and team models into every route that saves an id.
 */
export { resolveWorkspaceRolesForUser } from './workspaceRoles.js'
export {
  projectGrantOnUserFlag,
  clearGrantOnUserFlag,
} from './superadminGrantUserSync.js'
