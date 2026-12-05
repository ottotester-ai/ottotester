/**
 * Unified RunTemplate CRUD route — all three kinds (replay, generation,
 * resume) via a single `/run-templates` endpoint.
 *
 * Added to give the frontend a single
 * unified read endpoint that returns all three kinds for a variant.
 * The existing `/replay-templates` route still handles replay-specific
 * CRUD for backwards compatibility (the dialog wiring hasn't changed);
 * this route is the new unified read + generation/resume CRUD surface.
 *
 * URL: `/api/workspaces/:workspaceId/run-templates`
 *
 * GET ?variantId=<id>   — list all RunTemplates for a variant (all kinds)
 *     &pool=<pool>      — narrow to one way of starting a run
 * GET /:id              — fetch a single RunTemplate (any kind)
 * POST /                — create a RunTemplate (kind in body)
 * PUT /:id              — update a RunTemplate
 * DELETE /:id           — delete a RunTemplate
 */
import { Router } from 'express'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'
import { resolveMaxTestCasesHardCap } from '@server/application/budgets/resolver.js'
import { findReferenceProblem, runSetupReferences } from '@server/application/access/workspaceReferences.js'

const router = Router({ mergeParams: true })

/** The plain reason when a save is refused for its time limits
 * (`RunTemplateTimeLimitError`) or for a setting sent in the wrong form
 * (`RunTemplateSettingFormError`), else null. Matched by name rather than
 * `instanceof`, so a test that replaces the repository module keeps
 * every other error on its 500. */
function timeLimitRefusal(error: unknown): string | null {
  return error instanceof Error && (error.name === 'RunTemplateTimeLimitError' || error.name === 'RunTemplateSettingFormError') ? error.message : null
}

// GET /run-templates?variantId=<id>[&kind=<kind>]
// Primary use: the Start (TestRunner) page fetches all templates for
// the selected variant, rendering generation / resume / replay rows
// from a single request.
router.get('/', async (req, res) => {
  try {
    const { variantId, kind, pool } = req.query
    const templates = await runTemplateRepo.listByWorkspace({
      workspaceId: String(req.workspaceId),
      ...(variantId ? { variantId: String(variantId) } : {}),
      ...(kind ? { kind: String(kind) as Parameters<typeof runTemplateRepo.listByWorkspace>[0]['kind'] } : {}),
      ...(pool ? { pool: String(pool) as Parameters<typeof runTemplateRepo.listByWorkspace>[0]['pool'] } : {}),
    })
    res.json(templates)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch run templates' })
  }
})

// GET /run-templates/:id — single template fetch (any kind)
router.get('/:id', async (req, res) => {
  try {
    const template = await runTemplateRepo.findOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!template) {
      return res.status(404).json({ error: 'Run template not found' })
    }
    res.json(template)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch run template' })
  }
})

// POST /run-templates — create a RunTemplate (kind must be in body)
router.post('/', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // A run started from this setup goes wherever its variant points, so
    // the variant, app and suite must be this workspace's.
    const problem = await findReferenceProblem(String(req.workspaceId), runSetupReferences(req.body))
    if (problem) return res.status(problem.status).json({ error: problem.error })
    // A new Resume template sent without a test count stores the per-run
    // ceiling. The Resume dialog leaves the number out when the ceiling had
    // not reached the page yet, and a missing number would otherwise read
    // as 1 for good. Only on create: an existing template keeps what it has.
    const resumeDefaults = req.body?.kind === 'resume' && req.body.maxTestCases === undefined
      ? { maxTestCases: resolveMaxTestCasesHardCap() }
      : {}
    const template = await runTemplateRepo.create({
      ...req.body,
      ...resumeDefaults,
      workspaceId: String(req.workspaceId),
    })
    res.status(201).json(template)
  } catch (error) {
    const refusal = timeLimitRefusal(error)
    if (refusal) return res.status(400).json({ error: refusal })
    res.status(500).json({ error: 'Failed to create run template' })
  }
})

// PUT /run-templates/:id — update a RunTemplate
// Kind is immutable — the repo strips any `kind` field from the patch.
router.put('/:id', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    // Field names only: an operator ($set) or a dotted path would write
    // past every check below. The repository refuses them too.
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    // Picked Test Data Sets are checked against the template's variant,
    // which an edit body never carries: read it from the saved template.
    const saved = req.body?.testDataSetIds !== undefined
      ? await runTemplateRepo.findOneByIdInWorkspace(String(req.params.id), String(req.workspaceId))
      : null
    const savedSetIds = saved && 'testDataSetIds' in saved ? (saved.testDataSetIds ?? []) : []
    const problem = await findReferenceProblem(
      String(req.workspaceId),
      runSetupReferences(req.body, saved?.variantId ?? undefined, savedSetIds),
    )
    if (problem) return res.status(problem.status).json({ error: problem.error })
    const template = await runTemplateRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
      req.body,
    )
    if (!template) {
      return res.status(404).json({ error: 'Run template not found' })
    }
    res.json(template)
  } catch (error) {
    const refusal = timeLimitRefusal(error)
    if (refusal) return res.status(400).json({ error: refusal })
    res.status(500).json({ error: 'Failed to update run template' })
  }
})

// DELETE /run-templates/:id — delete a RunTemplate
router.delete('/:id', requireWorkspacePermission('replayTemplates.write'), async (req, res) => {
  try {
    const deleted = await runTemplateRepo.deleteOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!deleted) {
      return res.status(404).json({ error: 'Run template not found' })
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete run template' })
  }
})

export default router
