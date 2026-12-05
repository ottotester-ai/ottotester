/**
 * TestPlanRepository — persistence for TestPlan metadata (overview, pages,
 * workflows, fingerprint). Test case specs live in the `testcases`
 * collection managed by `TestCaseRepository`.
 *
 * Plans are keyed by a UUID `_id`. Common
 * lookups go through `find(applicationId, variantId, name = 'Default')`
 * which hits the (applicationId, variantId, name) unique compound index.
 * Callers that already have a plan id use `findById(id)`.
 */
import {
  TestPlan,
  type ITestPlan,
  type IPlanInputRow,
  type IPlanExpectedValuesSet,
  type IPlanInputsSet,
} from '@server/db/models/TestPlan.js'
import { testCaseRepo } from '@server/domain/testCases/caseRepository.js'
import { copyPlanCases, readPlanCases, assertCopyable, variantHasCases } from '@server/domain/testCases/planCopy.js'

export const DEFAULT_PLAN_NAME = 'Default'

export class TestPlanRepository {
  /** Find the plan for an application + variant + name (default 'Default'). */
  async find(
    applicationId: string,
    variantId: string,
    name: string = DEFAULT_PLAN_NAME
  ): Promise<ITestPlan | null> {
    return TestPlan.findOne({ applicationId, variantId, name })
  }

  /** Find a plan directly by its UUID id. */
  /** The default plan for a variant, without needing its application id.
   *
   * A variant belongs to exactly one application, so (variantId, name)
   * already identifies a plan uniquely even though the stored index also
   * carries applicationId. Lets a caller holding only a variant id reach
   * its plan without the imprecise `findOne({ variantId })` the old copy
   * script used, which picked an arbitrary plan when a variant had more
   * than one. */
  async findDefaultByVariant(variantId: string): Promise<ITestPlan | null> {
    return TestPlan.findOne({ variantId, name: DEFAULT_PLAN_NAME })
  }

  async findById(planId: string): Promise<ITestPlan | null> {
    return TestPlan.findById(planId)
  }

  /**
   * Ensure a plan exists for the given app + variant + name. Creates an
   * empty one if needed.
   */
  async ensure(
    workspaceId: string,
    applicationId: string,
    variantId: string,
    runId: string,
    name: string = DEFAULT_PLAN_NAME
  ): Promise<ITestPlan> {
    let plan = await TestPlan.findOne({ applicationId, variantId, name })
    if (!plan) {
      plan = await TestPlan.create({
        workspaceId,
        applicationId,
        variantId,
        name,
        pages: [],
        visitQueue: [],
        workflows: [],
        fingerprint: '',
        createdByRunId: runId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    }
    return plan
  }

  /**
   * Copy a plan and its cases into another variant. Returns how
   * many rows landed.
   *
   * `ensure` deliberately creates an EMPTY plan, which is right for a run
   * about to populate one. A copy needs the opposite: the source's
   * overview, pages, workflows and fingerprint are generator context, so a
   * copy that dropped them would hand the generator less than the original
   * had, and the comparison it exists to enable would not be one.
   *
   * Plan creation and case copying live together here because they are one
   * operation with two callers — the route and the by-hand script — and two
   * implementations of it are what this avoids. This module
   * already reaches into `domain/testCases/` for `testCaseRepo`, so the
   * direction is established rather than new.
   */
  async copyFrom(
    source: ITestPlan,
    target: { planId: string; workspaceId: string; applicationId: string; variantId: string },
    expected: number,
  ): Promise<number> {
    // `toObject` when handed a hydrated document, spread when handed a lean
    // one. Either way what follows overwrites every identifying field.
    const content = typeof (source as { toObject?: unknown }).toObject === 'function'
      ? (source as unknown as { toObject: () => Record<string, unknown> }).toObject()
      : ({ ...(source as unknown as Record<string, unknown>) })
    for (const f of ['_id', '__v', 'createdAt', 'updatedAt']) delete content[f]

    // Read and validate the SOURCE before creating anything. A validation
    // that ran after this create would leave an empty plan behind when it
    // failed, and the unique (applicationId, variantId, name) index makes
    // the corrected retry fail on that leftover.
    if (source.variantId === target.variantId) {
      throw new Error('a plan cannot be copied onto the variant it already belongs to')
    }
    // Guarded here as well as in the route, because the by-hand script calls
    // this directly and would otherwise reach neither check.
    if (await variantHasCases(target.variantId, target.workspaceId)) {
      throw new Error(`variant ${target.variantId} already has plan rows — clear them before copying`)
    }

    const sourceCases = await readPlanCases(source._id as string, target.workspaceId)
    assertCopyable(sourceCases, expected)

    await TestPlan.create({
      ...content,
      // The caller supplies the id so it can name the new plan as the target
      // of an audit row written around this call.
      _id: target.planId,
      workspaceId: target.workspaceId,
      applicationId: target.applicationId,
      variantId: target.variantId,
      name: (source as unknown as { name?: string }).name ?? DEFAULT_PLAN_NAME,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    return copyPlanCases({
      source: sourceCases,
      targetPlanId: target.planId,
      targetVariantId: target.variantId,
      targetApplicationId: target.applicationId,
      workspaceId: target.workspaceId,
      expected,
    })
  }

  /**
   * Clear all TestCase rows for this plan AND delete the associated
   * TestScripts. Used by the 'overwrite' run mode.
   */
  async clearTestCases(applicationId: string, variantId: string, runId: string): Promise<void> {
    // deleteByPlan cascades the scripts (the case repository owns the
    // cascade); no separate script-delete here.
    const plan = await this.find(applicationId, variantId)
    if (plan) {
      await testCaseRepo.deleteByPlan(plan._id)
      await TestPlan.updateOne(
        { _id: plan._id },
        { $set: { updatedByRunId: runId, updatedAt: new Date() } }
      )
    }
  }

  /**
   * Delete the entire plan for an app + variant + name. Cascades both test
   * cases AND test scripts — the UI treats a test case and its script as one
   * unit, so delete semantics must match. Skipping the script cascade left
   * orphan scripts with `lastPassedAt` set that then bled into the generator's
   * verified-reference injection on the next run.
   */
  async delete(applicationId: string, variantId: string, name: string = DEFAULT_PLAN_NAME): Promise<void> {
    const plan = await TestPlan.findOne({ applicationId, variantId, name })
    if (!plan) return
    // deleteByPlan cascades the scripts (the case repository owns it).
    await testCaseRepo.deleteByPlan(plan._id)
    await TestPlan.deleteOne({ _id: plan._id })
  }

  /** Update the overview field for a plan. */
  async updateOverview(
    applicationId: string,
    variantId: string,
    overview: string
  ): Promise<void> {
    await TestPlan.updateOne(
      { applicationId, variantId, name: DEFAULT_PLAN_NAME },
      {
        $set: {
          overview,
          updatedAt: new Date(),
        },
      }
    )
  }

  /**
   * Append input-row snapshots to a plan's `generationContext.inputRows`.
   * Idempotent on `(setId, rowId)` — the same row
   * captured by two successive generations of two different test cases
   * is recorded only once. Empty arrays are a no-op.
   *
   * Initializes `generationContext` to an empty pair-of-arrays shape
   * the first time it's called for a plan. The expected-values capture
   * shares this field — when it populates `expectedValuesSets`, the
   * existing structure is preserved. We use `$addToSet` rather than
   * `$push` so concurrent generators for sibling test cases can't insert the
   * same row twice.
   *
   * Note: `$addToSet` compares full subdocuments; the timestamp on
   * `claimedAt` means a true second capture (different time) would
   * land as a distinct entry. That is acceptable — the use case is
   * "first generator to capture wins"; if a re-generation captures the
   * same row again, both snapshots are valid evidence of what the
   * generator saw. For storage hygiene we filter to a unique
   * `(setId, rowId)` set in the caller before persisting.
   */
  async appendGenerationContextInputRows(
    planId: string,
    rows: IPlanInputRow[],
  ): Promise<void> {
    if (rows.length === 0) return
    await TestPlan.updateOne(
      { _id: planId },
      {
        // Ensure the generationContext shape exists. setOnInsert won't
        // fire on updateOne against an existing doc, so we set on
        // every call; Mongoose treats setting an already-present
        // subdoc as a no-op when the value is structurally equal.
        // The two-step pattern is required because we cannot use
        // both `$set: { 'a.b': X }` and `$push: { 'a.b': Y }` on
        // overlapping paths in one update.
        $set: { updatedAt: new Date() },
        $push: {
          'generationContext.inputRows': { $each: rows },
        },
      },
      { upsert: false },
    )
    // Defense-in-depth: if the plan had no generationContext at all
    // before this call, the $push above will have created the array
    // implicitly under generationContext.inputRows but the sibling
    // arrays will be missing. Ensure all sibling arrays are present
    // so consumers see a stable shape, inputSets included.
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.expectedValuesSets': { $exists: false } },
      { $set: { 'generationContext.expectedValuesSets': [] as IPlanExpectedValuesSet[] } },
    )
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.inputSets': { $exists: false } },
      { $set: { 'generationContext.inputSets': [] as IPlanInputsSet[] } },
    )
  }

  /**
   * Append expected-values-set snapshots to a plan's
   * `generationContext.expectedValuesSets`. Idempotent
   * on `setId` at the caller layer — the generator runtime always
   * passes a fresh capture per (setId, generation); a re-emission of
   * the same testCase yields the same setId and re-pushes one
   * snapshot with a fresh `capturedAt`. We use `$push` (not
   * `$addToSet`) because the snapshot subdocs include the timestamp,
   * so two captures of the same set are structurally distinct and
   * `$addToSet` would persist both anyway — `$push` is the simpler
   * primitive for the same behavior.
   *
   * Mirrors `appendGenerationContextInputRows` — the two
   * arrays are siblings under `generationContext` and the same
   * defense-in-depth shape-init applies in reverse (inputRows array
   * is ensured present when this call is the first to seed
   * `generationContext`).
   *
   * Empty arrays are a no-op.
   */
  async appendGenerationContextExpectedValuesSets(
    planId: string,
    sets: IPlanExpectedValuesSet[],
  ): Promise<void> {
    if (sets.length === 0) return
    await TestPlan.updateOne(
      { _id: planId },
      {
        $set: { updatedAt: new Date() },
        $push: {
          'generationContext.expectedValuesSets': { $each: sets },
        },
      },
      { upsert: false },
    )
    // Mirror-image defense-in-depth: ensure sibling arrays are
    // present so consumers see the stable shape even when this call wrote
    // first (a generation that produced UI-string parameterization
    // but no input data). inputSets is ensured present too.
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.inputRows': { $exists: false } },
      { $set: { 'generationContext.inputRows': [] as IPlanInputRow[] } },
    )
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.inputSets': { $exists: false } },
      { $set: { 'generationContext.inputSets': [] as IPlanInputsSet[] } },
    )
  }

  /**
   * Append inputs-set snapshots to a plan's
   * `generationContext.inputSets`. Sibling to
   * `appendGenerationContextExpectedValuesSets` — same `$push`
   * pattern, same mirror-image shape-init defense for the
   * cross-array consumer view.
   *
   * Idempotent on `setId` at the caller layer — the generator runtime
   * always passes a fresh capture per (setId, generation); a
   * re-emission of the same testCase yields the same setId and
   * re-pushes one snapshot with a fresh `capturedAt`.
   *
   * Empty arrays are a no-op.
   */
  async appendGenerationContextInputsSets(
    planId: string,
    sets: IPlanInputsSet[],
  ): Promise<void> {
    if (sets.length === 0) return
    await TestPlan.updateOne(
      { _id: planId },
      {
        $set: { updatedAt: new Date() },
        $push: {
          'generationContext.inputSets': { $each: sets },
        },
      },
      { upsert: false },
    )
    // Mirror-image defense-in-depth: ensure `inputRows` AND
    // `expectedValuesSets` are present so consumers see the stable
    // shape even when this call wrote first (a generation that produced
    // input parameterization but no input rows / expected-values).
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.inputRows': { $exists: false } },
      { $set: { 'generationContext.inputRows': [] as IPlanInputRow[] } },
    )
    await TestPlan.updateOne(
      { _id: planId, 'generationContext.expectedValuesSets': { $exists: false } },
      { $set: { 'generationContext.expectedValuesSets': [] as IPlanExpectedValuesSet[] } },
    )
  }

  /** Mark a plan as generated by MCP workflow. */
  async markGeneratedByMcp(
    applicationId: string,
    variantId: string
  ): Promise<void> {
    await TestPlan.updateOne(
      { applicationId, variantId, name: DEFAULT_PLAN_NAME },
      {
        $set: {
          generatedBy: 'playwright-mcp',
          updatedAt: new Date(),
        },
      }
    )
  }
}
