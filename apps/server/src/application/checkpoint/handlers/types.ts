/**
 * Stage Handler Types
 *
 * Each phase has a paired Handler (writer) and Resumer (reader).
 * These interfaces define the contract for stage-specific logic.
 */

import type { CheckpointParams, CheckpointData } from '@server/application/checkpoint/types.js'

/**
 * StageHandler — writes checkpoint state for a phase.
 * Called when actions start, complete, or fail.
 */
export interface StageHandler {
  /**
   * Called when a test case starts processing in this phase.
   * Typically updates status to 'generating', 'executing', etc.
   */
  onStarted(params: CheckpointParams): Promise<void>

  /**
   * Called when a test case completes successfully in this phase.
   * Persists results (scripts, test results, etc.) and updates status.
   */
  onCompleted(params: CheckpointParams, data: CheckpointData): Promise<void>

  /**
   * Called when a test case fails in this phase.
   * Records error, may increment retry counters.
   */
  onFailed(params: CheckpointParams, error: string): Promise<void>

  /**
   * Called when a test case is skipped in this phase.
   * Updates status to reflect skip.
   */
  onSkipped?(params: CheckpointParams, reason?: string): Promise<void>
}

/**
 * StageResumer — reads checkpoint state to determine incomplete work.
 * Used at the start of each phase to find what needs processing.
 */
export interface StageResumer {
  /**
   * Get test case IDs that need processing in this phase.
   * Returns IDs of test cases that haven't completed this phase yet.
   */
  getIncomplete(applicationId: string, variantId: string): Promise<string[]>
}
