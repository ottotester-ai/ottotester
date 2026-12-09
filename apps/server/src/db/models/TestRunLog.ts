/**
 * TestRunLog — one row per log entry emitted during a TestRun.
 *
 * Extracted from the `TestRun.logs` embedded array. Rows
 * land durably in this collection as they're emitted, so a mid-run crash no
 * longer loses accumulated logs, and the parent TestRun document is no
 * longer rewritten when logs arrive.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { RUN_LOG_RESULTS, RUN_LOG_STAGES, type RunLogWords } from '@ottotester/shared-types'

export type LogLevel = 'info' | 'warn' | 'error' | 'debug'

/** Agent attributed to a log row, stamped at append time — from the
 * run's phase (`phaseToAgent`) or an explicit override for the
 * `auditor` / `rag` agents that run inside another phase.
 * Persisted so historical runs render the agent-attributed Activity
 * Log identically. */
export type LogAgent =
  | 'planner'
  | 'generator'
  | 'executor'
  | 'healer'
  | 'extractor'
  | 'auditor'
  | 'rag'
  | 'system'

/** Plain-data shape of a log row. Use this for query return values. */
export interface TestRunLogRow {
  _id: string
  workspaceId: string
  runId: string
  /** Insertion order within a run; stable sort key for chronological reads. */
  sequence: number
  timestamp: Date
  level: LogLevel
  message: string
  /** Free-form thinking payload (agent reasoning + action list). */
  details?: string
  /** Agent that emitted this entry, stamped from the run phase. */
  agent?: LogAgent
  /** LLM model spec (`provider:model`) the row pertains to, when
   * applicable — set on the per-agent "Using <model>" lines so the
   * operator can see which model each phase ran on without having
   * to read the run summary. Field name is `modelSpec` (not `model`)
   * because Mongoose's `Document` reserves `model` and clashes if a
   * subdocument also exposes it. Matches `TokenTracker.modelSpec`.
   * Optional: most log rows aren't about an LLM call and won't
   * carry it. */
  modelSpec?: string
  /** The line's stage and result words, and the test and step it names,
   * saved beside its text (`logRunLine`). Absent on other lines, and on
   * rows saved before lines carried them. */
  words?: RunLogWords
}

export interface ITestRunLog extends Document<string>, TestRunLogRow {}

const TestRunLogSchema = new Schema<ITestRunLog>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  runId: { type: String, required: true, index: true },
  sequence: { type: Number, required: true },
  timestamp: { type: Date, required: true, default: Date.now },
  level: { type: String, enum: ['info', 'warn', 'error', 'debug'], required: true },
  message: { type: String, required: true },
  details: String,
  // Optional — older rows have no agent; the frontend
  // falls back to `system` rendering for those.
  agent: {
    type: String,
    enum: ['planner', 'generator', 'executor', 'healer', 'extractor', 'auditor', 'rag', 'system'],
  },
  // Optional — only set on rows that pertain to a specific LLM call
  // (e.g. the per-phase "Using <model>" announcement).
  modelSpec: { type: String },
  // Optional — only lines built by `logRunLine` carry them.
  words: {
    type: new Schema({
      stage: { type: String, enum: [...RUN_LOG_STAGES], required: true },
      result: { type: String, enum: [...RUN_LOG_RESULTS], required: true },
      test: String,
      stepNumber: Number,
      stepWords: String,
      // No longer written or read: a log line names its test as plain text.
      // Older rows still hold it, so the field stays until a migration.
      testRef: {
        type: new Schema({
          kind: { type: String, enum: ['test', 'proposed'], required: true },
          id: { type: String, required: true },
        }, { _id: false }),
        required: false,
      },
    }, { _id: false }),
    required: false,
  },
})

// Compound index for ordered reads per run.
TestRunLogSchema.index({ runId: 1, sequence: 1 })

export const TestRunLog = mongoose.model<ITestRunLog>('TestRunLog', TestRunLogSchema)
