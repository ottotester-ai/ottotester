/**
 * Org test-script count — the customer-facing limit dimension of the
 * billing subsystem.
 *
 * The customer-facing limit is "number of test scripts" — the
 * stable stock a customer reasons about ("Pro: up to N tests"). This
 * module reads an org's current count.
 *
 * Live count, not a maintained counter — the design decision.
 * `TestScript` is workspace-scoped (it carries `workspaceId`, not
 * `orgId`), so an org-level count fans out: resolve the org's
 * non-deleted workspaces, then `countDocuments` over them in one
 * query. Two indexed reads, correct-by-construction.
 *
 * Why not a maintained counter on `OrganizationSettings` /
 * `OrgUsage`: a counter would need to be incremented/decremented at
 * every `TestScript` create and delete, plus the cascade deletes
 * when a variant or workspace is removed — a write-side hook on
 * several paths, each a place the counter can silently drift. A live
 * count has no drift surface. The read is not hot: the capacity guard
 * consults the script count once per run-creation, not per
 * request, and a `countDocuments` over an indexed `workspaceId $in`
 * is cheap at any realistic suite size. If profiling ever shows this
 * read on a hot path, a maintained counter (with a recompute repair
 * action, exactly like `OrgUsage`) is the escalation — but YAGNI
 * until measured.
 *
 * Lives in `application/capacity/` because it composes two domain
 * repositories (`workspaces` + `testScripts`) into a billing-specific
 * read — that is application orchestration, not a single entity's
 * persistence concern.
 */
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import * as scriptRepo from '@server/domain/testScripts/scriptRepository.js'

/** Count the test scripts an org currently owns — the value the
 * customer-facing `maxTestScripts` limit is compared against.
 *
 * Resolves the org's non-soft-deleted workspaces, then counts every
 * `TestScript` across them. An org with no workspaces returns 0
 * (no round-trip to the scripts collection). */
export async function countTestScriptsForOrg(orgId: string): Promise<number> {
  const workspaceIds = await listWorkspaceIdsInOrgs([orgId])
  return scriptRepo.countByWorkspaces(workspaceIds)
}
