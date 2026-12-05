/**
 * /api/workspaces — top-level workspace endpoints, scoped by session
 * identity from Phase 5 onward.
 *
 *   GET    /me            — first non-deleted workspace the caller has
 *                           access to via their orgs (used by the
 *                           frontend on boot to pick a default route)
 *   GET    /              — list every accessible (non-deleted) workspace
 *   GET    /:id           — single workspace (member of its org only)
 *   PUT    /:id           — rename workspace (owner+admin only)
 *   DELETE /:id           — soft-delete (owner+admin only); flips
 *                           `deletedAt`. Hard-delete cascade lives in
 *                           Phase 5c-2's scheduled job (after the
 *                           30-day recovery window expires).
 *
 * Workspace *creation* lives at `POST /api/orgs/:orgId/workspaces`
 * (see routes/orgs.ts) — workspaces are always created in the context
 * of a specific org, never in isolation.
 */
import { Router } from 'express'
import {
  requireSession,
  requireWorkspaceMember,
  requireWorkspaceContext,
  requireWorkspacePermission,
} from '@server/infrastructure/auth/middleware.js'
import { listOrgsForUser } from '@server/domain/orgs/orgRepository.js'
import {
  listWorkspacesInOrgs,
  softDeleteWorkspace,
  updateWorkspaceNameById,
} from '@server/domain/workspaces/workspaceRepository.js'
import { RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'
import { resolveWorkspaceRolesForUser } from '@server/application/access/index.js'
import { hardDeleteWorkspace } from '@server/application/provisioning/hardDelete.js'
import {
  grantMembership,
  updateMembershipRole,
  revokeMembership,
  listMembershipsForWorkspace,
  getMembership,
  LastWorkspaceAdminError,
  WorkspaceMembershipAlreadyExistsError,
  WorkspaceMembershipNotFoundError,
  WORKSPACE_ROLES,
  type WorkspaceRole,
  type GrantSubjectType,
  type IWorkspaceMembership,
} from '@server/domain/workspaces/memberships/index.js'
import { getMemberRoleInActiveOrg } from '@server/domain/orgs/orgRepository.js'
import { getTeamById, listTeamsInOrg } from '@server/domain/teams/index.js'
import { resolveUsersByIds } from '@server/infrastructure/users/index.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

/** List every workspace the caller can actually open — non-deleted
 * workspaces in their non-deleted orgs, filtered to ones where they
 * hold a resolved workspace role (direct grant, team grant, or
 * org-Owner implicit). Org membership alone is NOT enough, since
 * workspaces have their own membership tier: a workspace the caller
 * can't open must not appear here, or the picker offers a dead end that 403s.
 * Sorted by org then workspace createdAt for a stable order.
 *
 * A personal access token limited to some workspaces sees only those,
 * for the same reason: every other workspace route refuses it there
 * (`requireWorkspaceMember`), so listing them would offer the same dead
 * end. An unlimited token, or a browser session, has no limit. */
router.get('/', requireSession, async (req, res) => {
  try {
    const orgs = await listOrgsForUser(req.user!.id)
    if (orgs.length === 0) return res.json([])
    const orgIds = orgs.map(o => o._id)
    const all = await listWorkspacesInOrgs(orgIds)
    const roles = await resolveWorkspaceRolesForUser(req.user!.id, orgs, all)
    const tokenLimit = req._apiKeyScope
    res.json(all.filter(ws => roles[ws._id] && (!Array.isArray(tokenLimit) || tokenLimit.includes(ws._id))))
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list workspaces',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Default-workspace probe used by the frontend on boot when the URL
 * doesn't already specify one. Returns the first non-deleted workspace
 * the caller can actually OPEN — sorted by org createdAt then workspace
 * createdAt so the choice is stable across reloads.
 *
 * 401 — no session
 * 404 — caller has no orgs, or no workspace they hold a role on
 *       (a freshly-invited org member with no workspace grant hits
 *       this; the frontend renders the "ask an admin for access"
 *       landing rather than crashing).
 *
 * Access here means a RESOLVED WORKSPACE ROLE (direct grant, team
 * grant, or org-Owner implicit) — NOT mere org membership. The
 * earlier version returned the first workspace in any of the caller's
 * orgs regardless of workspace-tier access; once workspaces had their
 * own membership tier, that handed the frontend a workspace `GET /:id`
 * then 403'd on, a hard boot failure for every invited member. */
router.get('/me', requireSession, async (req, res) => {
  try {
    const orgs = await listOrgsForUser(req.user!.id)
    if (orgs.length === 0) {
      return res.status(404).json({ error: 'No accessible workspace — user has no orgs' })
    }
    const orgIds = orgs.map(o => o._id)
    const allWorkspaces = await listWorkspacesInOrgs(orgIds)
    const roles = await resolveWorkspaceRolesForUser(req.user!.id, orgs, allWorkspaces)
    // Ordered such that the result matches "first non-deleted
    // workspace, in the user's earliest org, that they can open."
    // Sort key = (orgIndex, workspace.createdAt). Walking orgs in
    // order matters: a multi-org user whose earliest org has no
    // accessible workspace should still resolve to one in a later org.
    // `listWorkspacesInOrgs` returns rows sorted by (orgId, createdAt);
    // filter to workspaces the caller holds a role on, then resort by
    // (orgRank, createdAt) to honor earliest-org-first.
    const candidates = allWorkspaces.filter(ws => roles[ws._id])
    const orgRank = new Map(orgs.map((o, i) => [o._id, i]))
    candidates.sort((a, b) => {
      const ra = orgRank.get(a.orgId) ?? Number.MAX_SAFE_INTEGER
      const rb = orgRank.get(b.orgId) ?? Number.MAX_SAFE_INTEGER
      if (ra !== rb) return ra - rb
      return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
    })
    const ws = candidates[0]
    if (!ws) {
      return res.status(404).json({ error: 'No accessible workspace — caller holds no workspace role in any of their orgs' })
    }
    res.json(ws)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to resolve active workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Single workspace. Validates membership through the workspace's
 * parent org. The `:id` param doubles as `:workspaceId` for
 * `requireWorkspaceMember`. */
router.get('/:workspaceId', requireWorkspaceMember, async (req, res) => {
  res.json(req.workspace)
})

/** Rename workspace. Owner+admin only — members and reviewers can read
 * but not edit. Role gate sourced from PERMISSIONS.workspaces.update. */
router.put('/:workspaceId', requireWorkspaceMember, requireWorkspacePermission('workspaces.update'), async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name) {
      return res.status(400).json({ error: 'name is required' })
    }
    const ws = await updateWorkspaceNameById(req.workspace!._id, name)
    if (!ws) return res.status(404).json({ error: 'Workspace not found' })
    res.json(ws)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to update workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Soft-delete workspace. Sets `deletedAt = now`; the workspace
 * disappears from `requireWorkspaceMember` immediately (returns 410
 * for any subsequent /api/workspaces/:wid/* request). The hard-delete
 * cascade (over apps, variants, runs, hints, ...) is owned by the
 * Phase 5c-2 scheduled job that fires once the 30-day recovery
 * window has expired.
 *
 * Owner+admin only — same role gate as rename. Sourced from
 * PERMISSIONS.workspaces.delete. */
router.delete('/:workspaceId', requireWorkspaceMember, requireWorkspacePermission('workspaces.delete'), async (req, res) => {
  try {
    // With no recovery hold (RECOVERY_WINDOW_DAYS=0, the default) the
    // delete is permanent on the spot — a soft-deleted row would be
    // instantly past its zero-length window and unrecoverable, so
    // hard-delete via the cascade instead. A positive window
    // keeps the soft-delete + Org Settings → Recovery restore flow.
    const permanent = RECOVERY_WINDOW_DAYS === 0
    if (permanent) {
      await hardDeleteWorkspace(req.workspace!._id)
    } else {
      await softDeleteWorkspace(req.workspace!._id)
    }
    // Don't echo a synthesized `deletedAt` — `softDeleteWorkspace` is
    // idempotent (won't overwrite an already-set timestamp), so a
    // second DELETE would otherwise return a fake-fresh value that
    // doesn't match what's stored. Caller can re-fetch the workspace
    // (now 410) or list (now hidden) for the persisted state.
    res.json({ ok: true, permanent })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to delete workspace',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── Workspace member management ────
//
// Endpoint gate (delegated model, per ADR 0010 §"Who manages workspace
// members"): org Owner OR org Admin (any workspace) OR workspace Admin
// (this workspace only). Workspace Admin can grant up to workspace
// Admin; they can't promote anyone above their own tier.
//
// These routes mount `requireWorkspaceContext` (the LOOSE variant) —
// NOT `requireWorkspaceMember` (which 403s on null workspace role
// post-PR-2). The looseness is on purpose: org Admin should be able
// to manage members on workspaces they're not operationally granted
// to. The inline `canManageWorkspaceMembers` check below combines
// the org-tier gate (req.role) with the workspace-tier gate
// (req.workspaceRole) — the matrix-based `requireWorkspacePermission`
// can't express the union cleanly because it's keyed on ONE tier at a
// time.
//
// Validation: as of PR 4, both `user` and `team` subjectTypes are
// supported. The user-subject check is "is the user a member of
// this workspace's org"; the team-subject check is "does the team
// belong to this workspace's org" (teams are org-scoped — granting
// a team from a different org would create an unrouteable row).

/** True if the caller is allowed to manage workspace members on the
 * current workspace (req.workspace). PR 1: org Owner / Admin OR
 * workspace Admin (resolved via req.workspaceRole populated by
 * requireWorkspaceMember). Returns the reason on rejection so the
 * 403 body is informative. */
function canManageWorkspaceMembers(req: import('express').Request): { ok: true } | { ok: false; reason: string } {
  if (req.role === 'owner' || req.role === 'admin') return { ok: true }
  if (req.workspaceRole === 'admin') return { ok: true }
  return {
    ok: false,
    reason:
      'Only an organization Owner or Admin, or an Admin of this workspace, ' +
      'can manage workspace members.',
  }
}

/** Validate the polymorphic subject from a URL path or body. As of
 * PR 4 both `user` and `team` are accepted; the per-call code path
 * performs the additional belongs-to-this-org check for the chosen
 * subject. */
function parseSubjectType(raw: unknown): { ok: true; value: GrantSubjectType } | { ok: false; status: number; error: string } {
  if (raw === 'user') return { ok: true, value: 'user' }
  if (raw === 'team') return { ok: true, value: 'team' }
  return { ok: false, status: 400, error: `subjectType must be 'user' or 'team' (got: ${String(raw)})` }
}

/** Polymorphic-subject `(workspace, subject)` lookup used by the
 * PATCH / DELETE existence prechecks. Both user and team paths are
 * O(1) point lookups against the unique
 * `(workspaceId, subjectType, subjectId)` index via the repo's
 * polymorphic `getMembership` helper. This replaced a previous
 * in-memory filter over `listMembershipsForTeam` that scaled with the
 * number of workspaces the team was granted into. */
async function findMembership(
  workspaceId: string,
  subjectType: GrantSubjectType,
  subjectId: string,
): Promise<IWorkspaceMembership | null> {
  return getMembership(workspaceId, subjectType, subjectId)
}

function parseRole(raw: unknown): { ok: true; value: WorkspaceRole } | { ok: false; error: string } {
  if (typeof raw === 'string' && (WORKSPACE_ROLES as readonly string[]).includes(raw)) {
    return { ok: true, value: raw as WorkspaceRole }
  }
  return {
    ok: false,
    error: `role must be one of ${WORKSPACE_ROLES.join(', ')} (got: ${String(raw)})`,
  }
}

/** GET /api/workspaces/:workspaceId/members
 *
 * Lists every WorkspaceMembership row on this workspace, plus the
 * display names needed to render them.
 *
 * Response shape is `{ memberships, users, teams }`. The membership
 * rows carry only ids — a `subjectId` (userId or teamId) and a
 * `grantedBy` userId — so the UI cannot say who anyone is without a
 * join. The two sidecar maps supply that: `users` is keyed by userId,
 * `teams` by teamId. Sidecars rather than fields inlined per row
 * because the subject is polymorphic: a team's `subjectId` is not a
 * userId, so one flat `email`/`name` pair per row would be wrong half
 * the time. It also de-duplicates the common case where one admin
 * granted every row.
 *
 * Enrichment is deliberately fail-soft. `resolveUsersByIds` returns
 * `{}` on any DB-side failure and omits users it can't find (deleted
 * account, legacy row), so a missing entry is normal, not an error —
 * the UI falls back to rendering the bare id. Losing a display name
 * must never cost the admin the members table itself.
 *
 * Read gate: same as the write endpoints — org Owner / Admin OR
 * workspace Admin. Grant data is administrative metadata, not a
 * member directory; testers and reviewers don't need to see who
 * else can write tests. This was tightened from the original "any
 * workspace member" intent. */
router.get('/:workspaceId/members', requireWorkspaceContext, async (req, res) => {
  try {
    const gate = canManageWorkspaceMembers(req)
    if (!gate.ok) return res.status(403).json({ error: gate.reason })
    const rows = await listMembershipsForWorkspace(req.workspace!._id)

    // Every row needs its grantor resolved; user-subject rows also
    // need the subject. Duplicates are fine — the helper de-dupes via
    // the `$in` query and returns a map.
    const userIds = [
      ...rows.filter(r => r.subjectType === 'user').map(r => r.subjectId),
      ...rows.map(r => r.grantedBy),
    ]
    const users = await resolveUsersByIds(userIds)

    // Team names come from the org's team list — one round trip,
    // skipped entirely when no team holds a grant here.
    //
    // Narrowed to the teams that actually hold a grant on THIS
    // workspace. Returning the org's whole
    // team roster would disclose the names of teams with no connection
    // to this workspace, and the read gate here admits a workspace
    // Admin who may hold no org-tier role at all. Scoping to the
    // workspace's own org additionally means a stale row pointing at
    // another org's team resolves to no name rather than leaking one.
    const grantedTeamIds = new Set(
      rows.filter(r => r.subjectType === 'team').map(r => r.subjectId),
    )
    const teams: Record<string, { name: string }> = {}
    if (grantedTeamIds.size > 0) {
      const orgTeams = await listTeamsInOrg(req.org!._id)
      for (const t of orgTeams) {
        if (grantedTeamIds.has(t._id)) teams[t._id] = { name: t.name }
      }
    }

    res.json({ memberships: rows, users, teams })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list workspace members',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** POST /api/workspaces/:workspaceId/members
 *
 * Grant a fresh membership. Body: `{ subjectType: 'user', subjectId,
 * role }`. Returns 409 on duplicate (use PATCH to change a role),
 * 400 on bad subjectType / role, 400 if the subject is not a member
 * of the workspace's parent org. */
router.post('/:workspaceId/members', requireWorkspaceContext, async (req, res) => {
  try {
    const gate = canManageWorkspaceMembers(req)
    if (!gate.ok) return res.status(403).json({ error: gate.reason })

    const st = parseSubjectType(req.body?.subjectType)
    if (!st.ok) return res.status(st.status).json({ error: st.error })
    const subjectId = typeof req.body?.subjectId === 'string' ? req.body.subjectId.trim() : ''
    if (!subjectId) return res.status(400).json({ error: 'subjectId is required' })
    const r = parseRole(req.body?.role)
    if (!r.ok) return res.status(400).json({ error: r.error })

    // Invariant: a workspace member must belong to the workspace's
    // parent org. The upstream `requireWorkspaceMember` blocks
    // non-org-members from reaching workspace routes, so an orphan
    // grant could be listed/audited but never authorize the subject.
    // Validate up-front and 400.
    if (st.value === 'user') {
      const subjectOrgRole = await getMemberRoleInActiveOrg(req.org!._id, subjectId)
      if (!subjectOrgRole) {
        return res.status(400).json({
          error: `User ${subjectId} is not a member of this workspace's org. ` +
            `Invite them to the org first, then grant workspace access.`,
        })
      }

      // Plan capacity gate for distinct users in the org
      // (maxUserAccounts dimension). Only applies to user
      // subjects: team grants don't add net new user accounts (the
      // counter measures distinct human subjects across the org's
      // workspaces, and team-mediated grants are excluded by
      // construction). Caught + mapped to HTTP below.
      try {
        await entitlement().requireCapacity(req.org!._id, { kind: 'member-invite' })
      } catch (err) {
        if (err instanceof PlanError) {
          return res.status(err.status).json({
            error: err.code,
            message: err.message,
            upgradeHint: err.upgradeHint,
            detail: err.detail,
          })
        }
        throw err
      }
    } else {
      // Team subject — the team must exist and belong to
      // this workspace's parent org. Same shape as the user-subject
      // check above: 400 with an actionable error message before any
      // write hits Mongo.
      const team = await getTeamById(subjectId)
      if (!team || team.orgId !== req.org!._id) {
        return res.status(400).json({
          error: `Team ${subjectId} is not a team in this workspace's org. ` +
            `Create the team in this org first, then grant workspace access.`,
        })
      }
    }

    const created = await auditedAction(
      {
        action: AUDIT_ACTIONS.workspaceMember.granted,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.workspace,
        targetId: req.workspace!._id,
        // grantPath captures how this grant was authored — for a
        // grant the "chain" is the type + resolved role on the
        // workspace. The middleware-resolved chain (req.workspaceGrantPath)
        // captures the AUTHOR's reach; the wire shape recorded here is
        // about the new ROW's effective shape (ADR 0010 §"Audit
        // grant-chain capture from day 1").
        meta: {
          subjectType: st.value,
          subjectId,
          role: r.value,
          grantedOrigin: 'direct',
          grantPath: [
            st.value === 'team' ? `team:${subjectId}` : 'direct',
            `workspace:${req.workspace!._id}:${r.value}`,
          ],
        },
      },
      () =>
        grantMembership({
          workspaceId: req.workspace!._id,
          subjectType: st.value,
          subjectId,
          role: r.value,
          grantedBy: req.user!.id,
        }),
    )
    res.status(201).json(created)
  } catch (err) {
    if (err instanceof WorkspaceMembershipAlreadyExistsError) {
      return res.status(409).json({ error: err.message })
    }
    res.status(500).json({
      error: 'Failed to grant workspace membership',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** PATCH /api/workspaces/:workspaceId/members/:subjectType/:subjectId
 *
 * Change an existing membership's role. Body: `{ role }`. Returns 404
 * if no row exists for the (workspace, subject), 409 on the
 * last-admin invariant, 400 on bad role.
 *
 * Audit-row correctness: the existence check (and previousRole
 * capture for the audit meta) runs BEFORE `auditedAction` wraps the
 * update. If the row doesn't exist, the route 404s without writing
 * an audit row — a "role_changed" event recorded when nothing
 * changed would lie about what happened. Concurrent revoke between
 * existence check and update produces a `WorkspaceMembershipNotFoundError`
 * thrown by the repo, which the `auditedAction` wrapper records as
 * `result: 'failure'` (the right shape — the operator tried to
 * change a role and the change didn't land). */
router.patch(
  '/:workspaceId/members/:subjectType/:subjectId',
  requireWorkspaceContext,
  async (req, res) => {
    try {
      const gate = canManageWorkspaceMembers(req)
      if (!gate.ok) return res.status(403).json({ error: gate.reason })

      const st = parseSubjectType(req.params.subjectType)
      if (!st.ok) return res.status(st.status).json({ error: st.error })
      const subjectId = String(req.params.subjectId)
      const r = parseRole(req.body?.role)
      if (!r.ok) return res.status(400).json({ error: r.error })

      // Pre-audit existence check — 404 without writing an audit row
      // when nothing exists to change. Also captures previousRole for
      // the audit meta below. Polymorphic-subject lookup as of PR 4.
      const existing = await findMembership(req.workspace!._id, st.value, subjectId)
      if (!existing) {
        return res.status(404).json({
          error: `No membership found for ${st.value} ${subjectId} on workspace ${req.workspace!._id}`,
        })
      }
      const previousRole = existing.role

      const updated = await auditedAction(
        {
          action: AUDIT_ACTIONS.workspaceMember.role_changed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.workspace,
          targetId: req.workspace!._id,
          meta: { subjectType: st.value, subjectId, previousRole, newRole: r.value },
        },
        () => updateMembershipRole(req.workspace!._id, st.value, subjectId, r.value),
      )
      res.json(updated)
    } catch (err) {
      if (err instanceof LastWorkspaceAdminError) {
        return res.status(409).json({ error: err.message })
      }
      // Race: row existed at the existence check but was revoked
      // concurrently before the update landed. Surface as 404; the
      // audit row written by `auditedAction` will already carry
      // result: 'failure' because the repo threw.
      if (err instanceof WorkspaceMembershipNotFoundError) {
        return res.status(404).json({ error: err.message })
      }
      res.status(500).json({
        error: 'Failed to update workspace membership role',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** DELETE /api/workspaces/:workspaceId/members/:subjectType/:subjectId
 *
 * Revoke a membership. Returns 404 if no row matched, 409 on the
 * last-admin invariant.
 *
 * Same audit-correctness shape as PATCH: existence check runs
 * pre-`auditedAction` so a no-op delete doesn't write a misleading
 * `workspaceMember.revoked` success row. A concurrent revoke between
 * the existence check and the actual delete throws
 * `WorkspaceMembershipNotFoundError` from the repo, which
 * `auditedAction` records as `result: 'failure'`. */
router.delete(
  '/:workspaceId/members/:subjectType/:subjectId',
  requireWorkspaceContext,
  async (req, res) => {
    try {
      const gate = canManageWorkspaceMembers(req)
      if (!gate.ok) return res.status(403).json({ error: gate.reason })

      const st = parseSubjectType(req.params.subjectType)
      if (!st.ok) return res.status(st.status).json({ error: st.error })
      const subjectId = String(req.params.subjectId)

      // Pre-audit existence check — same shape as PATCH above.
      const existing = await findMembership(req.workspace!._id, st.value, subjectId)
      if (!existing) {
        return res.status(404).json({
          error: `No membership found for ${st.value} ${subjectId} on workspace ${req.workspace!._id}`,
        })
      }
      const previousRole = existing.role

      await auditedAction(
        {
          action: AUDIT_ACTIONS.workspaceMember.revoked,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.workspace,
          targetId: req.workspace!._id,
          meta: { subjectType: st.value, subjectId, previousRole },
        },
        () => revokeMembership(req.workspace!._id, st.value, subjectId),
      )
      res.json({ ok: true })
    } catch (err) {
      if (err instanceof LastWorkspaceAdminError) {
        return res.status(409).json({ error: err.message })
      }
      if (err instanceof WorkspaceMembershipNotFoundError) {
        return res.status(404).json({ error: err.message })
      }
      res.status(500).json({
        error: 'Failed to revoke workspace membership',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

// Slack-integration routes moved out of this file. The real OAuth +
// destinations surface lives at `routes/slack.ts` (mounted on the
// `/api/workspaces` base alongside this router in `index.ts`); the
// OAuth callback handler lives at `routes/slackOAuth.ts` because its
// URL is workspace-agnostic at the path level.

export default router
