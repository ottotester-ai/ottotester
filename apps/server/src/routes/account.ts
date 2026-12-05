/**
 * /api/account — self-service account lifecycle for the signed-in user.
 * Distinct from `/api/admin/users` (superadmin orphan delete) and org
 * deletion (org owner): this is the user deleting THEIR OWN account,
 * which fans out across every org they belong to.
 *
 *   POST /delete   Schedule the account for deletion (30-day hold).
 *                  Re-auth required (password verified inline). Refused
 *                  with 409 when the user is the sole owner of a shared
 *                  org that still has other members — nothing is touched.
 *   POST /recover  Cancel a pending deletion within the hold. Deliberate
 *                  and explicit — logging in never auto-restores.
 *
 * Layering: goes through the `application/provisioning` orchestrator
 * (`deleteAccount` / `recoverAccount`), never the domain repos directly.
 */
import { Router } from 'express'
import { fromNodeHeaders } from 'better-auth/node'

import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { getAuth } from '@server/infrastructure/auth/betterAuth.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import {
  deleteAccount,
  recoverAccount,
  SoleOwnerOfSharedOrgError,
  PermanentAccountDeleteBlockedError,
  AccountNotRecoverableError,
} from '@server/application/provisioning/index.js'
import { RECOVERY_WINDOW_DAYS } from '@server/domain/orgs/index.js'

const router = Router()

/**
 * POST /api/account/delete — schedule the caller's account for deletion.
 *
 * Requires re-authentication: we re-run sign-in with the caller's email +
 * the password they typed (inline verify — the supported way to confirm a
 * password server-side; a wrong password throws and never touches state).
 * On success the account + solely-owned orgs are soft-deleted, shared
 * memberships dropped, paid subs canceled at period end, and the caller
 * is signed out (sessions revoked inside `deleteAccount`).
 */
router.post('/delete', requireSession, async (req, res) => {
  const body = req.body as { password?: unknown }
  const password = typeof body?.password === 'string' ? body.password : ''
  if (!password) {
    return res.status(400).json({ error: 'Enter your password to confirm.' })
  }

  // Inline re-auth — re-run sign-in; a throw means the password is wrong.
  // Called without `asResponse`, so it verifies without mutating the
  // client's cookies.
  try {
    await getAuth().api.signInEmail({ body: { email: req.user!.email, password } })
  } catch {
    return res.status(401).json({
      code: 'REAUTH_FAILED',
      error: "That password didn't match. Try again.",
    })
  }

  try {
    // Permanent when there is no recovery hold (window 0): the
    // account is purged outright rather than scheduled, so the audit
    // row and the response reflect a completed deletion, not a hold.
    const permanent = RECOVERY_WINDOW_DAYS === 0
    const result = await auditedAction(
      {
        action: permanent
          ? AUDIT_ACTIONS.user.deleted
          : AUDIT_ACTIONS.user.deletion_scheduled,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: req.user!.id,
        meta: { via: req.originalUrl, permanent },
      },
      () => deleteAccount({ userId: req.user!.id, headers: fromNodeHeaders(req.headers) }),
    )
    res.json({ ok: true, permanent: result.permanent, deletionScheduledAt: result.deletedAt })
  } catch (err) {
    if (err instanceof SoleOwnerOfSharedOrgError) {
      // Nothing was mutated — the orchestrator refuses in pass 1.
      return res.status(409).json({
        code: 'SOLE_OWNER_OF_SHARED_ORG',
        error:
          'You solely own organizations that still have other members. Transfer ownership or remove the members first, then try again.',
        orgs: err.orgs,
      })
    }
    if (err instanceof PermanentAccountDeleteBlockedError) {
      // Refused before any mutation on a no-recovery install — nothing deleted.
      return res.status(409).json({
        code: 'PERMANENT_ACCOUNT_DELETE_BLOCKED',
        error:
          err.cause === 'superadmin'
            ? 'This account has Global Admin access. Remove that access before deleting the account.'
            : 'This account still has organizations waiting to be removed. Ask whoever runs OttoTester here to finish removing them, then try again.',
      })
    }
    res.status(500).json({
      error: 'Failed to delete account',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

/**
 * POST /api/account/recover — explicitly cancel a pending deletion within
 * the 30-day hold: restore the account + solely-owned orgs and un-cancel
 * their subscriptions. Deliberate action — never a side effect of logging
 * in (a re-logged-in soft-deleted user reaches this only by choosing to
 * restore; `GET /me` reports `deletionPending` to surface the prompt).
 */
router.post('/recover', requireSession, async (req, res) => {
  try {
    await auditedAction(
      {
        action: AUDIT_ACTIONS.user.deletion_cancelled,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.user,
        targetId: req.user!.id,
        meta: { via: req.originalUrl },
      },
      () => recoverAccount(req.user!.id),
    )
    res.json({ ok: true })
  } catch (err) {
    if (err instanceof AccountNotRecoverableError) {
      return res.status(409).json({
        code: 'ACCOUNT_NOT_RECOVERABLE',
        error: "There's no pending account deletion to restore.",
      })
    }
    res.status(500).json({
      error: 'Failed to restore account',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
