/**
 * CheckpointService — main orchestrator for checkpoint/resume.
 *
 * Composes stage-specific handlers and resumers.
 * Phases call checkpoint() and getIncomplete() without knowing
 * about underlying data models.
 */

import type {
  CheckpointService,
  CheckpointParams,
  CheckpointablePhase,
  Phase,
  RunState,
} from './types.js'
import type { StageHandler, StageResumer } from './handlers/types.js'
import { SharedRepos } from './sharedRepos.js'

// Import handlers
import { PlanningHandler } from './handlers/planning/handler.js'
import { PlanningResumer } from './handlers/planning/resumer.js'
import { GeneratingHandler } from './handlers/generating/handler.js'
import { GeneratingResumer } from './handlers/generating/resumer.js'
import { ExecutingHandler } from './handlers/executing/handler.js'
import { ExecutingResumer } from './handlers/executing/resumer.js'
import { HealingHandler } from './handlers/healing/handler.js'
import { HealingResumer } from './handlers/healing/resumer.js'
class CheckpointServiceImpl implements CheckpointService {
  private readonly handlers: Map<CheckpointablePhase, StageHandler>
  private readonly resumers: Map<CheckpointablePhase, StageResumer>
  private readonly repos: SharedRepos

  constructor() {
    this.repos = new SharedRepos()

    // Initialize handlers
    this.handlers = new Map<CheckpointablePhase, StageHandler>([
      ['planning', new PlanningHandler(this.repos)],
      ['generating', new GeneratingHandler(this.repos)],
      ['executing', new ExecutingHandler(this.repos)],
      ['healing', new HealingHandler(this.repos)],
    ])

    // Initialize resumers
    this.resumers = new Map<CheckpointablePhase, StageResumer>([
      ['planning', new PlanningResumer(this.repos)],
      ['generating', new GeneratingResumer(this.repos)],
      ['executing', new ExecutingResumer(this.repos)],
      ['healing', new HealingResumer(this.repos)],
    ])
  }

  async checkpoint(params: CheckpointParams): Promise<boolean> {
    const handler = this.handlers.get(params.phase)
    if (!handler) {
      throw new Error(`No handler for phase: ${params.phase}`)
    }

    let handled = false
    try {
      switch (params.status) {
        case 'started':
          await handler.onStarted(params)
          break
        case 'completed':
          await handler.onCompleted(params, params.data || {})
          break
        case 'failed':
          await handler.onFailed(params, params.data?.error || 'Unknown error')
          break
        case 'skipped':
          if (handler.onSkipped) {
            await handler.onSkipped(params)
          }
          break
      }
      // The phase's own work is done: a failed run-level stamp below
      // doesn't undo it.
      handled = true

      // Update run-level checkpoint
      await this.repos.run.updateCheckpoint(
        params.runId,
        params.phase,
        params.testCaseId
      )
    } catch (error) {
      // Log but don't throw — checkpoint failures shouldn't stop the workflow
      console.error(`Checkpoint failed for ${params.phase}/${params.testCaseId}:`, error)
    }
    return handled
  }

  async getIncomplete(
    applicationId: string,
    variantId: string,
    phase: CheckpointablePhase
  ): Promise<string[]> {
    const resumer = this.resumers.get(phase)
    if (!resumer) {
      throw new Error(`No resumer for phase: ${phase}`)
    }

    return resumer.getIncomplete(applicationId, variantId)
  }

  async getRunState(runId: string): Promise<RunState | null> {
    const run = await this.repos.run.getState(runId)
    if (!run) return null

    return {
      runId: run._id,
      applicationId: run.applicationId,
      variantId: run.variantId,
      status: run.status as RunState['status'],
      currentPhase: (run.currentPhase || 'planning') as Phase,
      // ^ kept as the broad `Phase` (not `CheckpointablePhase`) because
      // historical TestRun docs may have `currentPhase: 'analyzing'`
      // saved from before the dead handler was retired. RunState
      // mirrors what's stored, even if the dispatcher won't accept it.
      lastCheckpointAt: run.lastCheckpointAt || run.startedAt,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    }
  }

  async initRun(params: {
    runId: string
    applicationId: string
    variantId: string
  }): Promise<void> {
    await this.repos.run.initCheckpoint(params.runId, 'planning')
  }

  async finalizeRun(
    runId: string,
    status: 'completed' | 'failed' | 'cancelled'
  ): Promise<void> {
    await this.repos.run.finalize(runId, status)
  }
}

// Singleton instance
let instance: CheckpointService | null = null

/**
 * Get the CheckpointService instance.
 * Creates a singleton on first call.
 */
export function createCheckpointService(): CheckpointService {
  if (!instance) {
    instance = new CheckpointServiceImpl()
  }
  return instance
}

/**
 * Reset the singleton (for testing).
 */
export function resetCheckpointService(): void {
  instance = null
}
