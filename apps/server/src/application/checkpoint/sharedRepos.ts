/**
 * SharedRepos — shared repository access for checkpoint handlers.
 *
 * Provides a single instance of all repositories needed by handlers.
 * Handlers receive this in their constructor, keeping DB access encapsulated.
 */

import { testCaseRepo } from '@server/domain/testCases/index.js'
import { TestPlanRepository } from '@server/domain/testPlans/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import type { RunPhase } from '@server/domain/testRuns/runRepository.js'
import type { Phase } from './types.js'
import type { TestCaseStatus } from '@server/db/models/TestPlan.js'
import type { TestCaseRow, BlockedKind } from '@server/db/models/TestCase.js'

// Workflow statuses that can be set via updateTestCaseStatus
// Note: 'blocked' has a dedicated method (markBlocked)
type SettableStatus = 'planned' | 'scripted'

/**
 * SharedRepos provides encapsulated access to all repositories.
 * Handlers call methods here instead of importing models directly.
 */
export class SharedRepos {
  readonly plan: PlanRepoWrapper
  readonly script: ScriptRepoWrapper
  readonly run: RunRepoWrapper

  constructor() {
    const planRepo = new TestPlanRepository()
    this.plan = new PlanRepoWrapper(planRepo)
    this.script = new ScriptRepoWrapper()
    this.run = new RunRepoWrapper()
  }
}

/**
 * Wrapper for TestPlan + TestCase operations needed by handlers.
 *
 * Handlers call this with (applicationId, variantId, testCaseId) tuples
 * because that's the natural context they have. TestCase operations all
 * work off a unique testCaseId and don't actually need the app/variant
 * scoping, so those methods just pass the id through to testCaseRepo.
 * The app/variant args stay in the signatures for now (cross-cutting
 * concern: eventually handlers could just pass testCaseId).
 */
class PlanRepoWrapper {
  constructor(private repo: TestPlanRepository) {}

  async find(applicationId: string, variantId: string) {
    return this.repo.find(applicationId, variantId)
  }

  async updateTestCaseStatus(
    _applicationId: string,
    _variantId: string,
    testCaseId: string,
    status: SettableStatus
  ) {
    return testCaseRepo.updateStatus(testCaseId, status)
  }

  async incrementGenerationAttempt(
    _applicationId: string,
    _variantId: string,
    testCaseId: string,
    runId: string
  ) {
    return testCaseRepo.incrementGenerationAttempt(testCaseId, runId)
  }

  async markBlocked(
    _applicationId: string,
    _variantId: string,
    testCaseId: string,
    reason: string,
    kind: Exclude<BlockedKind, 'prerequisite'>
  ) {
    return testCaseRepo.markBlocked(testCaseId, reason, kind)
  }

  async markWritten(
    _applicationId: string,
    _variantId: string,
    testCaseId: string,
    testScriptId: string
  ) {
    return testCaseRepo.markWritten(testCaseId, testScriptId)
  }

  /**
   * Clear a block on a test that has just been observed passing. No-op on
   * a test that is not blocked.
   *
   * Why this exists: nothing else moved a case out of `blocked`. Only the
   * generating handler returned one to `scripted`, and Run and fix runs
   * `['execute', 'heal']` — so a test whose write was blocked, then fixed
   * by hand, then run green, stayed marked blocked while its script
   * health said healthy. The way out was a regenerate, which discards the
   * hand-written script.
   *
   * **Any kind, including sign-in.** An earlier version exempted sign-in
   * blocks on the grounds that passing once says nothing about whether
   * the credentials are still wrong. That assumed a block must be
   * defended until proven fixed, and it does not work that way: the
   * sign-in preflight re-raises these, twice per run — once before
   * generating, once before executing.
   * A block records the last check, not a durable verdict, so clearing
   * one optimistically costs nothing. A real problem comes straight back,
   * named by the same code that named it first.
   *
   * The exemption also had a cost. A test whose credentials were fixed,
   * and which already had a script, never regenerated and so never
   * cleared — it ran, passed, and kept its blocked badge, with the button
   * as the only way out.
   *
   * Either the sign-in worked or the test never needed it. A helper can
   * snapshot a signed-out session, but then the test fails, and a
   * failure clears nothing.
   *
   * Why here and not in the repository: this is a rule about what a run
   * observed, not about the entity. It also used to need
   * `canRetrySignInBlock` from `application/fixtures/`, which `domain/`
   * cannot import; that dependency is gone with the exemption, but the
   * placement still holds — both handlers call one implementation.
   */
  async clearBlockAfterPass(testCaseId: string) {
    // Projected read: this runs for every test a run observes passing, and
    // the full row carries `snapshots` and the embedding `vector`.
    const row = await testCaseRepo.findBlockFieldsById(testCaseId)
    if (!row || row.status !== 'blocked') return
    return testCaseRepo.clearBlock(testCaseId)
  }

  /**
   * Mark a role's recorded sign-in path stale, but only the exact recording
   * that a run replayed and found wrong. Compare-and-set on
   * `recordingId`, so a late report about an already-replaced recording is a
   * harmless no-op. Wraps the repository method so the executing handler goes
   * through the shared repo surface rather than importing the model.
   */
  async markSignInNavigationStale(variantId: string, role: string, recordingId: string) {
    return testCaseRepo.markSignInNavigationStaleById(variantId, role, recordingId)
  }

  /** Get test cases by status within a variant (across whichever plan they belong to). */
  async getTestCasesByStatus(
    applicationId: string,
    variantId: string,
    statuses: TestCaseStatus[]
  ): Promise<TestCaseRow[]> {
    const plan = await this.repo.find(applicationId, variantId)
    if (!plan) return []
    return testCaseRepo.findByPlan(plan._id, { status: statuses })
  }
}

/**
 * Wrapper for TestScript operations needed by handlers.
 *
 * Note: TestScript tracks long-term health (healthStatus, lastPassedAt, lastFailedAt)
 * and per-run execution details (executionCount, lastExecutedAt, lastError).
 * It does NOT have a "status" field — workflow state is on TestCase.
 */
class ScriptRepoWrapper {
  async create(params: {
    workspaceId: string
    applicationId: string
    variantId: string
    testCaseId: string
    name: string
    scriptCode: string
    createdByRunId: string
    /** LLM attribution for BI. Forwarded to `upsertByTestCase`
     * which stamps it on both insert and update so re-generation with
     * a different model overwrites the prior attribution (the load-
     * bearing case for the model-comparison surface). */
    generatedByModel?: string
  }) {
    return testScriptRepo.upsertByTestCase(params)
  }

  /**
   * Record execution result on the script.
   * Updates lastPassedAt OR lastFailedAt based on result.
   */
  async recordExecution(
    testCaseId: string,
    result: 'passed' | 'failed',
    runId: string,
    error?: string
  ) {
    return testScriptRepo.recordExecution(testCaseId, result, runId, error)
  }

  /**
   * Update script code after a successful, re-verified healing.
   *
   * Writes:
   *   - scriptCode: the healed source (replaces the canonical version)
   *   - healingHistory: appends an audit entry
   *
   * Does NOT write healthStatus. Status is owned by the post-execution
   * writer in testRunner.ts which sets it from the actual run outcome
   * ('passing'/'failing'/'unknown'/'blocked'). Keeping status and the
   * heal audit trail as separate concerns keeps each field's writer
   * unambiguous.
   */
  async recordHealing(
    testCaseId: string,
    healedCode: string,
    runId: string,
    previousCode: string,
    failureReason: string,
    changesDescription: string
  ) {
    return testScriptRepo.recordHealing(testCaseId, healedCode, runId, previousCode, failureReason, changesDescription)
  }

  async findByTestCaseId(testCaseId: string) {
    return testScriptRepo.findByTestCaseId(testCaseId)
  }

  async findByVariant(variantId: string) {
    return testScriptRepo.findByVariant(variantId)
  }
}

/**
 * Wrapper for TestRun operations needed by handlers.
 */
class RunRepoWrapper {
  /**
   * Initialize checkpoint tracking for an existing run.
   * Called at start of MCP workflow.
   */
  async initCheckpoint(runId: string, phase: Phase) {
    await runRepo.initCheckpoint(runId, phase as RunPhase)
  }

  async updateCheckpoint(runId: string, phase: Phase, testCaseId?: string) {
    await runRepo.updateCheckpoint(runId, phase as RunPhase, testCaseId)
  }

  async finalize(runId: string, status: 'completed' | 'failed' | 'cancelled') {
    await runRepo.finalize(runId, status)
  }

  async getState(runId: string) {
    return runRepo.findById(runId)
  }
}

