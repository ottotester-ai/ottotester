/**
 * Org user-account count — the `maxUserAccounts` limit dimension.
 *
 * "User account" = a distinct human holding direct workspace
 * membership in any of the org's workspaces. One human is counted
 * once even if they belong to several workspaces in the same org;
 * team-mediated grants are excluded so a single team grant doesn't
 * inflate the count to the team's roster size.
 *
 * Live count, same shape as `workspaceCount.ts` and
 * `applicationCount.ts`. Membership invites are far less hot than
 * runs, so the live-count cost is comfortable.
 */
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import { countDistinctUserSubjectsInWorkspaces } from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'

/** Count the distinct users with direct workspace memberships across
 * the org's non-deleted workspaces. Used as the value the
 * `maxUserAccounts` limit dimension is compared against. */
export async function countUserAccountsForOrg(orgId: string): Promise<number> {
  const workspaceIds = await listWorkspaceIdsInOrgs([orgId])
  return countDistinctUserSubjectsInWorkspaces(workspaceIds)
}
