/**
 * WorkspaceMembership cascade helpers.
 *
 * Each function is the "stuff to do to WorkspaceMembership when
 * something else gets deleted" — kept here (not inside the deleter)
 * so the membership repo owns its own cleanup logic and the upstream
 * deleter just calls one helper.
 *
 * Caller composition: the upstream deleter (workspace hard-delete in
 * `domain/workspaces/workspaceRepository.ts`, org-member-removal in
 * `routes/orgs.ts`, team-delete) invokes the matching helper
 * inside its own transactional/audited scope. The helpers themselves
 * do NOT write audit rows — the caller decides whether to audit the
 * cascade as one event or per-row. Today's callers emit a single
 * summary audit row alongside the parent action; they may move to
 * per-row audit if grant-chain reconstruction needs it.
 *
 * No-ops on workspace SOFT-delete. Soft-deleted workspaces are
 * filtered out at the middleware seam (`requireWorkspaceMember`
 * returns 410), so their grants are inaccessible regardless of
 * whether the rows still exist. Keeping the rows in place during
 * the recovery window means restoring the workspace restores its
 * grant set as well — same shape as the org soft-delete recovery
 * pattern.
 */
import {
  WorkspaceMembership,
  type IWorkspaceMembership,
} from '@server/db/models/WorkspaceMembership.js'

/** Remove every WorkspaceMembership row for this workspace. Called
 * from `hardDeleteWorkspaceCascade`. Returns the count for the
 * caller's audit/log line. */
export async function cascadeOnWorkspaceHardDelete(
  workspaceId: string,
): Promise<{ removed: number }> {
  const r = await WorkspaceMembership.deleteMany({ workspaceId }).exec()
  return { removed: r.deletedCount ?? 0 }
}

/** Remove every WorkspaceMembership row for the given workspace ids.
 * Called from `hardDeleteOrgCascade` after the workspaces themselves
 * have been deleted (the org-delete path runs its own bulk
 * `Workspace.deleteMany` rather than looping `hardDeleteWorkspaceCascade`
 * per workspace, so this helper exists as the bulk-aware equivalent).
 * No-op when the input is empty (an org with zero workspaces).
 * This cascade was once missed here. */
export async function cascadeOnOrgHardDelete(
  workspaceIdsInOrg: readonly string[],
): Promise<{ removed: number }> {
  if (workspaceIdsInOrg.length === 0) return { removed: 0 }
  const r = await WorkspaceMembership.deleteMany({
    workspaceId: { $in: [...workspaceIdsInOrg] },
  }).exec()
  return { removed: r.deletedCount ?? 0 }
}

/** Remove every direct-user WorkspaceMembership row for this user
 * within workspaces of the given org. Returns the affected rows so
 * the caller can include them in audit metadata.
 *
 * `affectedWorkspaceIds` is the unique list of workspace IDs the
 * user lost access to — the route uses this to render the audit
 * meta and to optionally email-notify the removed user.
 *
 * The org-member-removal route (`routes/orgs.ts`
 * DELETE /:orgId/members/:memberId) calls it together with the
 * team-membership cascade, so the two fire together.
 *
 * Team-mediated grants are NOT cleaned here — those evaporate
 * naturally when the user's TeamMember row is removed (the org-
 * member-removal flow also cascades TeamMembership). */
export async function cascadeOnOrgMemberRemoval(
  userId: string,
  workspaceIdsInOrg: readonly string[],
): Promise<{ removed: number; affectedWorkspaceIds: string[] }> {
  if (workspaceIdsInOrg.length === 0) {
    return { removed: 0, affectedWorkspaceIds: [] }
  }
  // Fetch first so we can return the affected workspace ids; the
  // route's audit row needs them.
  const matched: IWorkspaceMembership[] = await WorkspaceMembership.find({
    subjectType: 'user',
    subjectId: userId,
    workspaceId: { $in: [...workspaceIdsInOrg] },
  })
    .select({ workspaceId: 1 })
    .exec()
  if (matched.length === 0) return { removed: 0, affectedWorkspaceIds: [] }

  const ids = matched.map((m) => m._id)
  const r = await WorkspaceMembership.deleteMany({ _id: { $in: ids } }).exec()
  return {
    removed: r.deletedCount ?? 0,
    affectedWorkspaceIds: Array.from(new Set(matched.map((m) => m.workspaceId))),
  }
}

/** Remove every team-mediated WorkspaceMembership row for this team.
 * Called from team-delete. Sketched here so the cascade-helper
 * convention is set early and team grants don't need to restructure
 * the module shape. */
export async function cascadeOnTeamDelete(
  teamId: string,
): Promise<{ removed: number; affectedWorkspaceIds: string[] }> {
  const matched: IWorkspaceMembership[] = await WorkspaceMembership.find({
    subjectType: 'team',
    subjectId: teamId,
  })
    .select({ workspaceId: 1 })
    .exec()
  if (matched.length === 0) return { removed: 0, affectedWorkspaceIds: [] }

  const ids = matched.map((m) => m._id)
  const r = await WorkspaceMembership.deleteMany({ _id: { $in: ids } }).exec()
  return {
    removed: r.deletedCount ?? 0,
    affectedWorkspaceIds: Array.from(new Set(matched.map((m) => m.workspaceId))),
  }
}
