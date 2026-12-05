/**
 * GET /api/admin/model-recommendations — OttoCloud's recommended model for
 * each agent, asked when an admin presses "Show recommendations" on the
 * Assignments page. Nothing calls it on its own.
 *
 * Global admins only, like the rest of the model settings. The choice of
 * model, and who may ask, live in
 * `application/modelVerification/recommendedModels.ts`; this route only
 * reads the assigned models and returns the answer.
 *
 * Query: `?orgId=<id>` names the organization to ask for on our hosted
 * install, where each organization has its own OttoCloud account. A
 * superadmin route has no organization of its own, so the page sends the
 * one its current workspace belongs to. Ignored on any other install.
 *
 * Response: `{ kind: 'notSetUp' | 'noAccount' | 'unreachable' }`, or
 * `{ kind: 'answered', recommendations: { <agent>: { status, ... } } }`.
 * OttoCloud being down is an answer (`unreachable`), not a 500.
 */
import { Router } from 'express'
import { requireSession, requireSuperadmin } from '@server/infrastructure/auth/middleware.js'
import { assignedAgentModels, recommendedModels } from '@server/application/modelVerification/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

router.get('/', async (req, res) => {
  const orgId = typeof req.query.orgId === 'string' ? req.query.orgId : undefined
  try {
    res.json(await recommendedModels(assignedAgentModels(), orgId))
  } catch (err) {
    res.status(500).json({
      error: 'Could not work out the recommended models',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
