/**
 * /api/orgs — wraps Better Auth's Organization plugin and adds this
 * app's soft-delete semantics.
 *
 * Why wrap rather than expose Better Auth's `/api/auth/organization/*`
 * directly? Two reasons:
 *
 *   1. Soft-delete is *our* extension on top of Better Auth — DELETE
 *      `/api/orgs/:orgId` flips `deletedAt` rather than removing the
 *      record. Better Auth's own delete is a hard-delete; routing
 *      callers through ours preserves the 30-day recovery window.
 *   2. API shape stays consistent with the rest of the app
 *      (`/api/orgs`, `/api/workspaces`, `/api/applications`, ...) so
 *      frontend code only learns one URL convention.
 *
 * Routes:
 *   GET    /api/orgs                                list orgs for current user
 *   GET    /api/orgs/:orgId                         org details (any member role)
 *   PATCH  /api/orgs/:orgId                         rename (owner+admin)
 *   DELETE /api/orgs/:orgId                         soft-delete (owner only)
 *   POST   /api/orgs/:orgId/workspaces              create workspace (owner+admin)
 *   GET    /api/orgs/:orgId/members                 list members (any member role)
 *   PATCH  /api/orgs/:orgId/members/:memberId       change role (owner+admin)
 *   DELETE /api/orgs/:orgId/members/:memberId       remove (owner+admin)
 *   POST   /api/orgs/:orgId/leave                   self-removal (any non-owner)
 *
 * Org creation (POST) lives in `routes/admin/orgs.ts`.
 * Provisioning model: an org is a tenant with billing + governance +
 * support footprint, qualitatively different from a workspace, so
 * spinning one up is a privileged superadmin action — not a self-serve
 * affordance any signed-in user can take. The frontend's Create-org
 * surface lives under `/admin/orgs`, gated by the same superadmin
 * middleware.
 *
 * Org/member data access lives in `domain/orgs/orgRepository.ts` so this
 * router and `infrastructure/auth/middleware.ts` can both import it
 * without forming a cycle.
 */
import { Router } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import {
  DEFAULT_WORKSPACE_NAME,
  createWorkspace,
} from '@server/domain/workspaces/index.js'
import { ORG_ROLES } from '@server/domain/orgs/index.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'
import { type IRunBudgets } from '@server/domain/orgs/settings/orgSettingsRepository.js'
import {
  getOrCreateOrgSettings,
  resolveOrgDefaultRunBudgets,
  runBudgetsToStore,
} from '@server/application/budgets/index.js'
import { hardDeleteOrg } from '@server/application/provisioning/hardDelete.js'
import {
  listOrgsForUser,
  softDeleteOrg,
  findMemberUserId,
} from '@server/domain/orgs/orgRepository.js'
import { RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'
import { listWorkspaceIdsInOrgs, listWorkspacesInOrg } from '@server/domain/workspaces/workspaceRepository.js'
import { cascadeOnOrgMemberRemoval as cascadeWorkspaceGrantsOnOrgRemoval } from '@server/domain/workspaces/memberships/index.js'
import { cascadeOnOrgMemberRemoval as cascadeTeamMembershipsOnOrgRemoval } from '@server/domain/teams/index.js'
import {
  auditedAction,
  auditRepo,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

/** Closed set of roles accepted by the role-change endpoint. Re-uses
 * the canonical list from `db/models/Org.ts` so adding a future role
 * is a single-source-of-truth edit. Better Auth's role field is a
 * free-form string, but the rest of this codebase enforces this set
 * (route guards, picker UI, settings copy). */
const ALLOWED_ROLES: readonly string[] = ORG_ROLES
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  requireSession,
  requireOrgPermission,
} from '@server/infrastructure/auth/middleware.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'

const router = Router()

/** List orgs for the current user (with role). Soft-deleted hidden. */
router.get('/', requireSession, async (req, res) => {
  try {
    const orgs = await listOrgsForUser(req.user!.id)
    res.json(orgs)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list orgs',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Single org details — any member role can read. */
router.get(
  '/:orgId',
  requireOrgPermission('org.read'),
  async (req, res) => {
    res.json({ ...req.org, role: req.role })
  },
)

/** Rename / update org metadata (just `name` for v1). Owner+admin
 * only. The slug stays stable across renames — frontend exposes a
 * separate "change URL slug" affordance later if anyone asks. */
router.patch('/:orgId', requireOrgPermission('org.update'), async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    if (!name) {
      return res.status(400).json({ error: 'name is required' })
    }
    const auth = getAuth()
    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.org.updated,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: req.org!._id,
        before: { name: req.org!.name },
        meta: { via: req.originalUrl },
      },
      () =>
        auth.api.updateOrganization({
          body: { data: { name }, organizationId: req.org!._id },
          headers: fromNodeHeaders(req.headers),
        }),
      () => ({ name }),
    )
    res.json(updated)
  } catch (err) {
    const e = err as { status?: number; message?: string; body?: unknown }
    if (e?.status && typeof e.status === 'number') {
      return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
    }
    res.status(500).json({
      error: 'Failed to rename org',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Read the org's effective entitlements. Returns
 * `{ limits, features }` from the entitlement port's `effectiveFor`
 * (`application/entitlement`): unbounded with every feature on for a
 * self-hoster, read from OttoCloud for a hosted org. Used by the
 * frontend `useHasFeature` hook to drive lock-state rendering on
 * gated capabilities (Slack integration, SSO, etc.). Gated by
 * `org.read` so every org member can read it — the entitlements
 * affect what features users see, not just what admins configure.
 *
 * The response shape carries `features` as an array (not Set) so it's
 * JSON-serializable; the frontend re-constructs a Set on receipt. */
router.get(
  '/:orgId/entitlements',
  requireOrgPermission('org.read'),
  async (req, res) => {
    try {
      const result = await entitlement().effectiveFor(req.org!._id)
      res.json({
        limits: result.limits,
        features: Array.from(result.features),
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to read entitlements',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** List members of the org with their user info attached.
 * Any member role can read — needed for the Members tab UI. */
router.get(
  '/:orgId/members',
  requireOrgPermission('members.list'),
  async (req, res) => {
    try {
      const auth = getAuth()
      const result = await auth.api.listMembers({
        query: { organizationId: req.org!._id },
        headers: fromNodeHeaders(req.headers),
      })
      res.json(result)
    } catch (err) {
      res.status(500).json({
        error: 'Failed to list members',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Change a member's role. Owner+admin only.
 *
 * Caveat for transferring ownership: setting another member to `owner`
 * does NOT automatically demote the current owner. Better Auth allows
 * multiple owners. The frontend's "Transfer ownership" flow is
 * responsible for first promoting the new owner, then demoting the
 * old. For non-ownership role changes (member ↔ admin ↔ reviewer)
 * this caveat doesn't apply. */
router.patch(
  '/:orgId/members/:memberId',
  requireOrgPermission('members.changeRole'),
  async (req, res) => {
    try {
      const role = req.body?.role
      if (typeof role !== 'string' || !ALLOWED_ROLES.includes(role as never)) {
        return res.status(400).json({
          error: `role is required and must be one of: ${ALLOWED_ROLES.join(', ')}`,
        })
      }
      // Promoting a member to `owner` is the ownership-transfer path
      // and is gated more tightly than ordinary role changes — only
      // an existing owner can do it. Admins can manage every other
      // role transition (admin ↔ tester ↔ reviewer) but cannot mint
      // new owners (would let an admin self-promote in cooperation
      // with a target). Sourced from PERMISSIONS.org.transferOwnership.
      if (role === 'owner' && req.role !== 'owner') {
        return res.status(403).json({
          error: `Role '${req.role}' cannot promote a member to 'owner'. Only an owner can transfer ownership.`,
          action: 'org.transferOwnership',
        })
      }
      const auth = getAuth()
      // Snapshot the existing role BEFORE the update so the audit
      // row carries the full transition. listMembers is the
      // cheapest read here — same call the Members tab does on
      // open. Tolerate failure: a missing snapshot means the audit
      // row has no `before` but the update still proceeds.
      let beforeRole: string | undefined
      try {
        const members = (await auth.api.listMembers({
          query: { organizationId: req.org!._id },
          headers: fromNodeHeaders(req.headers),
        })) as { members?: Array<{ id: string; role: string }> }
        beforeRole = members.members?.find(
          (m) => m.id === (req.params.memberId as string),
        )?.role
      } catch {
        // Best-effort — the role change itself is what matters.
      }
      const updated = await auditedAction(
        {
          action: AUDIT_ACTIONS.member.role_changed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.member,
          targetId: req.params.memberId as string,
          before: beforeRole ? { role: beforeRole } : undefined,
          meta: { via: req.originalUrl },
        },
        () =>
          auth.api.updateMemberRole({
            body: {
              memberId: req.params.memberId as string,
              role,
              organizationId: req.org!._id,
            } as never,
            headers: fromNodeHeaders(req.headers),
          }),
        () => ({ role }),
      )
      res.json(updated)
    } catch (err) {
      const e = err as { status?: number; message?: string; body?: unknown }
      if (e?.status && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
      }
      res.status(500).json({
        error: 'Failed to change member role',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Remove a member from the org. Owner+admin only. Better Auth
 * blocks removing the sole owner — the frontend should hide this
 * action for the calling user's own row (use POST /leave instead).
 *
 * After the member is removed, cascade two cleanup
 * passes so the removed user's workspace grants and team
 * memberships in this org don't outlive their org membership:
 *   1. workspaceMembership cascade (direct-user grants in this
 *      org's workspaces).
 *   2. team-membership cascade (the user's TeamMember rows in
 *      teams of this org).
 * Both run inside the same audited action; the cascade counts land
 * in the audit row's `after` field (via `auditedAction`'s
 * `captureAfter` callback) next to the removal event. The `meta`
 * field at call time still carries the static `via` URL and the
 * removedUserId.
 *
 * Capturing the userId BEFORE the Better Auth removeMember call is
 * load-bearing — once the member row is gone, `findMemberUserId`
 * returns null and the cascade targets are unknowable. */
router.delete(
  '/:orgId/members/:memberId',
  requireOrgPermission('members.remove'),
  async (req, res) => {
    try {
      const auth = getAuth()
      const memberId = req.params.memberId as string
      // Capture the removed user's userId BEFORE Better Auth deletes
      // the row. Null is tolerated — the cascade no-ops on the
      // unknown-user case rather than failing the parent action.
      const removedUserId = await findMemberUserId(req.org!._id, memberId)

      const cascadeCounts = await auditedAction(
        {
          action: AUDIT_ACTIONS.member.removed,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.member,
          targetId: memberId,
          meta: { via: req.originalUrl, removedUserId },
        },
        async () => {
          // 1. Better Auth removes the org membership row.
          await auth.api.removeMember({
            body: {
              memberIdOrEmail: memberId,
              organizationId: req.org!._id,
            },
            headers: fromNodeHeaders(req.headers),
          })
          // 2. Cascade workspaceMembership rows (direct user grants).
          // No-op if we couldn't resolve the userId or the org has
          // no workspaces.
          let wsCascade = { removed: 0, affectedWorkspaceIds: [] as string[] }
          let teamCascade = { removed: 0, affectedTeamIds: [] as string[] }
          if (removedUserId) {
            const workspaceIds = await listWorkspaceIdsInOrgs([req.org!._id])
            wsCascade = await cascadeWorkspaceGrantsOnOrgRemoval(
              removedUserId,
              workspaceIds,
            )
            // 3. Cascade team-membership rows.
            teamCascade = await cascadeTeamMembershipsOnOrgRemoval(
              removedUserId,
              req.org!._id,
            )
          }
          return { wsCascade, teamCascade }
        },
        (out) => ({
          cascadedWorkspaceGrants: out.wsCascade.removed,
          cascadedWorkspaceIds: out.wsCascade.affectedWorkspaceIds,
          cascadedTeamMemberships: out.teamCascade.removed,
          cascadedTeamIds: out.teamCascade.affectedTeamIds,
        }),
      )

      res.json({
        ok: true,
        cascade: {
          workspaceGrants: cascadeCounts.wsCascade.removed,
          affectedWorkspaceIds: cascadeCounts.wsCascade.affectedWorkspaceIds,
          teamMemberships: cascadeCounts.teamCascade.removed,
          affectedTeamIds: cascadeCounts.teamCascade.affectedTeamIds,
        },
      })
    } catch (err) {
      const e = err as { status?: number; message?: string; body?: unknown }
      if (e?.status && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
      }
      res.status(500).json({
        error: 'Failed to remove member',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Self-removal — caller leaves the org. Any non-owner role.
 * Better Auth blocks the sole owner from leaving (locked decision §10:
 * last-owner-leaves requires transfer first). Surface that as a 4xx
 * with the original message rather than swallowing it. */
router.post(
  '/:orgId/leave',
  requireOrgPermission('members.leave'),
  async (req, res) => {
    try {
      const auth = getAuth()
      await auditedAction(
        {
          action: AUDIT_ACTIONS.member.self_left,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          // For self-leave the target IS the actor — record the
          // user id so an org-scoped query finds it under both
          // axes.
          targetType: AUDIT_TARGET_TYPES.user,
          targetId: req.user!.id,
          meta: { via: req.originalUrl, role: req.role },
        },
        () =>
          auth.api.leaveOrganization({
            body: { organizationId: req.org!._id },
            headers: fromNodeHeaders(req.headers),
          }),
      )
      res.json({ ok: true })
    } catch (err) {
      const e = err as { status?: number; message?: string; body?: unknown }
      if (e?.status && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
      }
      res.status(500).json({
        error: 'Failed to leave org',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Create an invitation. Owner+admin only. Better Auth's plugin
 * sends the email via the `sendInvitationEmail` callback in
 * infrastructure/auth/betterAuth.ts; this route is the entry point. */
router.post(
  '/:orgId/invitations',
  requireOrgPermission('invitations.create'),
  async (req, res) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : ''
      const role = req.body?.role ?? 'member'
      if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'email is required' })
      }
      if (!ALLOWED_ROLES.includes(role)) {
        return res.status(400).json({
          error: `role must be one of: ${ALLOWED_ROLES.join(', ')}`,
        })
      }
      const auth = getAuth()
      // Manual audit (not auditedAction) — same reason as org.created
      // above: the invitation id is needed
      // as targetId so subsequent accept/reject/cancel events on
      // this invitation share the same target — without that the
      // audit trail for one invitation fragments across two
      // identifiers (email here, invitation id everywhere else).
      let created: Awaited<ReturnType<typeof auth.api.createInvitation>>
      try {
        created = await auth.api.createInvitation({
          body: { email, role, organizationId: req.org!._id } as never,
          headers: fromNodeHeaders(req.headers),
        })
      } catch (err) {
        void auditRepo
          .record({
            action: AUDIT_ACTIONS.member.invited,
            actorUserId: req.user!.id,
            actorOrgId: req.org!._id,
            targetType: AUDIT_TARGET_TYPES.invitation,
            // No invitation id on the failure path — email is the
            // next best correlation key.
            targetId: email,
            meta: { email, role, via: req.originalUrl },
            result: 'failure',
            failureReason: err instanceof Error ? err.message : String(err),
          })
          .catch(() => {})
        throw err
      }
      void auditRepo
        .record({
          action: AUDIT_ACTIONS.member.invited,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.invitation,
          targetId: (created as { id?: string } | null | undefined)?.id ?? email,
          meta: { email, role, via: req.originalUrl },
          after: {
            invitationId: (created as { id?: string } | null | undefined)?.id ?? null,
            email,
            role,
          },
          result: 'success',
        })
        .catch(() => {})
      res.status(201).json(created)
    } catch (err) {
      const e = err as { status?: number; message?: string; body?: unknown }
      if (e?.status && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
      }
      res.status(500).json({
        error: 'Failed to create invitation',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** List pending invitations for the org. Owner+admin only — not
 * exposed to members since Phase 5c-1's UI doesn't surface a
 * per-org pending list to non-admins. */
router.get(
  '/:orgId/invitations',
  requireOrgPermission('invitations.list'),
  async (req, res) => {
    try {
      const auth = getAuth()
      const result = await auth.api.listInvitations({
        query: { organizationId: req.org!._id },
        headers: fromNodeHeaders(req.headers),
      })
      res.json(result)
    } catch (err) {
      res.status(500).json({
        error: 'Failed to list invitations',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Cancel a pending invitation. Owner+admin only. */
router.delete(
  '/:orgId/invitations/:invitationId',
  requireOrgPermission('invitations.revoke'),
  async (req, res) => {
    try {
      const auth = getAuth()
      await auditedAction(
        {
          action: AUDIT_ACTIONS.member.invitation_canceled,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.invitation,
          targetId: req.params.invitationId as string,
          meta: { via: req.originalUrl },
        },
        () =>
          auth.api.cancelInvitation({
            body: { invitationId: req.params.invitationId as string },
            headers: fromNodeHeaders(req.headers),
          }),
      )
      res.json({ ok: true })
    } catch (err) {
      const e = err as { status?: number; message?: string; body?: unknown }
      if (e?.status && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message ?? 'Better Auth error', body: e.body })
      }
      res.status(500).json({
        error: 'Failed to cancel invitation',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Soft-delete the org. Sets `deletedAt = now`; the cascade hard-delete
 * after the recovery window expires runs in application/scheduling/
 * hardDeleteSweep.ts (Phase 5c-2). Owner only. */
router.delete('/:orgId', requireOrgPermission('org.delete'), async (req, res) => {
  try {
    // With no recovery hold (RECOVERY_WINDOW_DAYS=0, the default) the
    // delete is permanent on the spot — a soft-deleted row would be
    // instantly past its zero-length window, which reads as an
    // unrecoverable "expired" record with a restore screen that can't
    // work. So hard-delete via the cascade instead. A positive
    // window keeps the soft-delete + recovery flow.
    const permanent = RECOVERY_WINDOW_DAYS === 0
    await auditedAction(
      {
        action: permanent
          ? AUDIT_ACTIONS.org.hard_deleted
          : AUDIT_ACTIONS.org.soft_deleted,
        actorUserId: req.user!.id,
        actorOrgId: req.org!._id,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: req.org!._id,
        before: { name: req.org!.name, slug: req.org!.slug },
        meta: { via: req.originalUrl, permanent },
      },
      async () => {
        if (permanent) {
          await hardDeleteOrg(req.org!._id)
        } else {
          await softDeleteOrg(req.org!._id)
        }
      },
    )
    res.json({ ok: true, permanent })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to delete org',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/** Defense-in-depth entitlement gate for the run-budgets routes.
 * The Org Settings → Run Budgets editor is gated behind the
 * `runBudgets.configure` plan-feature (off for every plan at launch).
 * The frontend hides the tab when not entitled, but the routes must
 * also reject directly-crafted requests — the UI hide is not the
 * security boundary.
 *
 * Returns `true` when the response was already sent (the org isn't
 * entitled → the gate wrote the 403); the caller short-circuits.
 * Mirrors the per-handler try/catch shape the Slack routes use for
 * `requirePlanFeature`, lifted into one helper because both the read
 * and write run-budgets handlers need it (refactor-for-reuse vs
 * copy-paste). A future gated org-settings route reuses this.
 *
 * NOTE: this gates only the run-budgets CONFIGURATION surface. The
 * agent pipeline still applies the iteration caps at runtime with
 * their resolved defaults (see `application/budgets/`). Gating the
 * editor never disables budget enforcement. */
async function ensureRunBudgetsEntitled(
  orgId: string,
  res: import('express').Response,
): Promise<boolean> {
  try {
    await entitlement().requireFeature(orgId, 'runBudgets.configure')
    return false
  } catch (err) {
    if (err instanceof PlanError) {
      res.status(err.status).json({
        error: err.code,
        message: err.message,
        upgradeHint: err.upgradeHint,
        detail: err.detail,
      })
      return true
    }
    throw err
  }
}

/** Read org settings. Owner+admin only. Gated behind
 * `runBudgets.configure` — this endpoint's response payload is
 * run-budgets-specific (orgId + runBudgets + timestamps only; tier /
 * limitOverride / planId / entitlementOverride / CI settings on the
 * underlying doc are NOT exposed here), so gating the whole route is
 * scoped exactly to the run-budgets surface and doesn't withhold
 * unrelated org settings.
 *
 * The DB doc may have any subset of `runBudgets` fields populated —
 * fresh orgs have none, others may have explicit values for some
 * fields. The resolver on the backend handles undefined fields by
 * falling through Global Admin → env → built-ins. The frontend form,
 * however, needs stable numeric inputs. So this endpoint fills any
 * unset field with what runs use for it (`resolveOrgDefaultRunBudgets`)
 * *in the response payload only* — the DB doc stays as-is, so the
 * resolver continues to see "user explicitly set X" vs "no preference,
 * use env" correctly. Filling with the built-ins instead showed a lower
 * number than runs use, and saving the form pinned it. The same values
 * go out as `defaults`, for each field's "Default N". */
router.get(
  '/:orgId/settings',
  requireOrgPermission('org.readSettings'),
  async (req, res) => {
    try {
      if (await ensureRunBudgetsEntitled(req.org!._id, res)) return
      const settings = await getOrCreateOrgSettings(req.org!._id)
      const defaults = resolveOrgDefaultRunBudgets()
      res.json({
        orgId: settings.orgId,
        runBudgets: {
          ...defaults,
          ...(settings.runBudgets ?? {}),
        },
        defaults,
        createdAt: settings.createdAt,
        updatedAt: settings.updatedAt,
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to read org settings',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Validates a run-budgets payload — every field is required, every
 * value must be a positive integer. Returns a typed budget on success
 * or a string message on failure. */
function validateRunBudgets(input: unknown): { ok: true; value: IRunBudgets } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'runBudgets payload is required' }
  }
  const r = input as Record<string, unknown>
  const fields: Array<keyof IRunBudgets> = [
    'iterationsPerTestCase',
    'iterationsPerScript',
    'iterationsPerHeal',
  ]
  const out: Partial<IRunBudgets> = {}
  for (const f of fields) {
    const v = r[f]
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v <= 0) {
      return { ok: false, error: `${f} must be a positive integer` }
    }
    out[f] = v
  }
  return { ok: true, value: out as IRunBudgets }
}

/** Update org run-budgets. Owner+admin only. Validates
 * each field is a positive integer; otherwise 400 with a clear message
 * pointing at the offending field.
 *
 * Stores only what `runBudgetsToStore` keeps: a field the org never set
 * and the admin left at its default stays unset, so an untouched save
 * cannot turn an inherited default into a capped org value. The reply is
 * filled the same way as the read. */
router.patch(
  '/:orgId/settings/run-budgets',
  requireOrgPermission('org.writeSettings'),
  async (req, res) => {
    try {
      if (await ensureRunBudgetsEntitled(req.org!._id, res)) return
      const result = validateRunBudgets(req.body)
      if (!result.ok) {
        return res.status(400).json({ error: result.error })
      }
      const current = await getOrCreateOrgSettings(req.org!._id)
      const defaults = resolveOrgDefaultRunBudgets()
      const updated = await orgSettingsRepo.upsertRunBudgetsByOrgId(
        req.org!._id,
        runBudgetsToStore(result.value, current.runBudgets, defaults),
      )
      res.json({
        orgId: updated.orgId,
        runBudgets: { ...defaults, ...(updated.runBudgets ?? {}) },
        defaults,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to update run budgets',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Which workspaces a first-time single-sign-on user can read.
 * Owner + admin, gated by the `sso` plan feature.
 *
 * A separate pair from `GET /:orgId/settings`, deliberately: that
 * endpoint sits behind the run-budgets entitlement, so for most orgs it
 * 403s. Reusing it would have made this setting unreachable for exactly
 * the customers who need it.
 *
 * The response echoes the org's live workspaces alongside the choice so
 * the screen can render the picker in one call, and so an id whose
 * workspace has since been deleted simply does not appear rather than
 * showing as a phantom row. */
router.get(
  '/:orgId/settings/sso',
  requireOrgPermission('org.readSettings'),
  async (req, res) => {
    try {
      await entitlement().requireFeature(req.org!._id, 'sso')
      const settings = await orgSettingsRepo.findByOrgId(req.org!._id)
      const workspaces = await listWorkspacesInOrg(req.org!._id)
      const live = new Set(workspaces.map((w) => w._id))
      res.json({
        orgId: req.org!._id,
        workspaces: workspaces.map((w) => ({ _id: w._id, name: w.name })),
        defaultWorkspaceIds: (settings?.ssoDefaultWorkspaceIds ?? []).filter((id) => live.has(id)),
      })
    } catch (err) {
      const status = (err as { status?: number } | null)?.status
      if (status === 403) {
        return res.status(403).json({
          error: 'plan-feature-not-entitled',
          message: "Your plan doesn't include single sign-on. Change your plan to turn this on.",
        })
      }
      res.status(500).json({
        error: 'Failed to read single sign-on settings',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Set which workspaces a first-time single-sign-on user can read.
 * Owner + admin, gated by the `sso` plan feature. An empty list is a
 * valid choice and clears the setting. */
router.patch(
  '/:orgId/settings/sso',
  requireOrgPermission('org.writeSettings'),
  async (req, res) => {
    try {
      await entitlement().requireFeature(req.org!._id, 'sso')

      const raw = (req.body as { defaultWorkspaceIds?: unknown } | null)?.defaultWorkspaceIds
      if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string')) {
        return res.status(400).json({ error: 'defaultWorkspaceIds must be a list of workspace ids' })
      }
      const requested = [...new Set(raw as string[])]

      // Only this org's own live workspaces may be chosen. Without this
      // an owner could name a workspace in someone else's org and have
      // their people granted read access to it on first sign-in — the
      // provisioning hook re-checks too, but a tenant boundary is worth
      // holding at every layer that can.
      const live = new Set((await listWorkspacesInOrg(req.org!._id)).map((w) => w._id))
      const unknown = requested.filter((id) => !live.has(id))
      if (unknown.length > 0) {
        return res.status(400).json({
          error: 'Those workspaces are not part of this organization.',
        })
      }

      await orgSettingsRepo.upsertSsoWorkspacesByOrgId(req.org!._id, requested)

      void auditRepo
        .record({
          action: AUDIT_ACTIONS.sso.default_workspaces_updated,
          actorUserId: req.user!.id,
          actorOrgId: req.org!._id,
          targetType: AUDIT_TARGET_TYPES.sso_connection,
          targetId: req.org!._id,
          meta: { chosenCount: requested.length, via: req.originalUrl },
          after: { defaultWorkspaceIds: requested },
          result: 'success',
        })
        .catch(() => {})

      res.json({ orgId: req.org!._id, defaultWorkspaceIds: requested })
    } catch (err) {
      const status = (err as { status?: number } | null)?.status
      if (status === 403) {
        return res.status(403).json({
          error: 'plan-feature-not-entitled',
          message: "Your plan doesn't include single sign-on. Change your plan to turn this on.",
        })
      }
      res.status(500).json({
        error: 'Failed to update single sign-on settings',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

/** Create a workspace inside the org. Owner+admin only. */
router.post(
  '/:orgId/workspaces',
  requireOrgPermission('workspaces.create'),
  async (req, res) => {
    try {
      // Plan capacity gate (maxWorkspaces dimension).
      // Throws PlanError(402) when the org has hit its workspace cap.
      // Caught + mapped to HTTP in the catch block below alongside
      // the existing error handling.
      await entitlement().requireCapacity(req.org!._id, { kind: 'workspace-create' })

      const name = (req.body?.name ?? '').trim() || DEFAULT_WORKSPACE_NAME

      const ws = await createWorkspace({
        orgId: req.org!._id,
        name,
      })

      // Workspace-creator auto-Admin (ADR 0010): the creating user
      // gets an explicit `WorkspaceMembership` row at role `admin`
      // with provenance `workspace-creator-auto`. Without this, the
      // creator would lose access to their own workspace, because
      // route enforcement consults `req.workspaceRole` (org Owners
      // would still reach it via implicit-Admin, but org Admins /
      // Members would 403). Best-effort: if the grant fails we still
      // return the created workspace (the user can be re-granted
      // manually) but log the failure for ops.
      try {
        const { grantMembership } = await import(
          '@server/domain/workspaces/memberships/index.js'
        )
        await grantMembership({
          workspaceId: ws._id,
          subjectType: 'user',
          subjectId: req.user!.id,
          role: 'admin',
          grantedBy: req.user!.id,
          grantedOrigin: 'workspace-creator-auto',
        })
      } catch (grantErr) {
        console.warn(
          `[workspace-create] auto-Admin grant failed for workspace ${ws._id} ` +
            `creator ${req.user!.id}; user will need a manual grant: ` +
            `${grantErr instanceof Error ? grantErr.message : String(grantErr)}`,
        )
      }

      res.status(201).json(ws)
    } catch (err) {
      // PlanError → 402 with structured detail. Mirrors
      // the same map in `routes/applications.ts` so capacity errors
      // surface consistently across both create seams.
      if (err instanceof PlanError) {
        res.status(err.status).json({
          error: err.code,
          message: err.message,
          upgradeHint: err.upgradeHint,
          detail: err.detail,
        })
        return
      }
      res.status(500).json({
        error: 'Failed to create workspace',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  },
)

export default router
