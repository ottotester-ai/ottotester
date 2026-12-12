// Shared types between frontend and backend

import type { TestCategoryName } from '@server/db/models/TestPlan.js'
import type { TestExecutionStatus } from '@server/db/models/TestExecution.js'
import type { CopyRef } from '@server/db/models/plannedDataField.js'
import type { ITestCleanup, ITestCleanupWithoutResult } from '@server/db/models/testCleanup.js'
import type { IDataRowReport } from '@server/db/models/TestRun.js'
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'
import type { RunLogWords } from '@ottotester/shared-types'

export type VariantStatus = 'production' | 'staging' | 'testing' | 'training' | 'development' | 'custom'
export type FieldType = 'text' | 'email' | 'number' | 'select' | 'toggle' | 'date' | 'textarea'
export type TestStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped'

/** Per-variant browser-context overrides; same shape as IVariantBrowser
 * in the Mongo model. Defaults from configGenerator apply when absent. */
export interface VariantBrowser {
  timezone?: string
  locale?: string
  viewportWidth?: number
  viewportHeight?: number
  /** Milliseconds Playwright pauses between actions.
   * Same as IVariantBrowser.slowMotionMs in the Mongo model. */
  slowMotionMs?: number
}

export interface Variant {
  id: string
  name: string
  baseUrl: string
  status: VariantStatus
  pathPrefix?: string
  browser?: VariantBrowser
}

export interface BusinessObjectField {
  id: string
  name: string
  type: FieldType
  required: boolean
  options?: string[]
  placeholder?: string
}

// `TestCategory` (object of boolean toggles, the per-template input
// filter) was removed. The Agent Prompt is now the
// sole user-authored steering channel. Per-test output categorization
// still exists as `TestCategoryName` (string union from
// `db/models/TestPlan.ts`); see `TestResult.category` below.

export type PipelinePhase = 'plan' | 'generate' | 'execute' | 'heal'
export type ResumePhase = PipelinePhase

/** Feature-stability expectation — drives healer aggressiveness.
 * 'established' = baseline aggressive repair; 'volatile' = conservative
 * because a failure may be a genuine product behavior change. */
export type StabilityExpectation = 'established' | 'volatile'

export interface TestRunRequest {
  id: string
  applicationId: string
  targetUrl: string
  variant: Variant
  objectName: string
  fields: BusinessObjectField[]
  relativePath: string
  selectorHints?: {
    listSelector?: string
    createButton?: string
    formContainer?: string
    searchInput?: string
  }
  aiInstructions?: string
  additionalInstructions?: string
  /** Candidate tests the user explicitly picked. Materialized
   * into linked TestCases by the planner phase before it generates;
   * `candidateTestId` is copied from the UUID, never name-matched.
   * Transient (not persisted on the TestRun) — sourced from the
   * generation template's `pickedCandidateIds` by `buildRunRequest`.
   * Empty/absent → no materialization (today's behavior). */
  pickedCandidateIds?: string[]
  /** Test Data Sets the tester picked on the Create Tests template, already
   * checked by `buildRunRequest`: each one exists and belongs to this run's
   * variant. The planner shows them and may choose one per test; the
   * generator explores with the chosen Set's first row. Transient, like the
   * picks above. Empty/absent: each test gets a Set OttoTester makes. */
  testDataSetIds?: string[]
  maxTestCases?: number
  testCaseIds?: string[] // For non-AI runs: execute these specific test cases
  phases?: PipelinePhase[]
  captureTrace?: 'off' | 'on-failure' | 'always'
  /** Playwright screenshot capture. Paralleling
   * captureTrace. Undefined here is the legacy-caller case;
   * `mapCaptureSettings` then emits Playwright's `'only-on-failure'`
   * (the historical default the generator was hardcoding), so the
   * runtime behavior is unchanged for callers that don't set the field. */
  captureScreenshot?: 'off' | 'on-failure' | 'always'
  /** When a test's video is kept, paralleling captureTrace. Undefined
   * keeps failures only, as before the setting existed. Sign-in and
   * data-setup steps keep theirs whatever this says. */
  captureVideo?: 'off' | 'on-failure' | 'always'

  /**
   * Resume mode: process incomplete work from previous runs.
   * When true:
   * - maxTestCases can be 0 (no new test cases)
   * - targetUrl is optional (uses variant's URL)
   * - Skips planning if maxTestCases=0
   */
  resumeMode?: boolean

  /**
   * Limit which phases to resume.
   * If omitted, resumes all phases with incomplete work.
   */
  resumePhases?: ResumePhase[]

  /**
   * Limit the resume to these test cases. Omitted or empty
   * means every incomplete test case for the variant, which is what a
   * scheduled resume wants.
   *
   * Set by "Write this test", so the button writes the test on screen. A
   * resume otherwise takes the oldest incomplete case within the cap, so
   * without this the button would write a different test and nothing would
   * say so.
   */
  resumeTestCaseIds?: string[]

  /**
   * Log verbosity level for activity log.
   * - 'info': High-level progress (default)
   * - 'debug': + Per-iteration tool calls
   * - 'trace': + Full tool arguments and results
   */
  logLevel?: 'info' | 'debug' | 'trace'

  /** Test data substitution mode for execution */
  testDataMode?: 'off' | 'single-row' | 'all-rows'

  /** When true, the planner derives each fill field's distinct
   * VALID input classes and provisioning seeds one Test Data row per
   * class. Sourced from the discovery template's "Add input variations"
   * toggle. Default off (single seed row, unchanged behavior). */
  addInputVariations?: boolean

  /** The Create Tests template's "Automatically plan prerequisite tests"
   * (ADR 0041). On, the planner plans prerequisite tests and gets twice the
   * steps; off, it plans none and gets per-test steps times tests asked
   * for. Set by `buildRunRequest` on every run: from the template on a
   * Create Tests run, where a template saved without it reads as on, and
   * false on a replay or resume, which never plan. */
  planPrerequisiteTests: boolean
  /** The Create Tests template's "Automatically replace weak checks". Off,
   * a weak check the person typed in the request is kept as written and
   * saved with `requested: true`; on, the planner may replace it. True only
   * when the template holds a real `true`; false on a replay or resume,
   * which never plan. */
  replaceWeakChecks: boolean

  /** Run-health reporting flags. Sourced from the driving
   * RunTemplate. When either is on, the run captures console / network
   * errors for EVERY test (pass or fail) — which forces full Playwright
   * traces and gates the post-run issues-summary computation. Opt-in
   * (default off) because trace retention for every test costs storage. */
  reportConsoleErrors?: boolean
  reportNetworkErrors?: boolean

  /** Skip healer even when failures exist (replay templates set this to false) */
  healOnFailure?: boolean

  /** Central "no billable LLM" flag for an exhausted org's replay.
   * Stamped by run admission when a REPLAY is admitted for an org
   * that is out of AI credits: replay is free, so it isn't refused, but
   * it must incur ZERO billable LLM spend. Every LLM-capable replay
   * branch checks this and opts out — the residual-hint extractor and the
   * generator-hint-adoption auditor gate on it directly, hint retrieval
   * checks it defensively, and the healer is additionally suppressed by
   * admission forcing `healOnFailure = false` (the two heal gates read
   * that field). Structural by design: a NEW LLM branch added later must
   * check this flag to stay billable-free, so it can't silently bypass
   * the exhausted-credit rule. Undefined / false = normal (today's
   * behavior); only set true, never persisted on the TestRun. */
  billableLlmDisabled?: boolean

  /** Per-assertion polling timeout in ms. Sourced from the
   * active template's `assertionTimeout` (Replay or Discover) and
   * threaded into the generated `playwright.config.ts` as
   * `expect: { timeout: <ms> }`. Distinct from the test-level
   * `BrowserConfig.timeout` (carried separately on the
   * `browserConfig` arg): that one is the whole-test budget; this
   * is the per-`await expect(...)` polling budget. Undefined =>
   * the config generator omits the `expect` block entirely and
   * Playwright's own built-in default (5000 ms) applies — same
   * runtime behavior as before this setting existed. */
  assertionTimeout?: number

  /** Pause in ms inserted after each test. Sourced from the
   * driving template (any kind) and applied by `runPlaywright`, which
   * injects a per-test `afterEach` delay into the run dir's specs and
   * extends the subprocess timeout by the pacing budget. Paces
   * back-to-back specs so a rate-limited app under test isn't
   * overwhelmed — the between-tests companion to the per-action
   * `slowMotionMs` below. Undefined / 0 => no pause. */
  interTestDelayMs?: number

  /** Per-action slow-motion in ms — Playwright's slowMo. A
   * template setting: `resolveSlowMotionMs` returns the template value when
   * > 0, else none. 0 / undefined => no slow-motion. (A variant's stored
   * value was once a transitional fallback; dropped so a template's 0
   * reliably means none.) */
  slowMotionMs?: number

  /** Feature-stability expectation from the Test Authoring Template's
   * "Feature Status" field. Threaded into the healer system
   * prompt — 'volatile' biases toward conservative heals. Missing =>
   * treated as 'established' (baseline aggressive healing). */
  stabilityExpectation?: StabilityExpectation

  /** Create issue in configured repo when replay tests fail */
  createIssueOnFailure?: boolean

  /**
   * Per-run model + temperature overrides for individual agents.
   * Highest-priority layer in the resolution chain (see
   * `application/agents/resolveAgentConfig.ts`). Omitting an agent — or
   * the whole `agentConfig` object — falls back to per-agent env vars
   * (`<AGENT>_MODEL` / `<AGENT>_TEMPERATURE`), then to global env
   * (`DEFAULT_MODEL` / `LLM_TEMPERATURE`).
   *
   * Each field is optional independently: setting only `model` keeps
   * the temperature on its env-driven default, and vice versa. The
   * model string accepts the same `provider:model` shape as the env
   * vars — see `infrastructure/llm/parseModelSpec` for the parser
   * rules.
   *
   * Use case: A/B testing different model/temperature combos per agent
   * at runtime without restarting the server or branching the
   * codebase.
   */
  agentConfig?: {
    planner?:   { model?: string; temperature?: number }
    generator?: { model?: string; temperature?: number }
    healer?:    { model?: string; temperature?: number }
    extractor?: { model?: string; temperature?: number }
    scanner?:   { model?: string; temperature?: number }
    auditor?:   { model?: string; temperature?: number }
    // The proposer runs out-of-band (outbox dispatcher, not inside
    // a TestRunRequest) so this per-run override is unreachable in
    // practice — kept on the type so `resolveAgentConfig('proposer',
    // ...)` typechecks against the same `request.agentConfig` shape
    // every other agent uses. A future use case that wants to
    // override the proposer mid-run could lift the proposer call
    // into the run lifecycle; the type already supports it.
    proposer?:  { model?: string; temperature?: number }
    // The refiner, like the proposer, runs out-of-band (inside
    // `proposeCandidates`, not a TestRunRequest), so this per-run
    // override is unreachable in practice — kept on the type so
    // `resolveAgentConfig('refiner', ...)` typechecks against the same
    // `request.agentConfig` shape every other agent uses.
    refiner?:   { model?: string; temperature?: number }
    // The Deduper (dedup judge) fires during the planner phase of a run, so
    // unlike the proposer/refiner this per-run override IS reachable — the
    // planner resolves `dedupJudge`'s config and passes it to the judge.
    dedupJudge?: { model?: string; temperature?: number }
  }

  /**
   * Optional run-level tags. The orchestrator maps `buildTag` →
   * `TestRun.tags.release` and `environmentTag` → `TestRun.tags.environment`;
   * `TestRun.tags` is the authoritative tag store.
   * These remain the named input fields on this request (the
   * `/api/v1/runs` CI contract, per ADR 0015); the run-tag map is the
   * internal representation the dashboard and comparison engine read.
   *
   * Free-form strings — no enum or validation in v1. Callers are
   * expected to keep them stable (e.g. `'v2.3.4'`, `'staging'`).
   */
  buildTag?: string
  environmentTag?: string
}

export interface TestStep {
  id: string
  name: string
  status: TestStatus
  duration?: number
  error?: string
  screenshot?: string
  expected?: string
  actual?: string
}

/** One copy's outcome inside a test's result (ADR 0041). `copy` is absent
 * for the shared copy. The status keeps its detail; the test's own status
 * is the aggregate (see `infrastructure/playwright/copyOutcomes.ts`). */
export interface TestCopyOutcome extends Partial<CopyRef> {
  /** The copy's project's place, for the order rule. Not saved. */
  order?: number
  status: TestExecutionStatus
  duration: number
  error?: string
  /** This copy's own steps and failure screenshot, so the copy that speaks
   * for the test supplies its evidence with its error. Not saved: the
   * test's own steps and screenshot are the representative's. */
  steps?: TestStep[]
  screenshot?: string
  /** A copy that never started, recorded at the end of its pass with a
   * plain reason. The skip records may replace it with one naming the
   * test that failed. Not saved. */
  notStarted?: boolean
}

export interface TestResult extends Partial<CopyRef> {
  id: string
  runId: string
  // `TestCategoryName` (string union from db/models/TestPlan.ts) is
  // the canonical per-test output-categorization type. Replaced
  // `keyof TestCategory` when the input-side `TestCategory` filter
  // was removed. This is a deliberate type
  // BROADENING: `keyof TestCategory` covered 5 names (crud / search /
  // accessibility / readability / performance); `TestCategoryName`
  // adds 'navigation' and 'ui' on top of those. The broader union
  // aligns this type with what the planner + TestCase already use to
  // tag individual cases, eliminating the prior asymmetry.
  category: TestCategoryName
  name: string
  status: TestStatus
  steps: TestStep[]
  duration: number
  error?: string
  screenshot?: string
  /** Absolute spec file Playwright ran for this result. Carried so the
   * live run feed can tell a sign-in helper (a spec under `_fixtures/`) from an
   * ordinary test. Absent on results produced before this field existed. */
  file?: string
  /** True for a sign-in helper or the run's own seed step, decided from
   * `file` against the run's folder when the result arrives. The summary
   * leaves these out of its test counts. Absent for a test. */
  setupStep?: boolean
  /** True when Playwright reported this result's status as `timedOut`.
   * The `status` field collapses that into `failed`; this preserves the
   * distinction so a sign-in-helper timeout can get a clearer live-feed line. */
  timedOut?: boolean
  /** The title of the script's own `test.step` that failed, as the
   * reporter sent it, for the run log's line naming the plan step. Not
   * saved. Absent when it passed or failed outside such a step. */
  failedStep?: string
  /** The kind of failure, read from the error by `categorizeFailure`, so
   * the run log can say what happened in fixed words, never the error's
   * own. Not saved. Absent when it passed. */
  failureKind?: ErrorType
  /** How a recorded sign-in route turned out, when the fixture spec replayed
   * one and it failed to reach the form. Read from the run-result
   * attachment by the post-processor; the executing handler uses it to mark
   * the recording stale. Absent on the overwhelming majority of results (any
   * test that did not replay a recording, or whose recording reached the
   * form). Carried on the result rather than in a side channel because a
   * recording can fail on a run the test still passes. */
  signInRouteDisposition?: SignInRouteDisposition
  /** True when Playwright reported this result as `interrupted`, which
   * `status` reads as failed. Kept so a copy's outcome can say so. */
  interrupted?: boolean
  /** As it arrives from an own copy of a chain (ADR 0041), its project's
   * place in the run's project list, beside `copy` and `copyFor`. Absent
   * for the shared run. Merged into its test's `copies`. */
  order?: number
  /** Each copy's latest outcome, on a test that ran in an own copy of a
   * chain, in project order. Its status, duration, error, steps and
   * screenshot are then the representative copy's. Absent for a test with
   * no copies. */
  copies?: TestCopyOutcome[]
  /** A copy that never started, as it arrives (see `TestCopyOutcome`). */
  notStarted?: boolean
  /** How the test's cleanup of what it created ended, kept by the run
   * across passes (`RunCleanups`). Absent on a test that planned no
   * cleanup and reported none. */
  cleanup?: ITestCleanup
}

/**
 * Agent attributed to a log entry. Stamped server-side at the single
 * log-append choke point (`orchestrator.log`). Most tags derive
 * automatically from the run's current `progress.phase` via
 * `phaseToAgent`; `auditor` and `rag` are the exceptions — they run
 * *inside* another phase and so are stamped via an explicit override
 * that a `log()` call passes. `extractor` is the runtime name of the
 * hint-*extraction* agent; the frontend maps it to the "Analyzer"
 * display label. `rag` is the hint-*retrieval* side — the two halves
 * of the hint lifecycle (Analyzer writes hints, RAG reads them).
 * `auditor` is the quality judge that grades planner / generator /
 * healer output. `system` covers preparing / healed / setup entries
 * that aren't attributable to a specific agent.
 */
export type LogAgent =
  | 'planner'
  | 'generator'
  | 'executor'
  | 'healer'
  | 'extractor'
  | 'auditor'
  | 'rag'
  | 'system'

export interface TestLog {
  timestamp: Date
  level: 'info' | 'warn' | 'error' | 'debug'
  message: string
  /** Free-form thinking payload (agent reasoning + action list),
   * surfaced by the Activity Log's expand-on-demand panel. */
  details?: string
  /** Agent that emitted this entry, stamped from the run phase. */
  agent?: LogAgent
  /** LLM model spec (`provider:model`) the row pertains to, when
   * applicable — set on the per-phase "Using <model>" lines.
   * Field name mirrors `TokenTracker.modelSpec` and avoids the
   * Mongoose `Document.model` collision on the persisted row. */
  modelSpec?: string
  /** The line's stage and result words, and the test and step it names,
   * when it carries them (`logRunLine`). */
  words?: RunLogWords
}

export type TestRunPhase = 'planning' | 'generating' | 'executing' | 'processing' | 'preparing' | 'healing' | 'verifying' | 'healed'

/**
 * Map a run phase to the agent that owns it — the single source of
 * truth for stamping `TestLog.agent` at the log-append choke point
 * (`orchestrator.log`). `verifying` is the healer re-running its own
 * fixes, so it folds into `healer`. `processing` is hint extraction,
 * whose runtime agent name is `extractor` (the Activity Log maps that
 * to the "Analyzer" display label). `preparing`, `healed`, and an
 * absent phase have no specific agent → `system`.
 */
export function phaseToAgent(phase: TestRunPhase | undefined): LogAgent {
  switch (phase) {
    case 'planning':
      return 'planner'
    case 'generating':
      return 'generator'
    case 'executing':
      return 'executor'
    case 'healing':
    case 'verifying':
      return 'healer'
    case 'processing':
      return 'extractor'
    default:
      return 'system'
  }
}

/**
 * Resolve the agent tag for a log entry. `phaseToAgent(phase)`
 * is the automatic default; `agentOverride` wins when a caller stamps
 * it explicitly. The override exists for the two agents that run
 * *inside* another phase and so cannot be expressed by the coarse
 * `progress.phase` alone — the `auditor` (runs inside planning +
 * generation + healing) and `rag` hint retrieval (runs inside agent
 * phases). The single resolution rule, extracted from `orchestrator.log`
 * so it is directly unit-testable.
 */
export function resolveLogAgent(
  agentOverride: LogAgent | undefined,
  phase: TestRunPhase | undefined,
): LogAgent {
  return agentOverride ?? phaseToAgent(phase)
}

/** The one test a run is working on right now, for the live run card.
 * Live progress only, never saved: a run that is not in memory is not
 * working on anything. `position` counts within the step's own list
 * (the tests being written, run, fixed, or re-run to check a fix), not
 * the whole run, because fix rounds repeat over what is still failing. */
export interface CurrentTest {
  name: string
  position: number
  total: number
  activity: 'writing' | 'running' | 'fixing' | 'checking'
}

export interface TestRunProgress {
  runId: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  phase?: TestRunPhase
  currentTest?: CurrentTest
  progress: number
  results: TestResult[]
  logs: TestLog[]
  /** Set only on a live message: the number of the first line in `logs`,
   * counted from 0 over the run's whole log. A live message carries only
   * the lines that socket hasn't had yet (`liveProgressFrom`). Absent from
   * a progress read whole, whose `logs` start at line 0. */
  logsFrom?: number
  summary?: {
    total: number
    passed: number
    failed: number
    skipped: number
    /** Test cases the generator failed to produce a spec file for —
     * silent done-without-file or hard generation error. Counted
     * separately from `failed` (which counts spec-file pass/fail from
     * Playwright execution) so users see planned test cases that were
     * lost upstream. Optional for back-compat with run summaries
     * created before this counter existed. */
    generationFailed?: number
    /** Setup steps (sign-in helpers, the run's seed file) that failed.
     * Setup steps are left out of the counts above, so a run whose
     * sign-in failed reads 0 failed without this. Present only when
     * above 0; `runSummaryHasFailure` reads it beside `failed`. */
    setupFailed?: number
  }
  /** Total LLM cost for this run in integer cents. Not a saved
   * field: once the run has finished it is the figure on the run's
   * `RunMetrics`, the one record that owns a run's cost (ADR 0039); before
   * that, an in-progress figure from the same calculation. Read by
   * internal tooling (the eval harness, admin dashboards) off
   * `GET /api/runs/:runId` — but ONLY for superadmin callers: it is stripped
   * from the customer-facing channels (the live WS stream and the polled
   * GET response for workspace members) via `toCustomerRunProgress`, since
   * customers see AI credits, never a raw cent cost. Never surface
   * this number in a customer-visible string. */
  costCents?: number
  /** Which pipeline phases this run ran. Drives the adaptive run
   * summary: a run that didn't `execute` shows Planned/Generated counts
   * instead of the all-zero execution tiles, on both the live run view and
   * the results page. Absent on runs created before this field existed. */
  ranPhases?: PipelinePhase[]
  /** Test cases the planner produced — shown as "Planned" when the
   * run didn't execute. */
  plannedCount?: number
  /** Test scripts the generator produced — shown as "Generated". */
  generatedCount?: number
  /** Plain-language reason a run FAILED to run its tests — a load /
   * compile / runner error, distinct from "tests ran and some failed". Set
   * only when `status === 'failed'` for an infrastructure failure; surfaced on
   * the run so a broken run isn't reported as a clean "0 tests". */
  errorReason?: string
  /** Tests that may have left a record but have no result to show it on:
   * each stopped before it reported. Counted and named in the line under
   * the run's numbers. Absent when there are none. */
  cleanupWithoutResult?: ITestCleanupWithoutResult[]
  /** Each data row's report, in a run that used every row of its Set and
   * ran more than one. Saved on the run too. Absent otherwise. */
  rowReports?: IDataRowReport[]
}


/**
 * One recorded action on the way to a sign-in provider.
 *
 * A closed set on purpose. These shapes are what a captured sign-in path may
 * contain, and nothing else — no `fill`, no free-form code, no arguments that
 * could carry a credential. See `signInStepParser` for why the allowlist is
 * the enforcement mechanism rather than a review rule.
 *
 * Lives in `types/` because both the MCP-result parser (infrastructure) and
 * the persisted fixture plan (db model) need it, and neither should import
 * the other.
 */
export type RecordedSignInStep = {
  action: 'click'
  locator:
    | { type: 'role'; role: string; name: string; exact?: boolean }
    | { type: 'text'; text: string; exact?: boolean }
}

/**
 * How OttoTester actually reached the sign-in provider, captured during
 * planning so a later run can repeat it instead of navigating to an address
 * someone had to work out by hand.
 */
export interface RecordedSignInNavigation {
  /**
   * Immutable identity for THIS capture.
   *
   * A replay that fails reports back so the recording can be marked stale,
   * and that write must apply only to the recording that actually failed:
   *
   *     run A starts with v1 → a planning run captures v2
   *     → run A reports v1 failed → a naive setter marks v2 stale
   *
   * `capturedAt` cannot carry that — timestamps truncate, two captures can
   * land in the same resolution, and migrations rewrite them. An id makes the
   * conditional update exact and duplicate reports from parallel tests
   * harmless.
   */
  recordingId: string
  /** The application page the first recorded action ran on. */
  startUrl: string
  /** Ordered actions, replayed from `startUrl`. */
  steps: RecordedSignInStep[]
  /** The curated provider this was captured for. A recording is not replayed
   * when the detected provider no longer matches — the path to Okta is not
   * the path to Login.gov. */
  providerKey: string
  capturedAt: Date
  /** The app page a successful sign-in landed on once authenticated, origin+
   * path only. Positive evidence for the session-reuse check: a live
   * session stays on it, a stale one is bounced to sign-in. Stamped by the
   * sign-in resolver on a green curated sign-in; absent on older recordings and
   * on any whose sign-in was never observed to land. */
  landingUrl?: string
  /** Bumped when the recorded shape changes, so an old recording can be
   * ignored rather than misread. */
  schemaVersion: number
  /** Set when a replay failed. Skipped while stale; cleared on re-capture.
   * Kept rather than deleted so the failure stays visible for diagnosis. */
  staleAt?: Date
}

/**
 * How one recorded sign-in route turned out when a run replayed it.
 *
 * A recorded route can fail without failing the whole test — a lower-priority
 * route may still sign in. So the outcome cannot ride on the test's pass/fail;
 * it is attached to the run result as its own record and read back by the
 * server, which decides whether to mark the recording stale.
 *
 * The three outcomes need three different server responses:
 *   - `recording-invalid` — the recorded steps ran but no longer lead to the
 *     sign-in form, so the recording is wrong. Mark it stale.
 *   - `operational` — a transient failure (a page never loaded). The recording
 *     may still be fine, so mark nothing.
 *   - `environment-lost` — the browser or its context crashed. Nothing was
 *     learned about the recording; the chain aborts and marks nothing.
 *
 * The write is keyed on `recordingId` so a late report cannot condemn a
 * recording that has since been re-captured.
 */
export interface SignInRouteDisposition {
  /** The role whose sign-in this route belonged to (e.g. "Applicant"). */
  role: string
  /** The exact recording that was attempted, so the stale write is a
   * compare-and-set against the currently stored one. */
  recordingId: string
  disposition: 'recording-invalid' | 'operational' | 'environment-lost'
  /** Which recorded step failed, when a step is what stopped the replay.
   * Absent when the start page never loaded or the form simply never
   * appeared after every step ran. Diagnostic only. */
  failedStepIndex?: number
}
