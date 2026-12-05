/**
 * `domain/workspaces/` — owns the Workspace entity end-to-end.
 *
 * Public surface:
 *
 *   • `workspaceRepository` — the centralized access point for the
 *     `Workspace` Mongoose model. Existing callers use named imports
 *     (`import { getWorkspaceByIdIncludingDeleted, ... } from
 *     '@server/domain/workspaces/workspaceRepository.js'`); function
 *     names (`getWorkspaceByIdActive`,
 *     `getWorkspaceByIdIncludingDeleted`, `softDeleteWorkspace`,
 *     `hardDeleteWorkspaceCascade`, etc.) were preserved verbatim
 *     during the move from `db/workspaceRepository.ts`.
 *
 *   • Constants — `DEFAULT_WORKSPACE_NAME` (route-side default name on
 *     workspace creation) and `MIGRATION_WORKSPACE_NAME` (the boot
 *     migration's backfill target) are re-exported here so callers can
 *     stay on the barrel rather than reaching into `db/models/`.
 *
 * Layering rule: external runtime imports of the `Workspace` Mongoose
 * model from `db/models/Workspace.ts` are forbidden. Two intentional
 * exceptions are documented:
 *   1. `domain/orgs/orgRepository.ts` dynamic-imports `Workspace`
 *      inside `hardDeleteOrgCascade` for the multi-workspace cascade
 *      under an org being deleted. Symmetric cycle-avoidance with
 *      `workspaceRepository.ts`'s own dynamic import back into
 *      `domain/orgs/`.
 *   2. `infrastructure/auth/__tests__/phase5c2.integration.test.ts`
 *      asserts on `Workspace.countDocuments` directly to verify that
 *      `hardDeleteOrgCascade` physically removed rows. Mongoose-level
 *      integration assertion — routing through a helper would weaken
 *      it.
 *
 * Note: the workspace-fencing primitive at `db/scoped.ts` (which
 * applies the `workspaceId` filter to scoped models at the query
 * layer) stays at `db/`. It's cross-cutting query plumbing rather
 * than a per-entity concern.
 */

export type { IWorkspace } from '@server/db/models/Workspace.js'

export {
  DEFAULT_WORKSPACE_NAME,
  MIGRATION_WORKSPACE_NAME,
} from '@server/db/models/Workspace.js'

export type { CreateWorkspaceInput } from './workspaceRepository.js'

export {
  createWorkspace,
  updateWorkspaceNameById,
  setWorkspaceOrgIdById,
  getWorkspaceByIdActive,
  getWorkspaceByIdIncludingDeleted,
  getWorkspacesByIdsIncludingDeleted,
  getMigrationWorkspace,
  softDeleteWorkspace,
  recoverWorkspace,
  listWorkspacesInOrg,
  listWorkspacesInOrgs,
  listWorkspaceIdsInOrgs,
  listAllWorkspaces,
  listDeletedWorkspacesForUser,
  listWorkspacesPastRecoveryWindow,
  hardDeleteWorkspaceCascade,
} from './workspaceRepository.js'

// ── Sub-modules ───────────────────────────────────────────────────────
//
// The folder-consolidation refactor moved `workspaceMemberships/` under
// this umbrella as `workspaces/memberships/`. Existing call sites
// import directly from `@server/domain/workspaces/memberships/index.js`;
// this namespace re-export gives the umbrella a single import seam for
// new call sites that want both Workspace and membership surfaces in
// one go.
export * as memberships from './memberships/index.js'
