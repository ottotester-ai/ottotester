import { Router } from 'express'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { assertCanDeleteCiProtected } from '@server/routes/ciProtectedGuard.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { findReferenceProblem } from '@server/application/access/workspaceReferences.js'

const router = Router({ mergeParams: true })

/** The ids a suite write names that must be in this workspace: its app,
 * its variant and its tests. A run takes a suite's test list as it is, so
 * the list is checked here as well as kept to the run's app when it runs.
 * Fields the body leaves out are not checked. */
function suiteReferences(body: Record<string, unknown> | undefined) {
  return {
    applicationId: body?.applicationId,
    variantId: body?.variantId,
    testCaseIds: body?.testCaseIds,
  }
}

// Get test suites, filtered by app and (when supplied) variant. Callers
// that want a variant-scoped view must pass variantId — otherwise the
// response bleeds across variants of the same app.
//
// Archive filter (referential integrity):
//   default            → active only
//   ?archived=true     → archived only (Archived tab)
//   ?archived=all      → active + archived (admin tooling)
router.get('/', async (req, res) => {
  try {
    const { applicationId, variantId, archived } = req.query
    const archivedParam = typeof archived === 'string' ? archived : undefined
    const common = {
      workspaceId: req.workspaceId!,
      applicationId: typeof applicationId === 'string' ? applicationId : undefined,
      variantId: typeof variantId === 'string' ? variantId : undefined,
    }
    const suites = archivedParam === 'true'
      ? await suiteRepo.listArchivedByWorkspace(common)
      : await suiteRepo.listByWorkspace({ ...common, includeArchived: archivedParam === 'all' })
    res.json(suites)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test suites' })
  }
})

// Get single test suite
router.get('/:id', async (req, res) => {
  try {
    const suite = await suiteRepo.findOneByIdInWorkspace(req.params.id, req.workspaceId!)
    if (!suite) {
      return res.status(404).json({ error: 'Test suite not found' })
    }
    res.json(suite)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test suite' })
  }
})

// Create test suite
router.post('/', requireWorkspacePermission('testSuites.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const problem = await findReferenceProblem(req.workspaceId!, suiteReferences(req.body))
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const suite = await suiteRepo.create({ ...req.body, workspaceId: req.workspaceId! })
    res.status(201).json(suite)
  } catch (error) {
    res.status(500).json({ error: 'Failed to create test suite' })
  }
})

// Update test suite. Accepts ciProtected via the generic patch shape —
// flipping the CI-protection marker is just a PUT field, no separate endpoint.
router.put('/:id', requireWorkspacePermission('testSuites.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const problem = await findReferenceProblem(req.workspaceId!, suiteReferences(req.body))
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const suite = await suiteRepo.updateOneByIdInWorkspace(String(req.params.id), req.workspaceId!, req.body)
    if (!suite) {
      return res.status(404).json({ error: 'Test suite not found' })
    }
    res.json(suite)
  } catch (error) {
    res.status(500).json({ error: 'Failed to update test suite' })
  }
})

// Archive (soft-delete) a test suite. Hard-delete happens via the sweep
// job after the recovery window. ciProtected entities require the
// loud-acknowledgment guard (?force=true + X-OttoTester-Confirm-Delete
// header) — see routes/ciProtectedGuard.ts and ADR 0015 § integrity.
router.delete('/:id', requireWorkspacePermission('testSuites.write'), async (req, res) => {
  try {
    const existing = await suiteRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!existing) {
      return res.status(404).json({ error: 'Test suite not found' })
    }
    if (!assertCanDeleteCiProtected(req, res, existing)) return
    const archived = await suiteRepo.archiveOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    // Null return = race (another caller archived between our load and
    // ours) OR the suite was already archived. The post-condition is
    // the same either way — archived. Re-fetch to read the persisted
    // archive timestamp rather than fabricating a `new Date()` that
    // wouldn't match what's actually in the database.
    const finalArchivedAt = archived?.archivedAt
      ?? (await suiteRepo.findOneByIdInWorkspace(String(req.params.id), req.workspaceId!))?.archivedAt
    res.json({
      success: true,
      archived: true,
      ...(finalArchivedAt ? { archivedAt: finalArchivedAt } : {}),
    })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete test suite' })
  }
})

// Restore an archived test suite. Idempotent — restoring an already-active
// suite is a no-op and returns the live doc.
router.post('/:id/restore', requireWorkspacePermission('testSuites.write'), async (req, res) => {
  try {
    const restored = await suiteRepo.restoreOneByIdInWorkspace(String(req.params.id), req.workspaceId!)
    if (!restored) {
      return res.status(404).json({ error: 'Test suite not found' })
    }
    res.json(restored)
  } catch (error) {
    res.status(500).json({ error: 'Failed to restore test suite' })
  }
})

export default router
