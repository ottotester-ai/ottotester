/**
 * Checkpoint Service — stage-level persistence and resume.
 *
 * Provides encapsulated persistence for all workflow phases.
 * Phases call checkpoint() after each action, enabling resume
 * from any failure point.
 *
 * Usage:
 *   import { createCheckpointService } from './checkpoint/index.js'
 *
 *   const checkpoint = createCheckpointService()
 *
 *   // Before starting work on a test case
 *   await checkpoint.checkpoint({
 *     runId, applicationId, variantId,
 *     phase: 'generating',
 *     testCaseId: tc.id,
 *     status: 'started'
 *   })
 *
 *   // After completing work
 *   await checkpoint.checkpoint({
 *     runId, applicationId, variantId,
 *     phase: 'generating',
 *     testCaseId: tc.id,
 *     status: 'completed',
 *     data: { scriptCode, scriptFile }
 *   })
 *
 *   // To find incomplete work for resume
 *   const incomplete = await checkpoint.getIncomplete(appId, variantId, 'generating')
 */

export { createCheckpointService, resetCheckpointService } from './checkpointService.js'
export type {
  CheckpointService,
  CheckpointParams,
  CheckpointData,
  Phase,
  StepStatus,
  RunState,
  RunStatus,
} from './types.js'
