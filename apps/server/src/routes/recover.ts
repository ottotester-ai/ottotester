/**
 * /api/recover — soft-delete recovery surface (Phase 5c-2).
 *
 *   GET    /api/recover                          list eligible items
 *   POST   /api/recover/orgs/:orgId              recover an org (former owner only)
 *   POST   /api/recover/workspaces/:workspaceId  recover a workspace
 *                                                (org admin/owner only)
 *
 * Eligibility (locked design + repository helpers enforce this):
 *   - Orgs: caller must have an `owner` member record on the org.
 *     Members of a deleted org can't recover it (§10).
 *   - Workspaces: caller must currently be `owner` or `admin` of the
 *     workspace's parent org. If the parent org is itself
 *     soft-deleted, the workspace doesn't appear here — recover the
 *     org first; its workspaces become accessible automatically.
 *
 * Recovery is a single-bit flip — the data was never actually
 * touched. The only failure mode is "expired window" (the cron
 * sweep already hard-deleted it), which surfaces as 404.
 */
import { Router } from 'express'
import { hasPermission } from '@ottotester/permissions'
import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { RECOVERY_WINDOW_MS } from '@server/domain/orgs/index.js'
import {
  listDeletedOrgsForUser,
  recoverOrg,
  getOrgByIdIncludingDeleted,
  getMemberRoleInActiveOrg,
} from '@server/domain/orgs/orgRepository.js'
import {
  listDeletedWorkspacesForUser,
  recoverWorkspace,
  getWorkspaceByIdIncludingDeleted,
} from '@server/domain/workspaces/workspaceRepository.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

/** True if the soft-delete is older than the recovery window. The
 * cron sweep is supposed to hard-delete past-window items daily, but
 * we don't trust its runtime to be the only gate — a missed sweep
 * day shouldn't let users restore items past the contracted 30. */
function isPastRecoveryWindow(deletedAt: Date | null | undefined): boolean {
  if (!deletedAt) return false
  return Date.now() - new Date(deletedAt).getTime() > RECOVERY_WINDOW_MS
}

const router = Router()

/** Eligible-to-recover items for the signed-in user, returned as a
 * single payload so the page can render with one fetch. */
router.get('/', requireSession, async (req, res) => {
  try {
    const [orgs, workspaces] = await Promise.all([
      listDeletedOrgsForUser(req.user!.id),
      listDeletedWorkspacesForUser(req.user!.id),
    ])
    res.json({ orgs, workspaces })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list recoverable items',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

router.post('/orgs/:orgId', requireSession, async (req, res) => {
  try {
    const orgId = req.params.orgId as string
    const org = await getOrgByIdIncludingDeleted(orgId)
    if (!org) return res.status(404).json({ error: 'Org not found' })
    if (!org.deletedAt) return res.status(409).json({ error: 'Org is not soft-deleted' })
    if (isPastRecoveryWindow(org.deletedAt)) {
      return res.status(410).json({
        error: 'Recovery window has expired — this org is no longer recoverable',
      })
    }

    // Verify the user was an owner. listDeletedOrgsForUser already
    // filters to owner-only, but the route is a public surface and
    // the eligibility check belongs at this layer too. Standard
    // middleware can't apply here (the org is soft-deleted, so the
    // membership-resolving middlewares short-circuit on 410), so
    // the matrix is read directly via hasPermission.
    const role = await getMemberRoleInActiveOrg(orgId, req.user!.id)
    if (!hasPermission(role, 'recover.recoverOrg')) {
      return res.status(403).json({ error: 'Only the org owner can recover it' })
    }

    await auditedAction(
      {
        action: AUDIT_ACTIONS.org.recovered,
        actorUserId: req.user!.id,
        actorOrgId: orgId,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: orgId,
        before: { name: org.name, slug: org.slug, deletedAt: org.deletedAt },
        meta: { via: req.originalUrl },
      },
      () => recoverOrg(orgId),
    )
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to recover org',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

router.post('/workspaces/:workspaceId', requireSession, async (req, res) => {
  try {
    const workspaceId = req.params.workspaceId as string
    const workspace = await getWorkspaceByIdIncludingDeleted(workspaceId)
    if (!workspace) return res.status(404).json({ error: 'Workspace not found' })
    if (!workspace.deletedAt) {
      return res.status(409).json({ error: 'Workspace is not soft-deleted' })
    }
    if (isPastRecoveryWindow(workspace.deletedAt)) {
      return res.status(410).json({
        error: 'Recovery window has expired — this workspace is no longer recoverable',
      })
    }

    // Caller must be owner+admin of the parent org. listOrgsForUser
    // returns only active orgs, so a workspace under a soft-deleted
    // org is unreachable here — recover the org first. Same matrix
    // read pattern as the org-recovery route above (standard
    // middleware can't apply to a soft-deleted target).
    const orgs = await listOrgsForUser(req.user!.id)
    const myRole = orgs.find(o => o._id === workspace.orgId)?.role
    if (!hasPermission(myRole, 'recover.recoverWorkspace')) {
      return res.status(403).json({
        error: 'Only owners and admins of the parent org can recover its workspaces',
      })
    }

    await recoverWorkspace(workspaceId)
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to recover workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
