/**
 * Checkpoint Service Types
 *
 * Central type definitions for the checkpoint/resume system.
 * Phases use these types to interact with CheckpointService without
 * knowing about underlying data models.
 */

import type { TestCaseRow } from '@server/db/models/TestCase.js'
import type { TestResult } from '@server/types/index.js'

/** Workflow phases in execution order. Includes `'analyzing'` for
 * historical compatibility — TestRun docs and resume state may carry
 * that value from before the dead analyzing handler was retired. The
 * checkpoint dispatch surface uses {@link CheckpointablePhase} (which
 * excludes `'analyzing'`) so handler-map lookups can't drift out of
 * sync with the actual handler set. */
export type Phase = 'planning' | 'generating' | 'executing' | 'healing' | 'analyzing'

/** Phases that the checkpoint dispatcher actually has handlers and
 * resumers for. `'analyzing'` was wired into the maps but never
 * invoked at runtime, so the dead handler was deleted. New code that
 * checkpoints a phase must use this narrower type so the type system
 * catches any attempt to dispatch on a phase the maps don't cover. */
export type CheckpointablePhase = Exclude<Phase, 'analyzing'>

/** Status of a checkpoint step */
export type StepStatus = 'started' | 'completed' | 'failed' | 'skipped'

/** Run-level status */
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled'

/**
 * Data payload for checkpoints — phase-specific fields.
 * Only include fields relevant to the current phase.
 */
export interface CheckpointData {
  // Planning phase
  testCase?: TestCaseRow

  // Generating phase
  scriptCode?: string
  scriptFile?: string
  /** LLM that produced this script's code. Threaded by the
   * generator from `resolveAgentConfig('generator', request).model` so
   * the auditor can later stamp it onto runScore for per-(test, model)
   * BI attribution. */
  generatedByModel?: string

  // Executing phase
  result?: TestResult

  // Healing phase
  healedCode?: string
  /** Pre-heal script contents — passed by the caller so the handler doesn't
   *  re-read from DB and risk a stale-read race against concurrent updates. */
  previousCode?: string
  healReason?: string

  // Common — any failure
  error?: string
}

/**
 * Parameters for a checkpoint call.
 * Phases call checkpoint() with these params after each significant action.
 */
export interface CheckpointParams {
  runId: string
  workspaceId: string
  applicationId: string
  variantId: string
  phase: CheckpointablePhase
  testCaseId: string
  status: StepStatus
  data?: CheckpointData
}

/**
 * State of a test run — used for resume decisions.
 */
export interface RunState {
  runId: string
  applicationId: string
  variantId: string
  status: RunStatus
  currentPhase: Phase
  lastCheckpointAt: Date
  startedAt: Date
  completedAt?: Date
}

/**
 * Public interface for CheckpointService.
 * Phases use only this interface — implementation is encapsulated.
 */
export interface CheckpointService {
  /**
   * Record a checkpoint after a significant action.
   * Called by phases — they don't need to know about data models.
   * Never throws. Resolves to whether the phase's handler did its work,
   * for a caller that must know, such as a healed script being saved.
   */
  checkpoint(params: CheckpointParams): Promise<boolean>

  /**
   * Get test case IDs that are incomplete for a given phase.
   * Used by phases to determine what work remains (for resume).
   */
  getIncomplete(
    applicationId: string,
    variantId: string,
    phase: CheckpointablePhase
  ): Promise<string[]>

  /**
   * Get the current state of a run.
   * Used by resume logic to determine where to continue.
   */
  getRunState(runId: string): Promise<RunState | null>

  /**
   * Initialize a new run.
   * Called at the start of a test run to create tracking state.
   */
  initRun(params: {
    runId: string
    applicationId: string
    variantId: string
  }): Promise<void>

  /**
   * Mark a run as completed or failed.
   */
  finalizeRun(runId: string, status: 'completed' | 'failed' | 'cancelled'): Promise<void>
}
