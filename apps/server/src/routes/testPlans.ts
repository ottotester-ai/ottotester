/**
 * /api/workspaces/:workspaceId/test-plans — read access to TestPlan documents.
 *
 * Plans are created and updated by the agent pipelines (Planner, Writer).
 * This route is read-mostly: list, get, update test cases,
 * and clear scenarios for an overwrite run.
 */
import { Router } from 'express'
import { TestPlan, TestCase } from '@server/db/models/index.js'
import { testCaseRepo, variantHasCases, stateIdInWords } from '@server/domain/testCases/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { auditedAction, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'
import { randomUUID } from 'crypto'
import { TestPlanRepository } from '@server/domain/testPlans/index.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { canRetrySignInBlock } from '@server/application/fixtures/signInPreflight.js'

const router = Router({ mergeParams: true })
const planRepo = new TestPlanRepository()

// List plans (optionally filtered by app)
router.get('/', async (req, res) => {
  try {
    const { applicationId } = req.query
    const filter: any = { workspaceId: req.workspaceId }
    // One application id, as text. Anything else, such as a repeated
    // parameter, is ignored rather than passed into the query.
    if (typeof applicationId === 'string' && applicationId) filter.applicationId = applicationId
    const plans = await TestPlan.find(filter).sort({ updatedAt: -1 })
    res.json(plans)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test plans' })
  }
})

// Get plan for a specific application + variant
router.get('/:applicationId/:variantId', async (req, res) => {
  try {
    const plan = await TestPlan.findOne({
      applicationId: req.params.applicationId,
      variantId: req.params.variantId,
      workspaceId: req.workspaceId,
    })
    if (!plan) return res.status(404).json({ error: 'Test plan not found' })
    res.json(plan)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test plan' })
  }
})

// Get test cases for a plan by (applicationId, variantId). Returns an
// empty array when the plan doesn't exist. Test cases live in the
// standalone testcases collection.
router.get('/:applicationId/:variantId/test-cases', async (req, res) => {
  try {
    const plan = await TestPlan.findOne({
      applicationId: req.params.applicationId,
      variantId: req.params.variantId,
      workspaceId: req.workspaceId,
    })
    if (!plan) return res.json([])
    const cases = await testCaseRepo.findByPlan(String(plan._id), { workspaceId: String(req.workspaceId) })
    // Attach the derived retry-eligibility flag so the UI has ONE
    // backend-owned signal for the "Try again" button and never re-derives
    // the block cause client-side. A test with a label also gets it in
    // words ("an active employee"), since only the server may split one. A
    // malformed label gets no words, and the list still loads. A test a
    // deleted prerequisite test cuts off is flagged by the chain rule, so
    // the page offers no "Run and fix" on it even under another block.
    const cutOff = await testCaseRepo.findDeletedPrerequisitesFor(String(req.params.variantId), cases.map(c => c._id), cases)
    res.json(cases.map(c => {
      const stateInWords = c.stateId ? stateIdInWords(c.stateId) : undefined
      return {
        ...c,
        canRetrySignInBlock: canRetrySignInBlock(c),
        ...(stateInWords ? { stateInWords } : {}),
        ...(cutOff.has(c._id) ? { cutOffByDeletedTest: true } : {}),
      }
    }))
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch plan test cases' })
  }
})

// Clear all test cases from a plan
router.post('/:applicationId/:variantId/clear', requireWorkspacePermission('testPlans.write'), async (req, res) => {
  try {
    const { runId } = req.body
    if (!runId) return res.status(400).json({ error: 'runId required' })
    // Confirm the plan belongs to this workspace before delegating.
    const exists = await TestPlan.exists({
      applicationId: req.params.applicationId,
      variantId: req.params.variantId,
      workspaceId: req.workspaceId,
    })
    if (!exists) return res.status(404).json({ error: 'Test plan not found' })
    await planRepo.clearTestCases(req.params.applicationId as string, req.params.variantId as string, runId)
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to clear test cases' })
  }
})

// Update a test case's editable fields (categories, priority, intent,
// role, type, dependencies)
router.patch('/:applicationId/:variantId/test-case/:testCaseId', requireWorkspacePermission('testPlans.write'), async (req, res) => {
  try {
    const { testCaseId } = req.params
    const { categories, priority, intent, role, type, dependencies } = req.body
    // The repository saves these and links an edited role to its login,
    // reading the logins of the test's own variant, found within this
    // workspace, never the variant in the address.
    const r = await testCaseRepo.applyEdit(
      testCaseId as string,
      req.workspaceId!,
      {
        ...(categories !== undefined ? { categories } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(intent !== undefined ? { intent } : {}),
        ...(role !== undefined ? { role: typeof role === 'string' ? role : null } : {}),
        ...(type === 'test' || type === 'fixture' ? { type } : {}),
        ...(Array.isArray(dependencies)
          ? { dependencies: dependencies.filter((d): d is string => typeof d === 'string' && d.length > 0) }
          : {}),
      },
      { scriptSent: false },
    )
    if (!r) return res.status(404).json({ error: 'Test case not found' })
    res.json({ success: true })
  } catch (error) {
    // A prerequisite outside the test's variant is answered as a missing
    // one, with nothing saved.
    if ((error as { name?: string })?.name === 'PrerequisiteNotFoundError') {
      return res.status(404).json({ error: (error as Error).message })
    }
    // The repository checks the values, so a bad one is the caller's to fix.
    const status = (error as { name?: string })?.name === 'ValidationError' ? 400 : 500
    res.status(status).json({ error: 'Failed to update test case' })
  }
})

// The tests that need this one to run first, directly or through another
// test and in any plan of the variant, for the delete dialog's warning
// (ADR 0041). Only a test with a Provides label is needed this way; for any
// other test the list is empty and the dialog stays as it was. The label in
// words already comes with each test in the tests list (`stateInWords`).
router.get('/:applicationId/:variantId/test-case/:testCaseId/needed-by', async (req, res) => {
  try {
    const tc = await testCaseRepo.findById(String(req.params.testCaseId))
    if (!tc || tc.workspaceId !== req.workspaceId || tc.variantId !== req.params.variantId) {
      return res.status(404).json({ error: 'Test case not found' })
    }
    // No words means no valid label, so nothing needs the test this way.
    if (!tc.stateId || !stateIdInWords(tc.stateId)) return res.json({ tests: [] })
    const needing = await testCaseRepo.findTestsNeeding(tc.variantId, [tc._id])
    res.json({ tests: needing.map(t => ({ id: t._id, name: t.name })) })
  } catch (error) {
    res.status(500).json({ error: 'Failed to check which tests need this test' })
  }
})

// Delete a single test case + its linked TestScript
router.delete('/:applicationId/:variantId/test-case/:testCaseId', requireWorkspacePermission('testPlans.write'), async (req, res) => {
  try {
    const { applicationId, variantId, testCaseId } = req.params

    // Ensure the test case belongs to this workspace before deleting.
    const exists = await TestCase.exists({ _id: testCaseId, workspaceId: req.workspaceId })
    if (!exists) return res.status(404).json({ error: 'Test case not found' })

    // The repository owns the script cascade: deleteById deletes the
    // paired TestScript, so there is no separate script-delete here (which used
    // to run AFTER the case delete and orphaned the script if it failed).
    await testCaseRepo.deleteById(testCaseId as string)

    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete test case' })
  }
})

// Delete the entire plan for an app + variant
router.delete('/:applicationId/:variantId', requireWorkspacePermission('testPlans.write'), async (req, res) => {
  try {
    const exists = await TestPlan.exists({
      applicationId: req.params.applicationId,
      variantId: req.params.variantId,
      workspaceId: req.workspaceId,
    })
    if (!exists) return res.status(404).json({ error: 'Test plan not found' })
    await planRepo.delete(req.params.applicationId as string, req.params.variantId as string)
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete plan' })
  }
})

/**
 * Copy a reviewed plan from another variant into this one.
 *
 * The planner is not deterministic, so re-planning to get a second copy of
 * a plan gives you a different plan. Copying is how a plan is held steady
 * while something else changes.
 *
 * **Both ends are checked against the caller's workspace.**
 * `requireWorkspacePermission` resolves ONE workspace from the route, and
 * the source variant is a separate path value — so without the second
 * lookup a caller could copy a plan out of a workspace they cannot read.
 * The target variant is checked against the application it is named with
 * too: a `TestCase` row denormalizes both ids, so a variant that is in the
 * workspace but under another app would land rows whose ids disagree.
 *
 * **Validation sits outside `auditedAction` on purpose.** That wrapper
 * records a failure row when its action throws, which is right for a copy
 * that was attempted and failed and wrong for one that was refused. A
 * caller without permission, or reaching for another workspace, leaves no
 * audit row at all.
 */
router.post(
  '/:applicationId/:variantId/copy-from/:sourceVariantId',
  requireWorkspacePermission('testPlans.write'),
  async (req, res) => {
    try {
      const applicationId = req.params.applicationId as string
      const variantId = req.params.variantId as string
      const sourceVariantId = req.params.sourceVariantId as string
      const workspaceId = req.workspaceId as string

      if (sourceVariantId === variantId) {
        return res.status(400).json({ error: 'Pick a different variant to copy from — that is the one you are copying into.' })
      }

      // Rows the caller expects: the tests plus the sign-in helper that
      // travels with them. Required rather than defaulted, because a copy
      // that silently lands fewer rows than the caller believed is the
      // failure this count exists to catch.
      const expected = Number((req.body as { expectedRows?: unknown } | undefined)?.expectedRows)
      if (!Number.isInteger(expected) || expected < 1) {
        return res.status(400).json({ error: 'Tell us how many rows to expect, as a whole number of 1 or more.' })
      }

      const [target, source] = await Promise.all([
        variantRepo.findOneByIdInWorkspace(variantId, workspaceId),
        variantRepo.findOneByIdInWorkspace(sourceVariantId, workspaceId),
      ])
      // One message for every not-found case. Telling a caller which of the
      // two exists would confirm the presence of something in a workspace
      // they cannot read.
      if (!target || !source) return res.status(404).json({ error: 'Test plan not found' })
      if (target.applicationId !== applicationId) {
        return res.status(404).json({ error: 'Test plan not found' })
      }

      const sourcePlan = await planRepo.findDefaultByVariant(sourceVariantId)
      if (!sourcePlan) return res.status(404).json({ error: 'Test plan not found' })

      // Refuse up front rather than let the copy's read-back catch it. The
      // read-back runs AFTER the insert, so discovering the clash there
      // would leave the extra rows behind.
      if (await variantHasCases(variantId, workspaceId)) {
        return res.status(409).json({ error: 'That variant already has a plan. Clear it before copying one in.' })
      }

      const planId = randomUUID()
      const copiedRows = await auditedAction(
        {
          action: AUDIT_ACTIONS.testPlan.copied,
          actorUserId: req.user!.id,
          targetType: AUDIT_TARGET_TYPES.test_plan,
          targetId: planId,
          meta: { sourceVariantId, targetVariantId: variantId, expected },
        },
        () =>
          planRepo.copyFrom(
            sourcePlan,
            { planId, workspaceId, applicationId, variantId },
            expected,
          ),
        copied => ({ copiedRows: copied }),
      )

      res.json({ planId, copiedRows })
    } catch (error) {
      // A copy that got as far as the action and failed its own checks is
      // the caller's input being wrong, not the server breaking.
      res.status(422).json({
        error: 'Could not copy that plan',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  },
)

export default router
