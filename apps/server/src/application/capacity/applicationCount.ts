/**
 * Org application count — the `maxApplications` limit dimension.
 *
 * Mirrors `scriptCount.ts` for the test-script dimension: a live
 * count, not a maintained counter. Same design rationale —
 * `Application` is workspace-scoped (it carries `workspaceId`, not
 * `orgId`), so an org-level count fans out: resolve the org's
 * non-deleted workspaces, then `countDocuments` over them in one
 * query. Two indexed reads, correct-by-construction, no drift
 * surface to maintain.
 *
 * Hot-path note: this read is consulted once per application-create,
 * not per request — application creation is rare relative to runs,
 * so the live-count cost is comfortable. If profiling ever shows
 * the read on a hot path, a maintained counter with a recompute
 * repair action (the same pattern `OrgUsage` uses) is the
 * escalation — but YAGNI until measured, exactly as documented for
 * `countTestScriptsForOrg`.
 *
 * Lives in `application/capacity/` because it composes two domain
 * repositories (`workspaces` + `applications`) into a billing-specific
 * read — that is application orchestration, not a single entity's
 * persistence concern. A sibling of `scriptCount.ts`, intentionally
 * — they are the same shape because they answer the same kind of
 * question for two different dimensions.
 */
import { listWorkspaceIdsInOrgs } from '@server/domain/workspaces/workspaceRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'

/** Count the applications an org currently owns — the value the
 * `maxApplications` limit dimension is compared against.
 *
 * Resolves the org's non-soft-deleted workspaces, then counts every
 * `Application` across them. An org with no workspaces returns 0
 * (no round-trip to the applications collection). */
export async function countApplicationsForOrg(orgId: string): Promise<number> {
  const workspaceIds = await listWorkspaceIdsInOrgs([orgId])
  return applicationRepo.countByWorkspaces(workspaceIds)
}
