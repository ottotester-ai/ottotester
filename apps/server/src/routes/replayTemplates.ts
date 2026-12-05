/**
 * Replay-template CRUD route.
 *
 * Migrated from `domain/replayTemplates/` to `domain/runTemplates/`.
 * All calls go through
 * `runTemplateRepo`, which owns the unified discriminator model.
 *
 * The route and URL path (`/replay-templates`) are intentionally
 * unchanged in Slice 0 — trigger-surface changes (Slice 1) will
 * revisit the URL contract.
 */
import { Router } from 'express'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { findReferenceProblem, runSetupReferences } from '@server/application/access/workspaceReferences.js'

const router = Router({ mergeParams: true })

/**
 * @deprecated Browser + heal combination validator.
 *
 * Historically this rejected any non-Chromium browser paired with
 * `healOnFailure: true` — the healer was assumed to be Chromium-tuned.
 * That assumption turned out not to be backed by the healer's actual
 * prompts, and the verification step rejects any fix that only
 * happens to work on Chromium anyway. The gate is no longer wired
 * into the route handlers (POST/PUT used to call it; they don't
 * now), and the function itself always returns `null`. Retained as
 * an export only for any external caller still importing it. Delete
 * the function and this comment after one release with no callers.
 */
export function validateBrowserHealCombo(_body: { browser?: string; healOnFailure?: boolean }): string | null {
  return null
}

// Get replay templates for a workspace (optionally filtered by variantId)
router.get('/', async (req, res) => {
  try {
    const { variantId } = req.query
    const templates = await runTemplateRepo.listByWorkspace({
      workspaceId: String(req.workspaceId),
      kind: 'replay',
      ...(variantId ? { variantId: String(variantId) } : {}),
    })
    res.json(templates)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch replay templates' })
  }
})

// Get single replay template
router.get('/:id', async (req, res) => {
  try {
    const template = await runTemplateRepo.findOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!template || template.kind !== 'replay') {
      return res.status(404).json({ error: 'Replay template not found' })
    }
    res.json(template)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch replay template' })
  }
})

// Create replay template
router.post('/', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // A run started from this setup goes wherever its variant points, so
    // the variant, app and suite must be this workspace's.
    const problem = await findReferenceProblem(String(req.workspaceId), runSetupReferences(req.body))
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const template = await runTemplateRepo.create({
      ...req.body,
      kind: 'replay',
      workspaceId: String(req.workspaceId),
    })
    res.status(201).json(template)
  } catch (error) {
    res.status(500).json({ error: 'Failed to create replay template' })
  }
})

// Update replay template
//
// Kind verification runs BEFORE the update. The unified runtemplates
// collection shares an _id space across replay / generation / resume
// rows; without the pre-check, a caller hitting this route with a
// generation/resume id would silently mutate that row and only then
// get a 404 — a cross-kind integrity (and security) bug Copilot
// caught on the original PR.
router.put('/:id', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const existing = await runTemplateRepo.findById(String(req.params.id))
    if (
      !existing ||
      existing.kind !== 'replay' ||
      existing.workspaceId !== String(req.workspaceId)
    ) {
      return res.status(404).json({ error: 'Replay template not found' })
    }
    const problem = await findReferenceProblem(String(req.workspaceId), runSetupReferences(req.body))
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const template = await runTemplateRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
      req.body,
    )
    res.json(template)
  } catch (error) {
    res.status(500).json({ error: 'Failed to update replay template' })
  }
})

// Delete replay template
//
// Same kind-first ordering as the PUT route above — verifies the row
// is a replay template in this workspace BEFORE deleting, so a caller
// can't cross-kind delete a generation/resume row through this route.
router.delete('/:id', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    const existing = await runTemplateRepo.findById(String(req.params.id))
    if (
      !existing ||
      existing.kind !== 'replay' ||
      existing.workspaceId !== String(req.workspaceId)
    ) {
      return res.status(404).json({ error: 'Replay template not found' })
    }
    await runTemplateRepo.deleteOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete replay template' })
  }
})

export default router
