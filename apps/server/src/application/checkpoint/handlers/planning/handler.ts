/**
 * PlanningHandler — persists state when test cases are planned.
 *
 * Note: Planning is already handled by the planner phase directly
 * saving to TestPlan. This handler is included for completeness
 * and to support future checkpoint needs.
 */

import type { StageHandler } from '@server/application/checkpoint/handlers/types.js'
import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'
import type { SharedRepos } from '@server/application/checkpoint/sharedRepos.js'

export class PlanningHandler implements StageHandler {
  constructor(private _repos: SharedRepos) {}

  async onStarted(_params: CheckpointParams): Promise<void> {
    // Planning creates test cases directly via planRepo.addMcpTestCase
    // No additional status tracking needed at start
  }

  async onCompleted(_params: CheckpointParams, _data: CheckpointData): Promise<void> {
    // Test case already saved by planner with status 'planned'
    // No additional action needed
  }

  async onFailed(_params: CheckpointParams, _error: string): Promise<void> {
    // Planning failures are rare — typically the whole plan fails or succeeds
  }
}
