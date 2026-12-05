/**
 * Local subset of the server's TestRunRequest / TestRunProgress shape.
 * The harness builds requests from CSV input and reads
 * progress polls — duplicating the minimum surface avoids a workspace
 * dependency on `@ottotester/server` (which is private + non-built).
 *
 * Keep in sync with `apps/server/src/types/index.ts` if those fields
 * change in load-bearing ways. The harness only sets a few of them;
 * everything optional is left undefined so the server's defaults
 * apply.
 */

export interface TestCategory {
  crud?: boolean
  search?: boolean
  accessibility?: boolean
  readability?: boolean
  performance?: boolean
}

export type PipelinePhase = 'plan' | 'generate' | 'execute' | 'heal'

export interface Variant {
  id: string
}

export interface TestRunRequest {
  id: string
  applicationId: string
  /** Variant the run targets. The server's
   * `resolveStartRunWorkspace` middleware reads `variant.id` to
   * derive the workspace context for auth, so this MUST be set. */
  variant: Variant
  /** Server fills in many fields from the variant + application
   * docs; the harness only overrides the knob-related ones. */
  targetUrl?: string
  objectName?: string
  fields?: unknown[]
  relativePath?: string
  selectorHints?: unknown
  categories?: TestCategory
  aiInstructions?: string
  additionalInstructions?: string
  maxTestCases?: number
  phases?: PipelinePhase[]
  /** `provider:model` spec per the multi-provider work. Passed
   * straight through to the server. */
  model?: string
  [extra: string]: unknown
}

export type RunTerminalStatus = 'completed' | 'failed' | 'cancelled'
export type RunStatus = 'running' | RunTerminalStatus

export interface TestRunProgress {
  runId: string
  status: RunStatus
  progress?: number
  [extra: string]: unknown
}
