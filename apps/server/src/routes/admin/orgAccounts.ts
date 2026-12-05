/**
 * Point an organization at an OttoCloud account, or unpoint it.
 *
 * **Why this exists at all.** `ACCOUNT_SCOPE=organization` reads the key
 * from each organization's own settings, and until signup writes it there
 * is nothing that can put one there. Without this route the multi-tenant
 * setup has storage nothing can fill and is untestable. Interim by
 * intent: when OttoCloud's signup lands, that becomes the thing that
 * populates a key, and this stays as the support and repair path.
 *
 * **Why `routes/admin/`.** That directory groups by trust boundary rather
 * than by feature, and every file in it mounts `requireSession` then a
 * superadmin gate. Pointing an organization at a billing identity is not a
 * workspace-scoped operation and must not be reachable by a workspace
 * member, so it belongs behind that gate and nowhere else.
 *
 * **What the audit row carries, and what it must never carry.** Whether a
 * credential was set or cleared. Not the credential, and not the
 * encrypted envelope either, because an envelope is the same bearer secret
 * in a different coat and an audit row is a durable, widely-read place.
 * `auditedAction` takes a caller-derived snapshot precisely so a caller can
 * make this choice rather than serializing whatever the write returned.
 */
import { Router } from 'express'
import { requireSession, requireSuperadmin } from '@server/infrastructure/auth/middleware.js'
import { auditedAction } from '@server/infrastructure/audit/auditedAction.js'
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/actions.js'
import * as orgSettingsRepo from '@server/domain/orgs/settings/orgSettingsRepository.js'

const router = Router()

// Mounted inside the router rather than at the mount point, matching every
// other file under `routes/admin/`: the trust boundary is stated in the file
// that defines the routes, so it cannot be lost by a change to how the
// router is mounted.
router.use(requireSession, requireSuperadmin)

/**
 * `PUT /api/admin/orgs/:orgId/account`
 *
 * Body `{ credential }` to point it, or `{}` to clear it. The account
 * service works out the account from the credential. An `accountId` sent by
 * an older caller is ignored.
 */
router.put('/:orgId/account', async (req, res) => {
  try {
    const { orgId } = req.params
    const credential = typeof req.body?.credential === 'string' ? req.body.credential.trim() : ''
    const key = credential ? { credential } : null

    await auditedAction(
      {
        action: AUDIT_ACTIONS.org.account_set,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.org,
        targetId: orgId,
        // `credentialSet` rather than `credentialChanged`, which is what an
        // earlier version called it and could not honestly report: derived
        // from whether a key was sent, it said false when clearing (which
        // does change the credential) and true when re-sending an identical
        // one (which does not). Answering it properly would mean decrypting
        // the stored secret to compare, which is more handling of it for a
        // boolean nobody needs. This says what the action did, which is the
        // part an audit row is actually for.
        meta: { credentialSet: key !== null },
      },
      () => orgSettingsRepo.upsertAccountKeyByOrgId(orgId, key),
      () => ({ credentialSet: key !== null }),
    )

    // The response mirrors the audit row for the same reason: never the
    // credential, not even the one that was just sent in.
    return res.json({ credentialSet: key !== null })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return res.status(500).json({ error: message })
  }
})

export default router
