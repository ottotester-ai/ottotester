/**
 * OttoTester's reviews of the workspace's tests, for the Tests page: each
 * test's Plan and Script badge, and the review behind one.
 *
 * Its own router, mounted beside `test-scripts` with the same gate
 * (workspace members, every read scoped to the workspace), because a
 * test's plan review exists before it has a script, so neither the
 * test-case router nor the script router owns both. The reading and the
 * words are `application/testReporting/testReviews.ts`'s.
 */
import { Router } from 'express'
import { reviewBadgesFor, reviewOf } from '@server/application/testReporting/testReviews.js'

const router = Router({ mergeParams: true })

// Every test's two badges for one variant.
router.get('/', async (req, res) => {
  const { variantId } = req.query
  if (typeof variantId !== 'string' || !variantId) return res.status(400).json({ error: 'variantId is required' })
  try {
    res.json(await reviewBadgesFor(req.workspaceId!, variantId))
  } catch {
    res.status(500).json({ error: 'Failed to load the reviews' })
  }
})

// The review behind one badge: `plan`, or `script` for its newest review.
router.get('/:testCaseId/:which', async (req, res) => {
  const which = req.params.which
  if (which !== 'plan' && which !== 'script') return res.status(404).json({ error: 'No such review' })
  try {
    const detail = await reviewOf(req.workspaceId!, String(req.params.testCaseId), which)
    if (!detail) return res.status(404).json({ error: 'No such review' })
    res.json(detail)
  } catch {
    res.status(500).json({ error: 'Failed to load the review' })
  }
})

export default router
