/**
 * Print-snapshot retrieval.
 *
 * The single endpoint the print route fetches from. **Public** —
 * authorization is the opaque snapshot id itself (UUID v4, 60s TTL
 * in v1; future audit-evidence use cases extend or remove the TTL
 * via the snapshot record's `expiresAt` field).
 *
 * No session, no workspace membership, no permission gate. The id is
 * not enumerable, the TTL is short, and the read is idempotent — that's
 * the contract. If a leaked id concern ever escalates we can rotate
 * the TTL down or sign the id, but for v1 the cap is the id itself.
 *
 * Mounted at `/api/print` by `index.ts`.
 */
import { Router } from 'express'
import { getSnapshot } from '@server/infrastructure/pdf/printSnapshots.js'

const router = Router()

/** UUID v4 (the shape `createSnapshot` always generates). Tightening
 * to this here means any other `:id` shape is rejected before hitting
 * Mongo — reduces probing surface and makes the contract explicit. */
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// GET /api/print/snapshot/:id — returns the view model for the print
// route to render, or 404 when missing/expired.
router.get('/snapshot/:id', async (req, res) => {
  try {
    const id = req.params.id as string
    if (!UUID_V4_RE.test(id)) {
      res.status(400).json({ error: 'Invalid snapshot id' })
      return
    }
    const snapshot = await getSnapshot(id)
    if (!snapshot) {
      res.status(404).json({ error: 'Snapshot not found or expired' })
      return
    }
    // The view model is the print route's only payload.
    res.json({
      definitionId: snapshot.definitionId,
      definitionVersion: snapshot.definitionVersion,
      viewModel: snapshot.viewModel,
      generatedAt: snapshot.createdAt.toISOString(),
    })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to load snapshot',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
