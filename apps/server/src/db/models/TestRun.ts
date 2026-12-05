import mongoose, { Schema, Document } from 'mongoose'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import type { PipelinePhase } from '@server/types/index.js'
import { TEST_EXECUTION_STATUSES, type TestExecutionStatus } from './executionStatus.js'
import type { CopyRef } from './plannedDataField.js'
import type { RunType } from './TestExecution.js'
import { TEST_CLEANUP_OUTCOMES, TEST_CLEANUP_REASONS, type ITestCleanup, type ITestCleanupWithoutResult } from './testCleanup.js'

export interface ITestStep {
  id: string
  name: string
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped'
  duration?: number
  error?: string
  screenshot?: string
  expected?: string
  actual?: string
}

/** One copy's outcome inside a test's result (ADR 0041): `copy` is the id
 * of the test the copy is for, absent for the shared copy, and the status
 * keeps its detail (timed out, interrupted). */
export interface ITestCopyOutcome extends Partial<CopyRef> {
  status: TestExecutionStatus
  duration: number
  error?: string
}

export interface ITestResult {
  id: string
  runId: string
  category: string
  name: string
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped'
  steps: ITestStep[]
  duration: number
  error?: string
  screenshot?: string
  /** Each copy's outcome, on a test that ran in an own copy of a chain.
   * The result's own status is the aggregate. Absent otherwise. */
  copies?: ITestCopyOutcome[]
  /** How the test's cleanup ended in this run, saved when it ran, so an
   * old run's warning never changes when its tests are planned again. */
  cleanup?: ITestCleanup
}

export type RunPhase = 'planning' | 'generating' | 'executing' | 'healing' | 'analyzing'

/** One data row's report in a run that used every row of its Set: the
 * row, counted from 1, and how many of its tests failed. Row 1's report is
 * the run's own; each later row keeps its own. */
export interface IDataRowReport {
  row: number
  failed: number
}

/**
 * TestRun — top-level record for a single run. Log entries live in the
 * standalone `testRunLogs` collection keyed by `runId`, not as
 * an embedded array on this document. Query them via TestRunLogRepository.
 */
export interface ITestRun extends Document<string> {
  workspaceId: string
  applicationId: string
  variantId: string
  testSuiteId?: string
  templateId: string
  additionalInstructions?: string
  generatedScriptId?: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  results: ITestResult[]
  /** Tests that may have left a record but have no result to show it on:
   * each stopped before it reported. Absent when there are none. */
  cleanupWithoutResult?: ITestCleanupWithoutResult[]
  /** Each data row's report, in a run that used every row of its Set and
   * ran more than one: the rows Detailed test results lets you pick.
   * Absent on every other run, which shows no picker. */
  rowReports?: IDataRowReport[]
  startedAt: Date
  completedAt?: Date
  duration?: number
  /** When the trace-retention sweep deleted this run's heavy trace files.
   * Set once, so the daily sweep processes each aged run exactly
   * once instead of re-listing it forever. Absent → traces not yet pruned
   * (or the run is younger than the window). */
  tracesPrunedAt?: Date
  /** When the daily cleanup deleted every file of this run because it
   * was older than the age limit. Only set on disk storage; on S3 the
   * bucket's expiry rule deletes old runs and nothing stamps them. The
   * file routes read it to answer "deleted" instead of "not found". */
  artifactsDeletedAt?: Date
  summary?: {
    total: number
    passed: number
    failed: number
    skipped: number
    /** Setup steps (sign-in helpers, the run's seed file) that failed.
     * The counts above are tests only; this is how a run whose sign-in
     * failed is still a failed run. Absent when none failed, and on runs
     * saved before it existed, which counted setup steps as tests. */
    setupFailed?: number
    /** Tests the generator was asked for and could not write. They never
     * ran, so they are not in `total`, and they don't make the run fail.
     * Absent when every test was written, and on runs saved before it. */
    generationFailed?: number
  }

  /** Which pipeline phases this run actually ran. Lets the UI tell a
   * "planned/generated but didn't execute" run (Run/Heal off) from a broken
   * one — a non-execution run has no execution summary, so without this the
   * results page can't distinguish the two. Absent on runs created before
   * this field existed (the UI falls back to the execution view). */
  ranPhases?: PipelinePhase[]
  /** What kind of run this is, recorded when it starts: `discovery` when
   * the request named no tests, so it plans and writes them, `replay` when
   * it runs tests that already exist. The same rule, and value, as the
   * analytics records Reports reads, so the Runs list names a run the way
   * Reports counts it. Absent on runs from before it was recorded. */
  runType?: RunType
  /** Test cases the planner produced for this run — shown as
   * "Planned" when the run didn't execute, so the operator sees work was
   * done instead of all-zero execution stats. */
  plannedCount?: number
  /** Test scripts the generator produced for this run — shown as
   * "Generated" on a non-execution run. */
  generatedCount?: number
  /** The normal tests this run's plan saved, prerequisite tests included
   * and setup steps left out (`plannedTestIds`). Saved after planning,
   * before the generator. Absent on a run that didn't plan and on runs
   * from before it existed. */
  testsPlannedIds?: string[]
  /** How many tests `testsPlannedIds` holds. */
  testsPlanned?: number
  /** How many of `testsPlannedIds` the generator wrote a script for in
   * this run. Absent when the generator didn't run. */
  testsWritten?: number

  /** Dedup judge outcome + per-suppression audit record for this run.
   * `escalated`/`suppressed`/`rescued`/`judgeFailures` mirror the
   * planner-phase tallies; `suppressions` carries one entry per dropped
   * test, surfaced read-only in the run-detail "Skipped as duplicates"
   * card. The shape is declared inline (not imported from
   * `domain/testCases/semanticDedup`) so this model stays a leaf — the
   * planner builds it from that module's `SuppressedCase` + counters.
   * Absent on runs with no dedup activity and on older runs. */
  semanticDedup?: {
    escalated: number
    suppressed: number
    rescued: number
    judgeFailures: number
    suppressions: Array<{
      /** Name of the planned test that was dropped. */
      suppressedName: string
      /** Name of the existing (or earlier-in-batch) test it matched. */
      matchedName: string
      score: number
      mode: 'cosine' | 'judge'
      /** The judge's reason — present only when `mode === 'judge'`. */
      rationale?: string
    }>
  }
  /** Plain-language reason a run FAILED to run its tests — a load /
   * compile / runner error, distinct from "tests ran and some failed". Set
   * with `status: 'failed'` so a broken run isn't surfaced as a clean
   * "0 tests" completion. Absent on a normal run. */
  errorReason?: string

  // Checkpoint fields for resume capability
  currentPhase?: RunPhase
  lastTestCaseId?: string
  lastCheckpointAt?: Date

  /** Merge commit SHA on the per-app repo's main branch.
   * Populated on successful run completion; absent for failed/canceled
   * runs. Pure data-layer field — no UI surface in this MVP. */
  commitSha?: string

  // No cost field. A run's cost is saved once, on its `RunMetrics`, and
  // read from there (ADR 0039). Runs saved before that still carry an
  // old `costCents` value; nothing reads it.

  /** Run-level tags — a key→value attribute map. Keys are a
   * small code-defined vocabulary (`release`, `environment`, and
   * `baseline` from Slice 4); values are free-form (e.g.
   * `release: 'v2.3.4'`). This is the authoritative home for run
   * tagging — relocated here from `RunExecutionSummary`,
   * which held a half-built `buildTag`/`environmentTag` pair fed by an
   * env-var hack. CI-triggered runs derive `release` from the request's
   * `buildTag`; the in-app runner and post-hoc editing write here. */
  tags?: Map<string, string>

  /** Usage-accounting idempotency marker. Stamped exactly once, the
   * first time this run's spend + run count is rolled into the org's
   * `OrgUsage` cache at finalize.
   *
   * The accounting step claims this marker atomically — a
   * `findOneAndUpdate` that sets it only when currently absent — and
   * applies the `OrgUsage` increment ONLY when that set was the
   * operation that first stamped it. A re-finalized run (retry,
   * resume, orphan-reaper re-entry) finds the marker already present,
   * loses the claim, and skips the increment, so usage is never
   * double-counted. Absent on every run that has not yet been
   * accounted (in-progress runs, and all older runs). */
  usageAccountedAt?: Date

  /** Per-test file-cell snapshots. At runtime materialization, the orchestrator
   * snapshots the resolved `FileRef`s a test claimed against here so
   * the run can be replayed or audited from its own record even after
   * the source Shared Data Set has been deleted, renamed, or
   * rewritten. Each entry freezes the FileRef shape persisted on the
   * Shared Data Set cell (sha + size + names + MIMEs + scan
   * provenance) plus the (setId, columnId) needed to reconstruct the
   * S3 object key `orgId/sharedSets/<setId>/<columnId>/<sha>`.
   *
   * Shape is a flat array of entries each tagged with its
   * `testCaseId`. Original draft in Slice 4 keyed a `Map` by
   * testCaseId, but: (1) test IDs from `test.info().testId` can
   * contain Mongo path metacharacters (dots from `*.spec.ts`,
   * leading `$`) that would silently misroute a `$set` path; and
   * (2) the `$set` path overwrote prior claims when a single test
   * case claimed from multiple shared sets in one run. The flat
   * array dissolves both: testCaseId is a value field, no path
   * encoding; `$push` with `$each` appends per claim, no overwrite.
   * Concurrent writes to disjoint test-case entries are independent
   * `$push`es and Mongo serializes them safely.
   *
   * Absence is normal — a run that didn't claim any file cell has
   * no entry. Cleared at run-cleanup time alongside the rest of the
   * run's transient state. */
  fileCellSnapshots?: Array<{
    testCaseId: string
    setId: string
    columnId: string
    columnName: string
    file: {
      sha256: string
      size: number
      originalName: string
      detectedMime: string
      uploadedMime: string
      scanResult: 'clean'
      scanProvider: string
      uploadedAt: Date
    }
  }>

  /** Per-run bearer token for the Playwright test subprocess to call
   * back into the backend's `/api/runtime/*` routes.
   *
   * Generated at run creation in `runRepository.create()` via
   * `crypto.randomBytes(32).toString('hex')` — never logged, never
   * exposed through user-facing routes. The orchestrator copies it
   * into the test subprocess env as `OTTOTESTER_RUN_TOKEN`; the
   * `requireRunToken` middleware on `/api/runtime/runs/:runId/...`
   * routes validates incoming bearer tokens against this field via
   * constant-time compare scoped to `:runId`.
   *
   * Lifecycle is the run's lifecycle: token is born when the run row
   * is created, dies (logically) when the run finishes. No explicit
   * rotation — a leaked token from one run only unlocks that run's
   * routes, and only while the run is alive. Absent on legacy rows
   * (additive-only schema change); routes that require it return
   * 401 if missing on the matched run. */
  subprocessToken?: string

  /** Provider-side Check Run / status-check anchor for this run.
   *
   * Stamped at run-start by the Check Run reporter once it has
   * successfully POSTed the initial `in_progress` Check Run to the
   * provider. The terminal PATCH reads this back to know which
   * Check Run to update with the final conclusion; the
   * `check_run.requested_action` webhook branch reads it back to
   * resolve the originating run id from a Check Run id, so an
   * operator's re-run click on the provider UI maps to the
   * right run.
   *
   * Provider-tagged so a future GitLab equivalent (pipeline status)
   * can land alongside without a parallel field. The id is a
   * `number` because GitHub's Check Run ids are numeric — a typed
   * `provider: 'github'` plus `id: number` keeps the discriminated
   * union honest. Absent when the reporter never ran or the
   * initial POST failed; the terminal PATCH and the re-run resolver
   * both treat absence as "no Check Run for this run" and skip. */
  externalCheckRunId?: { provider: 'github'; id: number }

  /** Stable id of the user who triggered this run.
   *
   * The regex-safe Better Auth user `id` (NOT the email) of the
   * principal who started the run — captured once at run creation and
   * persisted at finalize (mirrored onto `RunMetrics.triggeredByUserId`,
   * the durable per-run source a per-user spend recompute rebuilds
   * from in the S4 accounting slice).
   *
   * Deliberately an `id`, not an email: the per-user usage map's key
   * guard is `/^[A-Za-z0-9_-]+$/`, which silently drops the `@`/`.` in
   * an email — the exact bug this field exists to avoid. The email still
   * flows separately as the Langfuse `userId` for trace analytics; this
   * field is the durable, map-safe attribution key.
   *
   * Absent for automated runs with no human trigger (scheduler, CI,
   * pipeline, PAT) — those attribute to a reserved `system` bucket in
   * S4. Additive/optional; no migration. */
  triggeredByUserId?: string

  /** Trigger-path attribution for the run. One of three values:
   *
   *   - `'manual'`                  — spawned from an in-app surface
   *                                    (Run Now button, Editor → Run, the
   *                                    existing `/api/v1/runs` PAT trigger,
   *                                    the scheduler dispatcher). Schema
   *                                    default — every non-explicitly-
   *                                    stamped path lands here.
   *   - `'github_deployment_status'` — spawned from the `deployment_status`
   *                                    webhook (`application/ci/triggerDispatcher`'s
   *                                    rule-fire path).
   *   - `'pipeline'`                — spawned from the public
   *                                    `/api/v1/pipelines/runs` Pipeline
   *                                    Integration endpoint.
   *
   * Provider-neutral by construction — see CLAUDE.md "no vendor names in
   * code". `'pipeline'` is the pull-style invocation pattern, not the
   * customer's specific CI tool (GitHub Actions, GitLab CI, etc.). The
   * `'github_deployment_status'` value names the EVENT TYPE the webhook
   * delivers, which is GitHub-specific today; a future GitLab equivalent
   * would land as a distinct value (e.g. `'gitlab_pipeline_status'`)
   * rather than re-overload this one.
   *
   * Read by the reporting surface to filter / group runs by trigger
   * origin so a customer can answer "which runs came from CI vs. were
   * spawned by an engineer manually?" without cross-referencing
   * `buildMetadata`. Optional in TypeScript because legacy rows (pre-
   * backfill) read back as undefined; the schema default `'manual'`
   * applies to NEW writes only. `backfillTestRunSource` stamps legacy
   * rows on boot so the field is dense in practice. */
  source?: 'manual' | 'github_deployment_status' | 'pipeline'

  /** CI build context the run was triggered from.
   *
   * Stamped at TestRun create time on every path that builds a run from
   * a CI event (rule-fired dispatch, operator-initiated re-run from a
   * Check Run action, v1 API trigger). Carries the provider-agnostic
   * anchor fields the Check Run reporter needs to post — at minimum
   * `commitSha` and `repo`, plus any pull-request attribution
   * (`pullRequestNumber`, `pullRequestUrl`) and re-run provenance
   * (`rerunOf`, `rerunMode`) when applicable.
   *
   * Persisted as `Mixed` because the shape is provider-extensible:
   * GitLab will add a `mrIid` alongside the universal fields without
   * a schema change; future hint metadata can ride here too. The
   * trade-off is that Mongoose does not auto-validate the inner
   * structure — the dispatchers that write this enforce the contract
   * by construction (they only stamp what the `MatchableEvent` /
   * `TriggerInput` produces).
   *
   * Why it has to live on the row, not just in the run-start hook's
   * closure: the operator-initiated re-run path
   * (`dispatchRerunFromCheckRun`) loads the originating run from
   * Mongo and needs the commit SHA + repo to forward to the new run's
   * Check Run reporter. Without persistence, re-runs dispatched from
   * the action button POST no Check Run on the same commit and the
   * customer sees the stale failed Check Run on the PR with no
   * indication anything happened. Absent on legacy rows + in-app /
   * non-CI runs that have no CI anchor; reporters that read this
   * field already gracefully skip when it's absent. */
  buildMetadata?: Record<string, unknown>
}

const TestStepSchema = new Schema<ITestStep>({
  id: { type: String, required: true },
  name: { type: String, required: true },
  status: { type: String, enum: ['pending', 'running', 'passed', 'failed', 'skipped'], default: 'pending' },
  duration: Number,
  error: String,
  screenshot: String,
  expected: String,
  actual: String,
}, { _id: false })

const TestCopyOutcomeSchema = new Schema<ITestCopyOutcome>({
  copy: String,
  copyFor: String,
  status: { type: String, enum: TEST_EXECUTION_STATUSES, required: true },
  duration: { type: Number, default: 0 },
  error: String,
}, { _id: false })

const TestCleanupSchema = new Schema<ITestCleanup>({
  expected: { type: Boolean, required: true },
  outcome: { type: String, enum: TEST_CLEANUP_OUTCOMES },
  unconfirmed: {
    type: [new Schema({
      record: { type: String, required: true },
      reason: { type: String, enum: TEST_CLEANUP_REASONS, required: true },
    }, { _id: false })],
    default: undefined,
  },
}, { _id: false })

const TestResultSchema = new Schema<ITestResult>({
  id: { type: String, required: true },
  runId: { type: String, required: true },
  category: { type: String, required: true },
  name: { type: String, required: true },
  status: { type: String, enum: ['pending', 'running', 'passed', 'failed', 'skipped'], default: 'pending' },
  steps: [TestStepSchema],
  duration: { type: Number, default: 0 },
  error: String,
  screenshot: String,
  // Own copies of a chain (ADR 0041). Additive and optional, so no data
  // update; `default: undefined` keeps it off tests with no copies.
  copies: { type: [TestCopyOutcomeSchema], default: undefined },
  // A test's cleanup of what it created. Additive and optional, so no
  // data update; absent on a test that planned no cleanup.
  cleanup: { type: TestCleanupSchema, default: undefined },
}, { _id: false })

const TestRunSchema = new Schema<ITestRun>({
  _id: { type: String }, // UUID provided by caller, not auto-generated ObjectId
  workspaceId: WORKSPACE_ID_FIELD,
  applicationId: { type: String, required: true, index: true },
  variantId: { type: String, required: true, index: true },
  testSuiteId: String,
  templateId: { type: String, required: true },
  additionalInstructions: String,
  generatedScriptId: String,
  status: { type: String, enum: ['pending', 'running', 'completed', 'failed', 'cancelled'], default: 'pending' },
  results: [TestResultSchema],
  // Tests that left cleanup evidence but no result. Additive and optional.
  cleanupWithoutResult: {
    type: [new Schema({ test: { type: String, required: true }, records: { type: [String], default: [] } }, { _id: false })],
    default: undefined,
  },
  // Each data row's report. Additive and optional, like the list above.
  rowReports: {
    type: [new Schema({ row: { type: Number, required: true }, failed: { type: Number, required: true } }, { _id: false })],
    default: undefined,
  },
  startedAt: { type: Date, default: Date.now },
  completedAt: Date,
  duration: Number,
  // Trace-retention sweep marker; see the interface doc.
  tracesPrunedAt: { type: Date },
  // Whole-run cleanup marker (disk storage); see the interface doc.
  artifactsDeletedAt: { type: Date },
  summary: {
    total: Number,
    passed: Number,
    failed: Number,
    skipped: Number,
    // Additive: absent on runs saved before it, read as 0.
    setupFailed: Number,
    // Additive, like setupFailed: absent reads as 0.
    generationFailed: Number,
  },

  // Which phases ran + how many tests were planned/generated, so a
  // non-execution run (Run/Heal off) can show what it produced instead of
  // all-zero execution stats. Additive/optional; no migration.
  ranPhases: { type: [String] },
  // What kind of run, stamped with ranPhases. Additive/optional; no
  // migration: an older run reads as neither.
  runType: { type: String, enum: ['discovery', 'replay'] satisfies RunType[] },
  plannedCount: Number,
  generatedCount: Number,
  // The planned tests and how many of them got a script, for "N of M
  // written" on the run's analytics. Additive/optional; no migration.
  testsPlannedIds: { type: [String], default: undefined },
  testsPlanned: Number,
  testsWritten: Number,
  // Dedup judge outcome + suppression audit record. Mixed: a
  // structured blob written once by the orchestrator from the planner's
  // return and read wholesale by the run-detail card (same choice as
  // `pendingDiff` — an operator-facing payload, not a per-field query).
  semanticDedup: { type: Schema.Types.Mixed },
  // Why a run failed to RUN its tests (load/compile/runner error),
  // distinct from "ran with failures". Set with status 'failed'.
  errorReason: String,

  // Checkpoint fields for resume capability
  currentPhase: {
    type: String,
    enum: ['planning', 'generating', 'executing', 'healing', 'analyzing'],
  },
  lastTestCaseId: String,
  lastCheckpointAt: Date,

  // Per-app git repo merge commit SHA.
  commitSha: String,

  // Run-level tag map. Key→value attributes; see the interface
  // doc. `of: String` constrains values to strings.
  tags: { type: Map, of: String },

  // Usage-accounting idempotency marker. No default — absence
  // means "not yet accounted." The accounting step's atomic claim
  // (findOneAndUpdate filtering on `usageAccountedAt: { $exists:
  // false }`) relies on the field being genuinely absent, not a
  // sentinel value.
  usageAccountedAt: { type: Date },

  // Per-test file-cell snapshots. Flat array of entries each tagged with
  // `testCaseId` and `setId` so $push appends per claim without the
  // path-encoding and overwrite hazards a Map keyed by testCaseId
  // had (see field doc in IRunDocument). `Schema.Types.Mixed` rather
  // than a typed sub-schema because the snapshot's inner shape
  // mirrors FileRef in TestData.ts — referencing that schema would
  // create a cross-model import for shape that's intentionally
  // frozen at run time (a future FileRef field addition must NOT
  // silently alter the snapshot shape on legacy run docs).
  fileCellSnapshots: { type: [Schema.Types.Mixed], default: undefined },

  // Per-run bearer token for the test subprocess.
  // Stored in clear text — it's a short-lived secret scoped to the
  // run. Secret-by-default: `select: false` excludes the field from
  // every read that doesn't ask for it explicitly. `findRunForSubprocessAuth`
  // + `findRunForSubprocessTokenInjection` opt back in via an
  // explicit `.select('subprocessToken')`. The `toJSON` / `toObject`
  // transforms below are the defense-in-depth seam — even if a route
  // somehow obtains a doc with the field populated, serializing it
  // strips the token so it cannot reach the wire.
  subprocessToken: { type: String, select: false },

  // Provider-side Check Run anchor. Nested
  // doc with two required fields; `_id: false` keeps Mongoose from
  // sprinkling a sub-doc ObjectId we don't need. Absence is normal
  // — every run that didn't post a Check Run leaves this unset.
  // Enum-bounded `provider` so a typo at the call site is a schema
  // validation error rather than silent drift; the only currently
  // supported provider is `github`.
  externalCheckRunId: {
    type: new Schema(
      {
        provider: { type: String, enum: ['github'], required: true },
        id: { type: Number, required: true },
      },
      { _id: false },
    ),
    default: undefined,
  },

  // Stable id of the triggering user. Optional String, no
  // default — genuinely absent on automated runs (scheduler / CI /
  // pipeline / PAT) so S4 can bucket those under `system`. Holds the
  // regex-safe Better Auth user id, never an email (see the interface
  // doc for why an email in this slot would be silently dropped).
  // Additive; no migration.
  triggeredByUserId: { type: String },

  // Trigger-path attribution. Enum-bounded so a typo at a call
  // site fails Mongoose validation rather than silently writing a stray
  // string the reporting filters can't recognize. Default `'manual'`
  // covers every spawn path that doesn't explicitly stamp something
  // else — the new public Pipeline Integration endpoint stamps
  // `'pipeline'`; the deployment_status webhook stamps
  // `'github_deployment_status'`; everything else (in-app, scheduler,
  // existing v1 trigger) takes the default. See the field doc on
  // `ITestRun.source` for the value vocabulary rationale.
  source: {
    type: String,
    enum: ['manual', 'github_deployment_status', 'pipeline'],
    default: 'manual',
  },

  // CI build context.
  // `Mixed` rather than a typed sub-schema because the inner shape
  // is provider-extensible (GitHub stamps `repo` + `commitSha` +
  // `pullRequestNumber`; a future GitLab equivalent will stamp
  // `mrIid`; re-runs stamp `rerunOf` + `rerunMode` on top). The
  // dispatchers that write this enforce field semantics by
  // construction. `default: undefined` keeps the field genuinely
  // absent on legacy rows / non-CI runs so reporters that gate on
  // presence read it as "no CI anchor" cleanly.
  buildMetadata: { type: Schema.Types.Mixed, default: undefined },
}, {
  // Strip `subprocessToken` from every JSON / object serialization.
  // Pairs with `select: false` above; together they enforce the
  // secret at two layers (query projection + serialization), per
  // the "defense-in-depth uses layered seams" rule. A `delete` is
  // safe — Mongoose passes a plain object to the transform, not the
  // live document, so this doesn't mutate state.
  toJSON: {
    transform(_doc, ret) {
      delete (ret as { subprocessToken?: string }).subprocessToken
      return ret
    },
  },
  toObject: {
    transform(_doc, ret) {
      delete (ret as { subprocessToken?: string }).subprocessToken
      return ret
    },
  },
})

// Tag-scoped lookups — "runs for variant X tagged release Y".
// Sparse-friendly: the variantId prefix still indexes when `tags.release`
// is absent. Direct replacement for the retired
// `RunExecutionSummary { variantId, buildTag, createdAt }` index.
TestRunSchema.index({ variantId: 1, 'tags.release': 1 })

// Variant-scoped recent-runs lookups, newest-first — the comparison
// engine's `date` axis ("runs for variant X started in a window"), and
// `findRecentRunIdsForVariant`'s grace-window query.
TestRunSchema.index({ variantId: 1, startedAt: -1 })

// Trace-retention sweep — the daily job seeks runs not yet pruned
// (`tracesPrunedAt` absent) whose `startedAt` is past the window. Leading
// with `tracesPrunedAt` lets the planner sit in the absent/null bucket
// (a standard index stores a missing field as null) and range-scan
// `startedAt` within it, so the daily query stays bounded to unpruned
// runs instead of scanning every aged run forever. (`completedAt` is the
// remaining residual filter.) Without this the sweep is a full collection
// scan once a day on a collection that only grows.
TestRunSchema.index({ tracesPrunedAt: 1, startedAt: 1 })

// Whole-run cleanup on disk storage — the same shape as the trace index
// above, for the pass that deletes runs past the age limit and stamps
// `artifactsDeletedAt`. Keeps that daily query bounded to runs not yet
// deleted instead of scanning every old run forever.
TestRunSchema.index({ artifactsDeletedAt: 1, startedAt: 1 })

export const TestRun = mongoose.model<ITestRun>('TestRun', TestRunSchema)
