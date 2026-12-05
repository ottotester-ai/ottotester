import mongoose, { Schema, Document } from 'mongoose'
import { createHash, randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type { IMcpStep } from './TestPlan.js'
import { renderAssertion } from './TestPlan.js'

/**
 * TestScript (ISO sense) — the executable Playwright code that implements
 * a TestCase (English specification) from a TestPlan.
 *
 * The English specification (name, description, steps, expected) lives on
 * the embedded TestCase in TestPlan. This document only holds the script,
 * the link back to the TestCase, and execution-related metadata.
 */
export interface IHealingHistoryEntry {
  runId: string
  healedAt: Date
  previousScriptCode: string
  failureReason: string
  changesDescription: string
  wasSuccessful: boolean
}

export type ScriptHealthStatus = 'unknown' | 'passing' | 'failing' | 'blocked'

export type ScriptCleanupStatus = 'confirmed' | 'not-confirmed'

export interface ITestScript extends Document<string> {
  _id: string
  workspaceId: string
  applicationId: string
  variantId: string
  /** Reference to the TestCase id inside TestPlan.testCases[] */
  testCaseId: string
  /** Mirror of the TestCase name for display and dedup convenience */
  name: string
  scriptCode: string
  hash: string
  createdByRunId: string
  createdAt: Date
  updatedAt: Date


  /** The LLM that produced this script's code (e.g.,
   * `'openrouter:anthropic/claude-haiku-4.5'`). Stamped by the generator
   * on first write from `resolveAgentConfig('generator', request).model`
   * and copied onto `runScore` by the auditor for per-(test, model)
   * BI attribution. Optional because legacy scripts predating
   * this field have no attribution — dashboards filter those out. The healer
   * does NOT update this field on heal — the healer's model isn't the
   * one being judged for quality. */
  generatedByModel?: string

  // Health tracking (long-term script health)
  healthStatus?: ScriptHealthStatus
  /** Whether this script's cleanup confirmed it removed what the test made,
   * the last time the saved script ran with a cleanup. Absent for a script
   * that has never run one, or whose test no longer cleans up. A passed
   * test with `not-confirmed` is offered "Run and Fix", and its cleanup is
   * repaired. Set from the run step, which ran the saved script;
   * a heal makes it `confirmed` only when its repair is saved. */
  cleanupStatus?: ScriptCleanupStatus
  /** When the current code last passed. Cleared whenever the code is
   * rewritten, so it means "this code has passed": the generator's working
   * examples and Resume's one retry both read it that way. */
  lastPassedAt?: Date
  lastFailedAt?: Date
  /** When a Resume ran this script again, instead of rewriting it, and it
   * still failed. While this is later than `lastPassedAt` the script has
   * used its one retry, and the next Resume rewrites it. Kept apart from
   * `lastPassedAt` so the generator's working examples still see that the
   * code once passed. */
  rerunFailedAt?: Date
  healingHistory?: IHealingHistoryEntry[]

  // Execution tracking (per-run details)
  executionCount: number
  lastExecutedAt?: Date
  lastExecutedByRunId?: string
  lastError?: string

  // Linter write-back audit. Set whenever scriptLinter.lintRunScripts
  // modifies on-disk contents and those fixes are persisted back here.
  // Single-latest (not append-only) because the linter runs on every
  // execution, unlike the healer which is a meaningful event per heal.
  lastLintedAt?: Date
  lastLintedByRunId?: string

  /** Operator-deleted-binding marker.
   *
   * Set to a timestamp when an operator deletes a DataBinding for
   * this script. The auto-create hook checks this marker before
   * provisioning a Set + Binding on a regeneration — when set, the
   * script is left orphan-bound (the Tests-page banner offers a
   * "Bind to Test Data →" link instead of a silent re-creation).
   *
   * Locked decision: re-creating after an operator delete
   * would silently undo the operator's intent. The orphan-bound
   * state IS the correct surface; the operator can re-bind through
   * the binding-config UI at leisure.
   *
   * Cleared (set back to undefined) when the operator explicitly
   * binds the script to a Set again — the marker tracks the
   * deletion intent, not the lifetime ever-deleted history. */
  bindingDeletedAt?: Date
}

const HealingHistoryEntrySchema = new Schema<IHealingHistoryEntry>({
  runId: { type: String, required: true },
  healedAt: { type: Date, required: true },
  previousScriptCode: { type: String, required: true },
  failureReason: { type: String, required: true },
  changesDescription: { type: String, required: true },
  wasSuccessful: { type: Boolean, required: true },
}, { _id: false })

const TestScriptSchema = new Schema<ITestScript>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  variantId: { type: String, required: true, index: true },
  testCaseId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  scriptCode: { type: String, required: true },
  hash: { type: String, required: true, index: true },
  createdByRunId: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },

  // Per-(test, model) attribution for BI. Optional; legacy
  // scripts have no value and dashboards filter them out.
  generatedByModel: String,

  // Health tracking (long-term)
  healthStatus: {
    type: String,
    enum: ['unknown', 'passing', 'failing', 'blocked'],
    default: 'unknown',
  },
  cleanupStatus: { type: String, enum: ['confirmed', 'not-confirmed'] },
  lastPassedAt: Date,
  lastFailedAt: Date,
  rerunFailedAt: Date,
  healingHistory: [HealingHistoryEntrySchema],

  // Execution tracking (per-run)
  executionCount: { type: Number, default: 0 },
  lastExecutedAt: Date,
  lastExecutedByRunId: String,
  lastError: String,

  // Linter audit
  lastLintedAt: Date,
  lastLintedByRunId: String,

  // Operator-deleted-binding marker. See ITestScript field
  // doc for semantics. Optional; absent → no operator delete on
  // record → auto-create may provision on regeneration.
  bindingDeletedAt: Date,
})

// Dedup is per (app, variant, hash)
TestScriptSchema.index({ applicationId: 1, variantId: 1, hash: 1 }, { unique: true })

export const TestScript = mongoose.model<ITestScript>('TestScript', TestScriptSchema)

/**
 * Generate a content hash from the meaningful parts of a test script.
 *
 * Composes the test case name with a flattened representation of its
 * structured `mcpSteps` (per-step `perform` then each `expect[]` entry,
 * joined with `|`) — so any material change in step text or per-step
 * assertions produces a different hash. Library-fixture callers that
 * hash the raw spec source pass a single-step shape with the source
 * code in `perform`. Returns a 16-char hex prefix of the sha256.
 */
export function hashTestScript(name: string, mcpSteps: IMcpStep[]): string {
  const parts: string[] = [name]
  for (const step of mcpSteps) {
    parts.push(step.perform ?? '')
    // Typed assertions — hash their rendered prose so a
    // migrated `freeform` clause hashes identically to the older plain
    // string it carried (behavior-neutral content hash).
    for (const e of step.expect ?? []) parts.push(renderAssertion(e))
  }
  const content = parts.join('|').toLowerCase().trim()
  return createHash('sha256').update(content).digest('hex').slice(0, 16)
}
