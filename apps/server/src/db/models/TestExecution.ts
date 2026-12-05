import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'
import type { CopyRef } from './plannedDataField.js'
import { TEST_EXECUTION_STATUSES, type TestExecutionStatus } from './executionStatus.js'

/**
 * TestExecution — one document per `{runId, testName}` capturing the
 * Playwright execution outcome of a single test, with embedded per-step
 * granularity.
 *
 * Lives in its own collection (parallel to `TestRun`) because:
 *  - The dashboard queries by `{workspaceId, variantId}`
 *    over historical trend windows; `TestRun.results[]` is embedded and
 *    not indexable per-test.
 *  - Per-test history needs `{variantId, testName, createdAt}` index
 *    coverage — same shape an embedded array can't provide.
 *  - We want per-step depth available on the same record (avoiding a
 *    second collection join at query time) without bloating the parent
 *    `TestRun` document.
 *
 * Written by the Playwright results reporter (`infrastructure/playwright/
 * resultsReporter.ts`) on every `onTestEnd`. The reporter runs inside the
 * Playwright subprocess, which has no database access: it posts each
 * save to the results route, which writes it through `saveExecution` in
 * `domain/testExecutions/`. The orchestrator threads `workspaceId`,
 * `variantId`, `runId` via env vars (`OTTOTESTER_*`).
 */

/**
 * Single step within a test. Mirrors Playwright's `TestStep` after
 * flattening the nested tree — the in-source `TestStep.steps[]` tree is
 * flattened to a flat array with `parentStepIndex` pointing at the
 * enclosing step in the SAME array. Indexes are 0-based into
 * `TestExecution.steps`. Root-level steps have `parentStepIndex`
 * undefined.
 *
 * Categories are passed through verbatim from Playwright (raw data
 * plane — phases B/C decide what to surface). Today: `'test.step' |
 * 'expect' | 'fixture' | 'pw:api' | 'hook' | 'attach' | 'meta'` (where
 * `'meta'` is reserved for the synthetic truncation marker — see
 * `steps` truncation policy on the parent doc below).
 */
export interface ITestStepExecution {
  /** Step title — e.g. `'page.click(...)'` or `'expect(...).toBeVisible()'`. */
  name: string
  /** Playwright step category (verbatim). `'meta'` is reserved for the
   * synthetic truncation marker. */
  category: string
  /** Reduced status: `'passed' | 'failed' | 'skipped'`. */
  status: 'passed' | 'failed' | 'skipped'
  /** Step duration in ms. */
  durationMs: number
  /** Step start time (UTC). */
  startedAt: Date
  /** Step-level error message, truncated to ~1KB. Only populated when
   * `status === 'failed'`. */
  errorMessage?: string
  /** Index in this same `steps` array pointing at the parent step
   * (for nested `test.step()` calls). Undefined for root-level steps. */
  parentStepIndex?: number
}

/**
 * Test-level reduced status. Maps Playwright's
 * `'passed'|'failed'|'timedOut'|'skipped'|'interrupted'` 1:1 — we keep
 * the granularity here so the dashboard can show `'timedOut'` and
 * `'interrupted'` separately from generic failures.
 */
export { TEST_EXECUTION_STATUSES, type TestExecutionStatus } from './executionStatus.js'

/**
 * Discriminator separating AI-driven discovery runs from replay/suite
 * runs. The dashboard's regression view filters to
 * `'replay'` by default — a discovery run between two replays would
 * otherwise pollute the trend / regression-delta comparison with
 * test cases that didn't exist in the baseline. Discovery runs feed
 * the planner-output view instead.
 */
export type RunType = 'discovery' | 'replay'

/**
 * One copy's outcome inside a test's execution (ADR 0041). A prerequisite
 * test runs in the shared chain and again in each test's own copy, and a
 * test that asks for its own copy runs only there. The document stays one
 * per `{runId, testName}`: its status, error, steps and attachments are
 * the copy that speaks for it (`infrastructure/playwright/copyOutcomes.ts`),
 * and each copy's own outcome is kept here. A copy that never started, as a
 * test it needs failed, is `skipped` with a message saying so.
 */
export interface ITestCopyExecution extends Partial<CopyRef> {
  /** The Playwright project it ran in. */
  project: string
  status: TestExecutionStatus
  /** Truncated to ~2KB. */
  errorMessage?: string
  attachments?: Array<{ name: string; path: string; contentType: string }>
}

export interface ITestExecution extends Document<string> {
  _id: string

  workspaceId: string
  variantId: string
  runId: string

  testName: string
  testFile?: string

  status: TestExecutionStatus
  durationMs: number

  errorType?: ErrorType
  /** Truncated to ~2KB. */
  errorMessage?: string
  /** Truncated to ~4KB. */
  errorStack?: string

  retryCount: number
  /** The run's Playwright pass that saved this result: `first` for the
   * run itself, `heal-<n>` for a heal check. Stamped by the reporter
   * from `OTTOTESTER_RUN_PASS` on every save. A heal check's issue
   * recount reads only results its own pass saved, so a test whose save
   * in the check failed keeps the counts that match its saved result.
   * Absent on results saved before the field existed. */
  runPass?: string
  /** The data row this result ran with, counted from 0, in a run that
   * uses every row of its Set. Set only from the second row on, whose
   * result is saved apart under `<test> [row N]` (N counted from 1), so
   * each row keeps its own error and evidence. Absent on the first row
   * and on every other run, so views across runs read the first row by
   * leaving out results that have it (`FIRST_ROW_ONLY`). */
  dataRowIndex?: number
  playwrightReportPath?: string
  attachments?: Array<{ name: string; path: string; contentType: string }>

  steps: ITestStepExecution[]

  /** Run kind discriminator. Stamped by the reporter from
   * `OTTOTESTER_RUN_TYPE` (threaded by the orchestrator). Required —
   * see backfillRunType migration for legacy docs. */
  runType: RunType

  /** FK to TestScript._id. Stamped by the reporter from a
   * per-run manifest written by the orchestrator
   * (`${runDir}/_ottotester-manifest.json`, threaded via
   * `OTTOTESTER_MANIFEST_PATH`). The triage endpoint joins
   * `TestExecution → TestScript` to reach the stable `testCaseId`
   * group key.
   *
   * Nullable on legacy docs touched by the backfill migration when
   * `(variantId, testName)` doesn't resolve to exactly one TestScript
   * (zero matches, or ambiguous multi-match). New reporter writes are
   * always non-null — the reporter fails closed if the manifest
   * doesn't carry an entry for the test that fired. The triage
   * endpoint treats null as "fall back to `(testFile, testName)`
   * identity" (same conservative fallback used elsewhere).
   */
  testScriptId: string | null

  /** Schema version for forward-compat migrations. v1 = 1.
   * v2 adds `runType`. v3 adds `testScriptId`. v4 adds
   * `issuesSummary` populated by the post-Playwright
   * `computeIssuesSummaryForRun` step. Bump on breaking shape
   * changes so migration scripts can target a specific generation.
   * Mongoose default applied at write time.
   *
   * The reporter's `TEST_EXECUTION_SCHEMA_VERSION` constant in
   * `resultsReporter.ts` is the value the reporter stamps with
   * `$setOnInsert`; the two must always agree so
   * `new TestExecution(...)` (used in tests) and production
   * reporter writes stamp the same generation. */
  schemaVersion: number

  /** Aggregate counts of run-health signals captured during this
   * test's execution. Populated by
   * the Playwright resultsReporter at `onTestEnd` from the test's
   * trace.zip via `loadConsoleLog` + `loadNetworkLog`. Persisted
   * here as small integers — full event lists stay in the trace.zip
   * for lazy loading by the per-test Issues detail tab (slice B3).
   *
   * The row-pill UI (slice B2) reads these counts directly off
   * TestExecution so rendering a 50-row run report is one Mongo
   * read, not 50 trace.zip walks. Same rationale for the run-tile
   * aggregate (slice B2) — sums these counters across the run's
   * TestExecutions.
   *
   * Absent on:
   *   - Documents written before this field exists in the production
   *     reporter path — the row pill renders nothing for them, which
   *     is correct (no signal captured at write time). The
   *     `schemaVersion` is intentionally NOT used as the
   *     present/absent gate because the model-side optionality
   *     covers the legacy case directly; coupling the gate to
   *     `schemaVersion` would force a model+reporter lockstep bump
   *     that this PR holds for the follow-up.
   *   - Tests run from a template with both `reportConsoleErrors:
   *     false` AND `reportNetworkErrors: false` — the reporter
   *     short-circuits the trace.zip walks in that case.
   *   - Tests with no trace.zip artifact (capture trace off, or
   *     the test fired before any browser context launched). */
  issuesSummary?: IssuesSummary

  /** Each copy's outcome, on a test that ran in an own copy of a chain
   * (ADR 0041), in project order. Absent for a test with no copies. */
  copies?: ITestCopyExecution[]

  /** Full per-event console log captured during this test. Populated
   * by the post-Playwright `computeIssuesSummaryForRun` step alongside the summary —
   * one path reads the trace.zip, both fields land in one Mongo
   * write. Read on demand by the per-test Issues detail tab
   * (slice B3 UI / mockup 2) so the run-report row-pill query
   * doesn't have to carry the full event lists.
   *
   * Bounded by the same loader filter window the summary uses
   * (all pageError + console.error for test duration, plus last
   * N within W seconds of failure regardless of severity, capped
   * at MAX_LINES). Typical size: 0-20 events per test. Absent on
   * the same conditions `issuesSummary` is absent. */
  consoleLogEntries?: ConsoleLogEntryPersisted[]

  /** Full per-event network log captured during this test. Sibling of
   * `consoleLogEntries` with the same population + retention
   * semantics. Same loader filter
   * (all 4xx/5xx for test duration + last N within W seconds).
   * Read on demand by the Issues detail tab; absent on the same
   * conditions as the summary. */
  networkLogEntries?: NetworkLogEntryPersisted[]

  createdAt: Date
}

/** Persisted shape of a single console / pageError event. Mirrors
 * `ConsoleLogEntry` in `infrastructure/playwright/consoleLog.ts`
 * — the helper writes the loader's output verbatim so the read
 * path doesn't have to translate. Declared here rather than
 * imported from the infra layer to keep the model self-contained
 * (the domain shape is the persistence contract). */
export interface ConsoleLogEntryPersisted {
  kind: 'pageError' | 'console-error' | 'console-warn'
  message: string
  errorName?: string
  source?: string
  relativeMs: number
}

/** Persisted shape of a single network event. Mirrors
 * `NetworkLogEntry` in `infrastructure/playwright/networkLog.ts`.
 * Same declared-here-not-imported discipline. */
export interface NetworkLogEntryPersisted {
  method: string
  url: string
  status?: number
  durationMs?: number
  relativeMs: number
  pending: boolean
}

/** Per-test aggregate counts surfaced on the row pill + run tile.
 * Two source-grouped sub-objects
 * mirror the color vocabulary the mockups establish — amber-side
 * goes under `console`, indigo-side under `network`. Severity is
 * tracked separately on each side so a single pageError or a
 * single 5xx bumps the red overlay independent of the count.
 *
 * Counts only — no event bodies, no timestamps. The lazy-load
 * endpoint reads the trace.zip when the Issues tab opens; this
 * shape is sized for the hot path (one cheap Mongo read per run
 * report row). */
export interface IssuesSummary {
  console: {
    /** Total `console.error` events captured in the filter window.
     * Drives the amber pill's count when severe is false. */
    errors: number
    /** Total `console.warn` events captured in the filter window.
     * Folded into the amber pill's count alongside `errors`. */
    warns: number
    /** Total uncaught `pageError` events — the severe console-side
     * signal. Non-zero makes the amber pill flip to red. */
    pageErrors: number
  }
  network: {
    /** Total network errors (4xx + 5xx + requestfailed) captured
     * in the filter window. Drives the indigo pill's count. */
    count: number
    /** Number of HTTP 5xx responses among `count` — the severe
     * network-side signal. Non-zero makes the indigo pill flip to
     * red. Separate from `count` so the row-pill renderer doesn't
     * have to filter the entries to know which color to render. */
    severe: number
  }
}

const TestStepExecutionSchema = new Schema<ITestStepExecution>({
  name: { type: String, required: true },
  category: { type: String, required: true },
  status: {
    type: String,
    enum: ['passed', 'failed', 'skipped'],
    required: true,
  },
  durationMs: { type: Number, required: true, default: 0 },
  startedAt: { type: Date, required: true },
  errorMessage: String,
  parentStepIndex: Number,
}, { _id: false })

const TestExecutionSchema = new Schema<ITestExecution>({
  _id: { type: String, required: true },
  workspaceId: WORKSPACE_ID_FIELD,
  variantId: { type: String, required: true },
  runId: { type: String, required: true },
  testName: { type: String, required: true },
  testFile: String,
  status: {
    type: String,
    enum: TEST_EXECUTION_STATUSES,
    required: true,
  },
  durationMs: { type: Number, required: true, default: 0 },
  errorType: {
    type: String,
    enum: [
      'selector-not-found',
      'timeout',
      'assertion-failure',
      'navigation-error',
      'network-error',
      'unknown',
    ],
  },
  errorMessage: String,
  errorStack: String,
  retryCount: { type: Number, required: true, default: 0 },
  runPass: String,
  // Additive and optional: absent on every result saved before it and on
  // a first row, so no data update and no index change.
  dataRowIndex: Number,
  playwrightReportPath: String,
  attachments: [{
    _id: false,
    name: { type: String, required: true },
    path: { type: String, required: true },
    contentType: { type: String, required: true },
  }],
  steps: [TestStepExecutionSchema],
  // Own copies of a chain (ADR 0041). Additive and optional: absent on a
  // test with no copies, so no data update and no index change.
  copies: {
    type: [new Schema<ITestCopyExecution>({
      copy: String,
      copyFor: String,
      project: { type: String, required: true },
      status: { type: String, enum: TEST_EXECUTION_STATUSES, required: true },
      errorMessage: String,
      attachments: [{
        _id: false,
        name: { type: String, required: true },
        path: { type: String, required: true },
        contentType: { type: String, required: true },
      }],
    }, { _id: false })],
    default: undefined,
  },
  runType: {
    type: String,
    enum: ['discovery', 'replay'],
    required: true,
  },
  // testScriptId. Required when stamped by the reporter (the
  // manifest carries an entry for every test); nullable for backfilled
  // legacy docs the migration couldn't resolve to a single TestScript.
  // `required: false` here, but the reporter never writes a null value:
  // it fails closed if the manifest entry is missing for a test that
  // fired. The triage endpoint treats null as a fall back to
  // `(testFile, testName)` identity.
  testScriptId: { type: String, required: false, default: null },
  // v4 — bumped in lockstep with the reporter's
  // `TEST_EXECUTION_SCHEMA_VERSION` constant (resultsReporter.ts) and
  // the post-Playwright `computeIssuesSummaryForRun` step that
  // populates the field. v4 means "may carry issuesSummary AND was
  // written by issuesSummary-aware code." Pre-v4 docs hydrate with
  // schemaVersion=3 and absent issuesSummary; the renderer treats
  // absence as silence which is correct for legacy runs.
  schemaVersion: { type: Number, required: true, default: 4 },
  // Small aggregate counts populated
  // by the reporter from the test's trace.zip. Optional: when both
  // reporting flags on the template are off (or the trace is missing)
  // the reporter skips the walks and the field stays undefined.
  // Embedded sub-doc; no separate `_id` for the inner object.
  // Full per-event lists for the
  // Issues detail tab. Populated alongside
  // `issuesSummary` by the post-Playwright helper. Empty arrays
  // are valid (signal captured but no events); absence means no
  // capture (legacy / disabled / no trace).
  // `default: undefined` suppresses Mongoose's "array fields
  // hydrate to []" behavior so the absent-vs-empty discipline the
  // B3 helper relies on at the WRITE layer survives the READ layer
  // too. Without it, a legacy doc (or a run the helper short-
  // circuited) would hydrate `consoleLogEntries: []` — which is the
  // shape the Issues detail tab uses for "captured but no events,"
  // a distinct surface from "no capture." Keeping the field
  // genuinely absent on the doc preserves the three-state
  // distinction (absent / empty / populated) end-to-end.
  consoleLogEntries: {
    type: [new Schema({
      kind: { type: String, enum: ['pageError', 'console-error', 'console-warn'], required: true },
      message: { type: String, required: true },
      errorName: { type: String, required: false },
      source: { type: String, required: false },
      relativeMs: { type: Number, required: true },
    }, { _id: false })],
    required: false,
    default: undefined,
  },
  networkLogEntries: {
    type: [new Schema({
      method: { type: String, required: true },
      url: { type: String, required: true },
      status: { type: Number, required: false },
      durationMs: { type: Number, required: false },
      relativeMs: { type: Number, required: true },
      pending: { type: Boolean, required: true },
    }, { _id: false })],
    required: false,
    default: undefined,
  },
  issuesSummary: {
    type: new Schema<IssuesSummary>({
      console: {
        // `errors` is a reserved Mongoose schema pathname (it clashes
        // with the Document.errors property surface); the
        // `suppressReservedKeysWarning` option silences the warning
        // without changing behavior. We keep the field name because
        // `console.errors` reads as natural English in the schema +
        // the renderer, where `console.errorCount` would feel
        // engineering-shaped against the sibling `pageErrors` /
        // `warns` plurals. The clash is cosmetic — Mongoose's own
        // path shadowing only matters at validation time on the
        // top-level doc, not on a sub-schema property.
        type: new Schema({
          errors: { type: Number, required: true, default: 0 },
          warns: { type: Number, required: true, default: 0 },
          pageErrors: { type: Number, required: true, default: 0 },
        }, { _id: false, suppressReservedKeysWarning: true }),
        required: true,
      },
      network: {
        type: new Schema({
          count: { type: Number, required: true, default: 0 },
          severe: { type: Number, required: true, default: 0 },
        }, { _id: false }),
        required: true,
      },
    }, { _id: false }),
    required: false,
  },
  createdAt: { type: Date, default: Date.now, required: true },
})

// ── Indexes ────────────────────────────────────────────────────────
// `WORKSPACE_ID_FIELD` already sets `index: true` for `workspaceId`,
// but the compound indexes below carry the dashboard's actual query
// shapes.

// Main trend query: dashboard pulls last-N runs for a variant within
// a workspace, ordered newest-first.
TestExecutionSchema.index({ workspaceId: 1, variantId: 1, createdAt: -1 })

// Per-run drill-down: clicking into a run shows all tests by name.
// Per-run drill-down + uniqueness guard: enforces "one document per
// `{runId, testFile, testName}`" at the database layer. The reporter
// upserts on this key so retry/replay event firing is safe — the partial
// doc gets overwritten, not duplicated. The file is part of it because two
// spec files can hold tests with one title; each keeps its own result.
// It replaced a unique index on run and name alone. The index sync every
// start runs (`TestExecution.syncIndexes()` in `connectDB`) drops that one,
// since this schema no longer declares it, and every older document
// already fits this wider key.
TestExecutionSchema.index({ runId: 1, testFile: 1, testName: 1 }, { unique: true })

// Per-test history: charting one test's pass/fail trend over time.
TestExecutionSchema.index({ variantId: 1, testName: 1, createdAt: -1 })

// Failure filter: "show failing tests for this variant over the last
// week" — `status` is low cardinality, the `createdAt` tail narrows.
TestExecutionSchema.index({ variantId: 1, status: 1, createdAt: -1 })

// NOTE: intentionally no index on `steps.*` in v1. Step-level queries
// hit the parent test doc first (already covered by the indexes above)
// and iterate the embedded `steps[]` in-process — sub-millisecond for
// any realistic step count given the >200 truncation policy. Add an
// index here only if step-name aggregation becomes a hot path.

export const TestExecution = mongoose.model<ITestExecution>('TestExecution', TestExecutionSchema)
