/**
 * /api/admin/superadmin-grants — superadmin-only grant management.
 *
 * Three endpoints:
 *
 *   - `GET    /api/admin/superadmin-grants` — list every active grant
 *     with grantee email + grantor email + grantedAt. Sorted by
 *     `grantedAt` ascending (oldest first; matches the audit-log
 *     chronology). Read-only.
 *
 *   - `POST   /api/admin/superadmin-grants` — grant superadmin status
 *     to a user identified by email. Body: `{ email }`. The email is
 *     resolved against the `users` collection; missing emails return
 *     400 ("they must sign up first"), same shape as the org-create
 *     missing-owner flow. The grant is then created, the User-doc
 *     flag is projected, and the audit event is recorded — all
 *     wrapped in `auditedAction` against `superadmin.grant_created`.
 *     409 if the user already holds a grant.
 *
 *   - `DELETE /api/admin/superadmin-grants/:userId` — revoke a grant
 *     by user id. Self-revoke is REFUSED at this layer (`req.user.id
 *     === targetUserId` → 403); the frontend additionally disables
 *     the revoke control on the requester's own row as defense in
 *     depth. 404 if no grant exists for that user. Wrapped in
 *     `auditedAction` against `superadmin.grant_revoked`.
 *
 * All endpoints sit behind `requireSession` + `requireSuperadmin` —
 * which reads the grant collection on every
 * request (no in-memory cache). A self-revoke that succeeded would
 * therefore lock the actor out on the NEXT request; this layer's
 * self-revoke refusal is the primary protection ("you cannot
 * accidentally lock yourself out"). The route does NOT attempt to
 * gate on "is there at least one OTHER grant remaining?" — that
 * would require a count-and-delete dance that races, and the
 * self-revoke rule is sufficient (a non-self-revoke can leave zero
 * grants, but in that case the revoker still has their own grant
 * by definition).
 *
 * Why a sibling file under `routes/admin/`: trust boundary. Grant
 * management is by definition a superadmin-tier operation
 * (CLAUDE.md §"routes/admin/" — directory groups routes by gate).
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  findUserByEmail,
  findUsersByIds,
} from '@server/infrastructure/auth/userRepository.js'
import {
  SuperadminGrantAlreadyExistsError,
  SuperadminGrantNotFoundError,
  SYSTEM_BOOTSTRAP_GRANTOR,
  FIRST_ACCOUNT_GRANTOR,
  createGrant,
  deleteGrantByUserId,
  findGrantByUserId,
  listAllGrants,
  type ISuperadminGrant,
} from '@server/domain/superadminGrants/index.js'
import {
  projectGrantOnUserFlag,
  clearGrantOnUserFlag,
} from '@server/application/access/index.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

// ── Types (wire shapes) ─────────────────────────────────────────────────

export interface SuperadminGrantRow {
  id: string
  userId: string
  /** Grantee's email — denormalized from the User doc at read time so
   * the admin UI doesn't need a second round-trip. `null` when the
   * User row is missing (pathological — grant survived a User
   * hard-delete; surface so the operator can clean up). */
  email: string | null
  /** Grantor's user id. The literal string `'system:bootstrap'` for
   * env-bootstrap grants. */
  grantedBy: string
  /** Grantor's email if `grantedBy` resolves to a User row. `null`
   * for `'system:bootstrap'` AND for grants whose grantor User row
   * was hard-deleted. The admin UI shows "System (env bootstrap)" for
   * the former and a fallback id-string for the latter. */
  grantedByEmail: string | null
  grantedAt: string
}

// ── GET ─────────────────────────────────────────────────────────────────

/** List every grant with grantee + grantor emails resolved.
 *
 * Two batch lookups against `users` (no N+1): one for grantee ids, one
 * for grantor ids. The two sets typically overlap heavily so a future
 * optimization could merge into one query — kept separate for
 * readability since the collection is tiny. */
/** The grantors that name a rule rather than a person. */
function isSystemGrantor(id: string): boolean {
  return id === SYSTEM_BOOTSTRAP_GRANTOR || id === FIRST_ACCOUNT_GRANTOR
}

router.get('/', async (_req, res) => {
  try {
    const grants = await listAllGrants()
    const granteeIds = grants.map((g) => g.userId)
    // System bootstrap grants have a sentinel grantor — exclude from
    // the lookup so we don't probe `users` for a string that isn't a
    // user id.
    const grantorIds = grants
      .map((g) => g.grantedBy)
      .filter((id) => !isSystemGrantor(id))
    const [granteesById, grantorsById] = await Promise.all([
      findUsersByIds(granteeIds),
      findUsersByIds(grantorIds),
    ])
    const rows: SuperadminGrantRow[] = grants.map((g) => ({
      id: g._id,
      userId: g.userId,
      email: granteesById.get(g.userId)?.email ?? null,
      grantedBy: g.grantedBy,
      grantedByEmail:
        isSystemGrantor(g.grantedBy)
          ? null
          : grantorsById.get(g.grantedBy)?.email ?? null,
      grantedAt: g.grantedAt.toISOString(),
    }))
    res.json({ grants: rows })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list superadmin grants',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── POST ────────────────────────────────────────────────────────────────

interface CreateBody {
  email: string
}

/** Create a grant for the user identified by email. The acting
 * superadmin's id (req.user.id) is recorded as `grantedBy`.
 *
 * Audit shape: `auditedAction` wraps the create — success records the
 * grantee + grantor + grantedAt in the row's `after` field; failure
 * (validation, duplicate, etc.) records `result: 'failure'` with the
 * thrown reason. The wrapped function runs the create + the User-flag
 * projection in sequence; if the projection throws, the audit row
 * still records failure but the grant itself has already been
 * written — the operator sees a 500 and can reconcile via the admin
 * UI (next-request middleware reads the grant collection which is
 * the source of truth, so authz is correct either way). */
router.post('/', async (req, res) => {
  const body = req.body as Partial<CreateBody> | undefined
  const email = typeof body?.email === 'string' ? body.email.trim() : ''
  if (!email) {
    return res.status(400).json({ error: 'email is required' })
  }

  // Resolve email → User row up front so the duplicate-check, the
  // grant create, and the audit row all key on the resolved userId.
  const targetUser = await findUserByEmail(email)
  if (!targetUser) {
    return res.status(400).json({
      error: `No user found with email "${email}" — they must sign up before they can be granted superadmin.`,
    })
  }

  try {
    const grant = await auditedAction<ISuperadminGrant>(
      {
        action: AUDIT_ACTIONS.superadmin.grant_created,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: targetUser.id,
        meta: { email: targetUser.email, via: req.originalUrl },
      },
      async () => {
        const created = await createGrant({
          userId: targetUser.id,
          grantedBy: req.user!.id,
        })
        // Project to the User-doc flag so Better Auth's admin plugin
        // and any pre-Slice-1 session-flag readers see the change.
        // If the projection throws, auditedAction records failure
        // and the route's catch below returns 500; the grant
        // collection (source of truth) is already correct.
        await projectGrantOnUserFlag(targetUser.id)
        return created
      },
      (g) => ({
        grantedBy: g.grantedBy,
        grantedAt: g.grantedAt.toISOString(),
      }),
    )
    res.status(201).json({
      grant: {
        id: grant._id,
        userId: grant.userId,
        email: targetUser.email,
        grantedBy: grant.grantedBy,
        grantedByEmail: req.user!.email,
        grantedAt: grant.grantedAt.toISOString(),
      } satisfies SuperadminGrantRow,
    })
  } catch (err) {
    if (err instanceof SuperadminGrantAlreadyExistsError) {
      return res.status(409).json({
        error: `User '${email}' already holds a superadmin grant.`,
      })
    }
    res.status(500).json({
      error: 'Failed to create superadmin grant',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// ── DELETE ──────────────────────────────────────────────────────────────

/** Revoke a grant by user id. The acting superadmin's id is recorded
 * as the actor on the audit row; the revokee's id is the target.
 *
 * Self-revoke refusal: `req.user.id === targetUserId` returns 403
 * BEFORE the wrapped action runs (so no audit row is written for a
 * refused attempt — the refusal is a precondition violation, not an
 * action the system performed). The frontend additionally disables
 * the revoke control on the requester's own row. */
router.delete('/:userId', async (req, res) => {
  const rawId = req.params.userId
  const targetUserId = Array.isArray(rawId) ? rawId[0] : rawId
  if (!targetUserId) {
    return res.status(400).json({ error: 'userId path param is required' })
  }
  if (targetUserId === req.user!.id) {
    return res.status(403).json({
      error:
        'You cannot revoke your own superadmin grant. Ask another superadmin to revoke it for you.',
    })
  }

  // Read the existing grant up front so the audit row's `before`
  // captures the grantor + grantedAt — same pattern as the
  // billing-recompute handler in `admin/billing.ts`. The `before`
  // feeds auditedAction's context, which takes the snapshot up front.
  const existing = await findGrantByUserId(targetUserId)
  if (!existing) {
    return res.status(404).json({
      error: `No superadmin grant exists for user '${targetUserId}'.`,
    })
  }

  // Resolve the revokee's email up front so the audit row's meta is
  // self-contained — investigators looking at "who got their grant
  // revoked" don't have to join back to a possibly-hard-deleted User
  // row. The forensic-readability rule mirrors the create path's
  // `meta.email`.
  const revokeeUsers = await findUsersByIds([targetUserId])
  const revokeeEmail = revokeeUsers.get(targetUserId)?.email ?? null

  try {
    await auditedAction<ISuperadminGrant>(
      {
        action: AUDIT_ACTIONS.superadmin.grant_revoked,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: targetUserId,
        before: {
          grantedBy: existing.grantedBy,
          grantedAt: existing.grantedAt.toISOString(),
        },
        meta: { email: revokeeEmail, via: req.originalUrl },
      },
      async () => {
        const deleted = await deleteGrantByUserId(targetUserId)
        // Clear the User-doc flag. Soft-failure (User row missing)
        // is logged but doesn't throw — see clearGrantOnUserFlag.
        await clearGrantOnUserFlag(targetUserId)
        return deleted
      },
    )
    res.status(204).end()
  } catch (err) {
    if (err instanceof SuperadminGrantNotFoundError) {
      // Race: another request deleted between our findGrantByUserId
      // and the auditedAction. Treat as a 404 — same outcome.
      return res.status(404).json({
        error: `No superadmin grant exists for user '${targetUserId}'.`,
      })
    }
    res.status(500).json({
      error: 'Failed to revoke superadmin grant',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
