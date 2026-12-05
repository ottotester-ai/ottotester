import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type { RunType } from './TestExecution.js'

/**
 * RunExecutionSummary — one document per `runId` rolling up the
 * `TestExecution` rows for that run. Written by the Playwright results
 * reporter on `onEnd`.
 *
 * Why a separate summary document instead of computing it on demand?
 *  - The dashboard's primary trend view is "last N runs for a variant"
 *    with per-run pass/fail counts. Pulling the summary doc directly
 *    is one round-trip per run; computing it from `TestExecution`
 *    requires a grouping aggregation over potentially hundreds of
 *    rows per run, multiplied by N runs.
 *  - The `flaky` count needs cross-attempt awareness — it's not just
 *    "count(status='passed' AND retryCount>0)" because Playwright's
 *    flaky outcome is computed across the full retry chain. The
 *    reporter has direct access to `test.outcome()` at `onEnd` time;
 *    the aggregation layer doesn't.
 *
 * The collection is workspace-scoped (registered in `db/scoped.ts`) so
 * workspace deletion cleans it up.
 */
export interface IRunExecutionSummary extends Document<string> {
  _id: string

  workspaceId: string
  variantId: string
  runId: string

  totalTests: number
  passed: number
  failed: number
  skipped: number
  timedOut: number
  /** Tests that ultimately passed after at least one retry. Counted via
   * Playwright's `test.outcome() === 'flaky'`. Note: a flaky test ALSO
   * contributes 1 to `passed` (its final outcome) — they're not mutually
   * exclusive buckets. Phase B aggregation should treat `flaky` as a
   * separate signal, not a subtraction from `passed`. */
  flaky: number

  /** Sum of `steps.length` across every `TestExecution` for this run.
   * Useful for "average steps per test" trend cards. */
  totalSteps: number

  durationMs: number

  // No cost field. A run's cost is saved once, on its `RunMetrics`, and
  // read from there (ADR 0039). Summaries saved before that still carry
  // an old `costCents` value; nothing reads it.

  /** Run kind discriminator. Stamped by the reporter from
   * `OTTOTESTER_RUN_TYPE`. Required — see backfillRunType migration
   * for legacy docs. The dashboard's default view filters by this. */
  runType: RunType

  /** Browser the replay ran on. Stamped by the reporter from
   * `OTTOTESTER_BROWSER`. Optional in the interface because legacy
   * summaries (schemaVersion: 3) never had the
   * field set, and Mongoose does not back-fill on read. Read sites
   * must coalesce `?? 'chromium'` — that matches the historical
   * reality (replay was once Chromium-only). */
  browser?: 'chromium' | 'firefox' | 'webkit'

  /** Schema version for forward-compat migrations. v1 is the first
   * shape. v2 adds `runType`. v3 adds `costCents`, no longer
   * written since ADR 0039. v4 adds `browser`. Bump on shape
   * changes so migration scripts can
   * target a specific generation. */
  schemaVersion: number

  createdAt: Date
}

const RunExecutionSummarySchema = new Schema<IRunExecutionSummary>({
  _id: { type: String, required: true },
  workspaceId: WORKSPACE_ID_FIELD,
  variantId: { type: String, required: true },
  runId: { type: String, required: true },
  totalTests: { type: Number, required: true, default: 0 },
  passed: { type: Number, required: true, default: 0 },
  failed: { type: Number, required: true, default: 0 },
  skipped: { type: Number, required: true, default: 0 },
  timedOut: { type: Number, required: true, default: 0 },
  flaky: { type: Number, required: true, default: 0 },
  totalSteps: { type: Number, required: true, default: 0 },
  durationMs: { type: Number, required: true, default: 0 },
  runType: {
    type: String,
    enum: ['discovery', 'replay'],
    required: true,
  },
  // Browser the replay ran on. Optional so legacy v3 summaries
  // (no field on disk) don't fail Mongoose validation on load; new
  // writes apply `default: 'chromium'` and the read path coalesces
  // `?? 'chromium'`.
  browser: {
    type: String,
    enum: ['chromium', 'firefox', 'webkit'],
    default: 'chromium',
  },
  schemaVersion: { type: Number, required: true, default: 4 },
  createdAt: { type: Date, default: Date.now, required: true },
})

// ── Indexes ────────────────────────────────────────────────────────

// Main trend query — newest-first per variant for the dashboard.
RunExecutionSummarySchema.index({ workspaceId: 1, variantId: 1, createdAt: -1 })

// One summary per run. Unique so a crashed-and-rerun reporter can't
// produce duplicate summary docs; the reporter `upsert`s on this key.
RunExecutionSummarySchema.index({ runId: 1 }, { unique: true })

// Run tagging moved to `TestRun.tags` — the build-tagged
// filter index that lived here (`{ variantId, buildTag, createdAt }`)
// moved with it, as `TestRun { variantId, 'tags.release' }`.

export const RunExecutionSummary = mongoose.model<IRunExecutionSummary>(
  'RunExecutionSummary',
  RunExecutionSummarySchema,
)
