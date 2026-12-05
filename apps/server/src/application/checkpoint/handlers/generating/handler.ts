/**
 * GeneratingHandler — persists state when scripts are generated.
 *
 * Called by the generator phase:
 * - onStarted: No-op (test case stays as 'planned' until generation completes)
 * - onCompleted: Save script to TestScript, mark test case as 'scripted'
 * - onFailed: Increment attempt counter, may mark as 'blocked'
 */

import type { StageHandler } from '@server/application/checkpoint/handlers/types.js'
import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'

const MAX_GENERATION_ATTEMPTS = 3

export class GeneratingHandler implements StageHandler {
  constructor(private repos: SharedRepos) {}

  async onStarted(_params: CheckpointParams): Promise<void> {
    // No-op: test case status only changes when action completes
    // Test case stays as 'planned' during generation
  }

  async onCompleted(params: CheckpointParams, data: CheckpointData): Promise<void> {
    if (!data.scriptCode) {
      throw new Error('GeneratingHandler.onCompleted requires scriptCode')
    }

    // Get test case name for the script
    const testCase = await testCaseRepo.findById(params.testCaseId)
    const name = testCase?.name || params.testCaseId

    // Persist script immediately. `generatedByModel` is forwarded
    // from the generator's `resolveAgentConfig` so the auditor's
    // downstream stamp onto `runScore` has the right model attribution.
    const script = await this.repos.script.create({
      workspaceId: params.workspaceId,
      applicationId: params.applicationId,
      variantId: params.variantId,
      testCaseId: params.testCaseId,
      name,
      scriptCode: data.scriptCode,
      createdByRunId: params.runId,
      ...(data.generatedByModel !== undefined
        ? { generatedByModel: data.generatedByModel }
        : {}),
    })

    // Update test case status to 'scripted' (script exists, ready for execution)
    await this.repos.plan.updateTestCaseStatus(
      params.applicationId,
      params.variantId,
      params.testCaseId,
      'scripted'
    )

    // Also link script ID to test case
    await this.repos.plan.markWritten(
      params.applicationId,
      params.variantId,
      params.testCaseId,
      script._id
    )
  }

  async onFailed(params: CheckpointParams, error: string): Promise<void> {
    // Increment generation attempt counter
    await this.repos.plan.incrementGenerationAttempt(
      params.applicationId,
      params.variantId,
      params.testCaseId,
      params.runId
    )

    // Reset status back to 'planned' so it can be retried
    await this.repos.plan.updateTestCaseStatus(
      params.applicationId,
      params.variantId,
      params.testCaseId,
      'planned'
    )

    // Check if should be blocked (exceeded max generation attempts)
    const testCase = await testCaseRepo.findById(params.testCaseId)
    const attempts = (testCase?.generationAttempts || 0) + 1

    if (attempts >= MAX_GENERATION_ATTEMPTS) {
      await this.repos.plan.markBlocked(
        params.applicationId,
        params.variantId,
        params.testCaseId,
        `Failed to generate after ${attempts} attempts: ${error}`,
        'generation'
      )
    }
  }
}
