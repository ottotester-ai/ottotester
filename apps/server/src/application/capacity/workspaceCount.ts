/**
 * Org workspace count — the `maxWorkspaces` limit dimension.
 *
 * Mirrors `applicationCount.ts` for the application dimension and
 * `scriptCount.ts` for the test-script dimension: a live count, not
 * a maintained counter. Same design rationale as the others — the
 * read happens at the workspace-creation seam (rare, not on a hot
 * path) so the live-count cost is comfortable.
 *
 * Lives in `application/capacity/` because it composes a domain
 * repository (`workspaces`) into a billing-specific read — same
 * shape as `applicationCount.ts` and `scriptCount.ts`. The trio is
 * intentionally parallel because they answer the same kind of
 * question for three different dimensions.
 */
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'

/** Count the non-deleted workspaces an org currently owns — the
 * value the `maxWorkspaces` limit dimension is compared against. The
 * existing `listWorkspaceIdsInOrgs` already filters by
 * `deletedAt: { $exists: false }`, so the length of its result IS
 * the count we want without a second query. */
export async function countWorkspacesForOrg(orgId: string): Promise<number> {
  const ids = await listWorkspaceIdsInOrgs([orgId])
  return ids.length
}
