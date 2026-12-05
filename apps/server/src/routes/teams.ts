/**
 * /api/orgs/:orgId/teams — team CRUD + membership endpoints
 * (see ADR 0010 §"Three new collections").
 *
 * Teams are org-scoped and flat (no nested teams, no cross-org
 * teams). Each route gates on the org-tier permission matrix via
 * `requireOrgPermission` — team lifecycle is governance ("manage
 * the org's organizational structure"), not operational.
 *
 * Granting a team INTO a workspace is a workspace-tier operation
 * and lives at `POST /api/workspaces/:wid/members` with
 * `subjectType: 'team'` (see `routes/workspaces.ts`). That seam was
 * scaffolded in PR 1 and unblocked here in PR 4 once teams exist as
 * a first-class entity.
 *
 * Cascade composition on delete:
 *   1. cascadeOnTeamDelete (workspaceMemberships) — removes the
 *      team's WorkspaceMembership rows so its grants don't outlive
 *      the team.
 *   2. cascadeOnTeamDelete (teams)               — removes the
 *      TeamMember rows.
 *   3. deleteTeam (teams)                        — removes the
 *      Team row itself.
 *
 * All three run inside one `auditedAction` so a single
 * `team.deleted` row covers the whole cascade; meta carries the
 * counts and the affected workspace ids.
 */
import { Router } from 'express'
import { randomUUID } from 'crypto'
import { requireOrgPermission } from '@server/infrastructure/auth/middleware.js'
import {
  createTeam,
  deleteTeam,
  getTeamById,
  listTeamsInOrg,
  updateTeam,
  addTeamMember,
  listTeamMembers,
  removeTeamMember,
  cascadeOnTeamDelete as cascadeTeamMembersOnDelete,
  TeamMembershipAlreadyExistsError,
  TeamMembershipNotFoundError,
  TeamNameAlreadyExistsError,
  TeamNotFoundError,
} from '@server/domain/teams/index.js'
import { cascadeOnTeamDelete as cascadeWorkspaceGrantsOnDelete } from '@server/domain/workspaces/memberships/index.js'
import { resolveUsersByIds } from '@server/infrastructure/users/index.js'
import { getMemberRoleInActiveOrg } from '@server/domain/orgs/orgRepository.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router({ mergeParams: true })

// ── Team CRUD ─────────────────────────────────────────────────────────

/** GET /api/orgs/:orgId/teams — list teams in the org. Any org
 * member can see the team list; lifecycle ops are tighter. */
router.get('/', requireOrgPermission('teams.list'), async (req, res) => {
  try {
    const teams = await listTeamsInOrg(req.org!._id)
    res.json(teams)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list teams',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** POST /api/orgs/:orgId/teams — create a new team. Body:
 * `{ name, description? }`. 409 on duplicate name within the org. */
router.post('/', requireOrgPermission('teams.create'), async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name) return res.status(400).json({ error: 'name is required' })
    const description =
      typeof req.body?.description === 'string' ? req.body.description.trim() : undefined

    // Generate the team id up-front so `auditedAction`'s `targetId`
    // matches the real team id from the very first audit row. The
    // wrapper captures `targetId` before `fn` runs; the team route
    // once passed `'pending'` and used `captureAfter` to record
    // the id in the `after` snapshot, but that broke the `team.*`
    // contract (`target = team id`) — investigators couldn't pivot
    // through a team's lifecycle by querying on targetId.
    const teamId = randomUUID()
    const team = await auditedAction(
      {
        action: AUDIT_ACTIONS.team.created,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.team,
        targetId: teamId,
        meta: { name, orgId: req.org!._id },
      },
      () =>
        createTeam({ _id: teamId, orgId: req.org!._id, name, description, createdBy: req.user!.id }),
    )
    res.status(201).json(team)
  } catch (err) {
    if (err instanceof TeamNameAlreadyExistsError) {
      return res.status(409).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to create team',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** GET /api/orgs/:orgId/teams/:teamId — team detail with member list.
 * Returns 404 if the team doesn't exist OR belongs to a different
 * org (don't leak existence across orgs).
 *
 * `users` is an additive sidecar keyed by userId, supplying
 * the display names for the member list — TeamMember rows carry only
 * a `userId`. The existing `team` and `members` keys are unchanged;
 * `teamsAPI.get` destructures them by name on the client. Fail-soft:
 * `resolveUsersByIds` omits users it can't resolve and returns `{}`
 * if the lookup fails outright, so the member list still renders
 * with bare ids rather than erroring. */
router.get('/:teamId', requireOrgPermission('teams.list'), async (req, res) => {
  try {
    const team = await getTeamById(req.params.teamId as string)
    if (!team || team.orgId !== req.org!._id) {
      return res.status(404).json({ error: `Team '${req.params.teamId}' not found` })
    }
    const members = await listTeamMembers(team._id)
    const users = await resolveUsersByIds(members.map(m => m.userId))
    res.json({ team, members, users })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load team',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** PATCH /api/orgs/:orgId/teams/:teamId — rename / update.
 * 404 if not in this org. 409 on rename collision. */
router.patch('/:teamId', requireOrgPermission('teams.update'), async (req, res) => {
  try {
    const team = await getTeamById(req.params.teamId as string)
    if (!team || team.orgId !== req.org!._id) {
      return res.status(404).json({ error: `Team '${req.params.teamId}' not found` })
    }
    const name =
      typeof req.body?.name === 'string' ? req.body.name.trim() : undefined
    const description =
      typeof req.body?.description === 'string' ? req.body.description.trim() : undefined
    const fieldsTouched: string[] = []
    if (name !== undefined) fieldsTouched.push('name')
    if (description !== undefined) fieldsTouched.push('description')
    if (fieldsTouched.length === 0) {
      return res.status(400).json({ error: 'No updatable fields provided (expected name and/or description)' })
    }

    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.team.updated,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.team,
        targetId: team._id,
        meta: { fieldsTouched },
      },
      () => updateTeam(team._id, { name, description }),
    )
    res.json(updated)
  } catch (err) {
    if (err instanceof TeamNameAlreadyExistsError) {
      return res.status(409).json({ error: err.message })
    }
    if (err instanceof TeamNotFoundError) {
      return res.status(404).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to update team',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** DELETE /api/orgs/:orgId/teams/:teamId — cascade then delete.
 * Single audited action covering both cascades and the row removal;
 * meta carries the cascade counts and affected workspace ids. */
router.delete('/:teamId', requireOrgPermission('teams.delete'), async (req, res) => {
  try {
    const team = await getTeamById(req.params.teamId as string)
    if (!team || team.orgId !== req.org!._id) {
      return res.status(404).json({ error: `Team '${req.params.teamId}' not found` })
    }

    await auditedAction(
      {
        action: AUDIT_ACTIONS.team.deleted,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.team,
        targetId: team._id,
        meta: { orgId: team.orgId, name: team.name },
      },
      async () => {
        // 1. Remove team's workspace grants (workspaceMemberships).
        const wsCascade = await cascadeWorkspaceGrantsOnDelete(team._id)
        // 2. Remove team-member rows.
        const tmCascade = await cascadeTeamMembersOnDelete(team._id)
        // 3. Remove the team row itself.
        await deleteTeam(team._id)
        return { wsCascade, tmCascade }
      },
      (out) => ({
        cascadedMembershipRows: out.wsCascade.removed,
        cascadedTeamMemberRows: out.tmCascade.removed,
        affectedWorkspaceIds: out.wsCascade.affectedWorkspaceIds,
      }),
    )

    res.json({ ok: true })
  } catch (err) {
    if (err instanceof TeamNotFoundError) {
      return res.status(404).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to delete team',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── Team-member management ────────────────────────────────────────────

/** POST /api/orgs/:orgId/teams/:teamId/members — add a user.
 * Body: `{ userId }`. The target user must already be a member of
 * this team's parent org (teams are org-scoped — can't seat
 * non-org-members). 400 on missing-userId, 400 on
 * subject-not-in-org, 404 on team-not-found, 409 on duplicate. */
router.post(
  '/:teamId/members',
  requireOrgPermission('teamMembers.add'),
  async (req, res) => {
    try {
      const team = await getTeamById(req.params.teamId as string)
      if (!team || team.orgId !== req.org!._id) {
        return res.status(404).json({ error: `Team '${req.params.teamId}' not found` })
      }
      const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : ''
      if (!userId) return res.status(400).json({ error: 'userId is required' })

      // Org-membership precheck — mirrors the user-subject check in
      // POST /api/workspaces/:wid/members. Adding a non-org-member to
      // a team would create a row the middleware can't authorize
      // through (workspace gate also checks org membership).
      const subjectOrgRole = await getMemberRoleInActiveOrg(req.org!._id, userId)
      if (!subjectOrgRole) {
        return res.status(400).json({
          error: `User ${userId} is not a member of this team's org. Invite them to the org first, then add to the team.`,
        })
      }

      const member = await auditedAction(
        {
          action: AUDIT_ACTIONS.team.member_added,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.team,
          targetId: team._id,
          meta: { userId },
        },
        () => addTeamMember(team._id, userId, req.user!.id),
      )
      res.status(201).json(member)
    } catch (err) {
      if (err instanceof TeamMembershipAlreadyExistsError) {
        return res.status(409).json({ error: err.message })
      }
      res.status(500).json({
        error: 'Failed to add team member',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** DELETE /api/orgs/:orgId/teams/:teamId/members/:userId — remove a user. */
router.delete(
  '/:teamId/members/:userId',
  requireOrgPermission('teamMembers.remove'),
  async (req, res) => {
    try {
      const team = await getTeamById(req.params.teamId as string)
      if (!team || team.orgId !== req.org!._id) {
        return res.status(404).json({ error: `Team '${req.params.teamId}' not found` })
      }
      const userId = req.params.userId as string

      await auditedAction(
        {
          action: AUDIT_ACTIONS.team.member_removed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.team,
          targetId: team._id,
          meta: { userId },
        },
        () => removeTeamMember(team._id, userId),
      )
      res.json({ ok: true })
    } catch (err) {
      if (err instanceof TeamMembershipNotFoundError) {
        return res.status(404).json({ error: err.message })
      }
      res.status(500).json({
        error: 'Failed to remove team member',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

export default router
