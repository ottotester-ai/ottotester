/**
 * /api/onboarding — the entry point that gives a newly-verified user
 * somewhere to land.
 *
 * One endpoint. The onboarding gate calls it once the user is
 * authenticated and has no org, and it resolves where they go:
 *
 *   POST /resolve  invite-wins → provision the personal org → an action
 *
 * The open engine has no plans, no checkout, and no trial: an install
 * that does not bill its customers just needs every new user to have a
 * personal org and a workspace. The plan-choice, Stripe-checkout, and
 * checkout-status endpoints this route used to carry moved to OttoCloud
 * with the rest of billing.
 *
 * **Layering:** this is application-layer orchestration behind a door —
 * it forwards to `provisionPersonalOrg` and reads the org/invitation
 * repositories, nothing lower.
 */
import { Router } from 'express'
import { fromNodeHeaders } from 'better-auth/node'

import { requireSession } from '@server/infrastructure/auth/middleware.js'
import { hasPendingInvitation } from '@server/domain/orgs/invitationRepository.js'
import { provisionPersonalOrg } from '@server/application/provisioning/index.js'
import * as termsConsentRepo from '@server/domain/users/termsConsentRepository.js'
import { CURRENT_TERMS_VERSION } from '@server/db/models/TermsConsent.js'
import { asksForAgreement } from '@server/domain/users/legalDocuments.js'

const router = Router()

/**
 * POST /api/onboarding/resolve — called by the onboarding gate once the
 * user is authenticated. Invite-wins:
 *
 *   1. pending invite → `{ action: 'invite' }` (join the inviting org; no
 *      provision). Enforced here too, not just in the gate — defense in
 *      depth.
 *   2. personal org soft-deleted, still within its window → `{ action:
 *      'recover', orgId, recoverableUntil }` (don't mint a duplicate; the
 *      client offers a one-click restore). Past the window, provisioning
 *      reclaims the slug and mints fresh, so this returns `workspace`.
 *   3. otherwise → provision the personal org + default workspace and drop
 *      them into it: `{ action: 'workspace', orgId }`.
 *
 * Whichever branch it takes, it records the user's Terms-of-Service consent
 * first, when this installation asks for any (`TERMS_URL` or `PRIVACY_URL`
 * is set) — the signup form gates submission on accepting them, and this is
 * the earliest authenticated point at which that acceptance can be written
 * durably. An installation that sets neither shows no agreement box, so it
 * records nothing rather than claim agreement to pages nobody was shown. The write is idempotent on `(userId, version)`, so a reload
 * of `/resolve` records nothing new.
 */
router.post('/resolve', requireSession, async (req, res) => {
  try {
    const userId = req.user!.id
    const email = req.user!.email

    // The signup form requires accepting the current Terms before it will
    // submit; record that consent durably at this first authenticated step.
    // No pages set means no box was shown, so there is nothing to record.
    if (asksForAgreement()) {
      await termsConsentRepo.recordConsent(userId, CURRENT_TERMS_VERSION)
    }

    // (1) Invite-wins — join the inviting org, no personal org minted.
    if (await hasPendingInvitation(email)) {
      return res.json({ action: 'invite' })
    }

    // (2)/(3) Everyone else gets their personal org + default workspace.
    const provisioned = await provisionPersonalOrg({
      userId,
      name: req.user!.name,
      email,
      headers: fromNodeHeaders(req.headers),
    })
    if (!provisioned.orgId) {
      // Personal org is soft-deleted and still within its recovery
      // window — don't mint a duplicate; offer a one-click restore.
      // Forward the soft-deleted org's id so the client can call
      // recover without a second lookup.
      return res.json({
        action: 'recover',
        orgId: provisioned.recoverableOrgId,
        recoverableUntil: provisioned.recoverableUntil,
        orgName: provisioned.recoverableOrgName,
      })
    }

    return res.json({ action: 'workspace', orgId: provisioned.orgId })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to finish signing in',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
