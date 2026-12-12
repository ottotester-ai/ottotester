/**
 * Results reporter — Playwright custom reporter that saves per-test and
 * per-step execution results on every test run. Data plane for the AUT
 * regression dashboard. It saves them through the server, never to the
 * database itself: see "Saving" below.
 *
 * ── Where this runs ───────────────────────────────────────────────
 * Playwright reporters execute in the Playwright runner process. The
 * orchestrator spawns `npx playwright test` in `runDir` (see
 * `infrastructure/playwright/executor.ts`); that subprocess loads the
 * reporter via the file path it finds in `playwright.config.ts`'s
 * `reporter` array (alongside the existing `html` / `streaming-reporter.cjs`
 * entries).
 *
 * The subprocess cannot resolve `@server/*` aliases nor load TS source
 * directly, so it runs this class bundled into one CommonJS file
 * (`results-reporter.cjs`, from `resultsReporterSource()` in
 * `reporterBundle.ts`), which needs nothing but Node. So the reporter a
 * run loads is this code, the code the tests check. It used to be a
 * hand-kept copy written as a string, which drifted from the class in
 * ways no test caught.
 *
 * ── Saving ────────────────────────────────────────────────────────
 * The same process runs test code a model wrote, so it gets none of the
 * server's secrets (`playwrightProcessEnv`), the database's address
 * among them. Each save is posted to the results route
 * (`routes/runtime/results.ts`) with the run's own token, which can write
 * this run's results and nothing else. The server takes the run and
 * workspace from the token, whatever the save names.
 *
 * ── Scoping ───────────────────────────────────────────────────────
 * Scoping (`workspaceId`, `variantId`, `runId`) and the way back to the
 * server come from env vars set by the orchestrator when it spawns the
 * Playwright subprocess:
 *   - `OTTOTESTER_RUN_ID`
 *   - `OTTOTESTER_WORKSPACE_ID`
 *   - `OTTOTESTER_VARIANT_ID`
 *   - `OTTOTESTER_BACKEND_URL` and `OTTOTESTER_RUN_TOKEN`
 *
 * Same shape as other state that crosses the orchestrator → playwright-
 * process boundary (cf. `composeCredentialEnv` for the `AUTH_*` keys).
 *
 * ── Lifecycle ─────────────────────────────────────────────────────
 *   - Construction: read env. A missing one turns the reporter off for
 *     the run, with a warning.
 *   - `onTestEnd`: count the test, build a `TestExecution` document and
 *     queue its save: an upsert keyed on run, file, name and row.
 *     Incremental saves so a crashed run still captures the tests that
 *     completed. Playwright doesn't wait for `onTestEnd`, so each test's
 *     saves are queued in order (`testWrites`).
 *   - `onEnd`: wait for every queued save, then save the run's totals
 *     (`RunExecutionSummary`, one per run).
 *
 * ── Own copies of a chain (ADR 0041) ───────────────────────────────
 * A prerequisite test can run more than once in a pass: in the shared
 * chain and again in each test's own copy. Such a test still gets one
 * document per `{runId, testName}` and is counted once. The reporter
 * keeps each copy's outcome, writes the document from the copy that
 * speaks for it (`copyOutcomes.ts`), with every copy's outcome nested in
 * `copies`, and moves the run's totals when that changes. A copy that
 * never started sends no `onTestEnd`, so at `onEnd` every copy the pass
 * scheduled (`onBegin`'s test list) and never heard from is written as
 * skipped. A test with no copies is written and counted exactly as before.
 *
 * Failures inside the reporter are swallowed (with a stderr log) —
 * the reporter MUST NOT crash the Playwright run if the server or its
 * database is down.
 */

import type {
  Reporter,
  TestCase,
  TestResult,
  TestStep,
  FullResult,
  FullConfig,
  Suite,
} from '@playwright/test/reporter'
import * as fs from 'fs'
import * as path from 'path'
import type { Document } from 'mongoose'
import { v4 as uuid } from 'uuid'
// Types only: the models, and mongoose with them, stay out of the bundle
// a run loads, which reaches the database only through the server.
import type {
  ITestExecution,
  IssuesSummary,
  ITestStepExecution,
  TestExecutionStatus,
  RunType,
} from '@server/db/models/TestExecution.js'
import {
  categorizeFailure,
  type ErrorType,
} from './failureCategorizer.js'
import { isSetupTestFile } from './fixtureFilter.js'
import { failedInCopyMessage, failuresBefore, inProjectOrder, isFailingCopyStatus, notStartedMessage, representativeCopy, type FailedRun } from './copyOutcomes.js'
import { copyOfProjectMetadata, isSignInProjectMetadata } from './configGenerator.js'
import { FIRST_PASS_NAME } from './runFolderNames.js'
import { resultKeyOf, runRelativeFile, scriptIdForReportedResult, titleOfResultKey } from './resultKey.js'
import type { CopyRef } from '@server/db/models/plannedDataField.js'

// ── Tuning constants ──────────────────────────────────────────────

/** Maximum total steps embedded on a TestExecution doc. Beyond this
 * we keep the first half + last half + a synthetic truncation marker
 * (see {@link truncateSteps}). Surfaces tests that emit a huge step
 * stream (e.g. accidentally infinite loop) without bloating the doc
 * beyond Mongo-friendly sizes. */
export const STEP_TRUNCATION_THRESHOLD = 200
export const STEP_TRUNCATION_HEAD = 100
export const STEP_TRUNCATION_TAIL = 100

/** Truncation budgets for error strings persisted on TestExecution.
 * Mongo permits up to 16MB documents but the dashboard layer would
 * choke long before that — these caps keep a "long stack trace"
 * test from dominating the read budget on a list query.
 *
 * The message's cap is 10,000 characters so a tester sees a Playwright
 * error whole, call log included. The run log shows up to the same many
 * (`LINE_TEXT_LIMIT` reads this), so a saved error is never cut again on
 * its way to the log. */
export const MAX_ERROR_MESSAGE_BYTES = 10_000
export const MAX_ERROR_STACK_BYTES = 4096
export const MAX_STEP_ERROR_BYTES = 1024

/** Reserved category for the synthetic mid-array truncation marker.
 * Not a real Playwright category; phases B/C should special-case it
 * in step renderers. */
export const TRUNCATION_MARKER_CATEGORY = 'meta'

/** Path to the Playwright HTML report's entry point, relative to the
 * run dir. Drilled-down on every TestExecution doc so the dashboard
 * can link customers from a failing-test row into the report viewer.
 * Fixed by convention from `configGenerator.ts` (which sets
 * `reporter: [['html', { outputFolder: 'html-report' }]]`); the
 * `configGenerator.resultsReporter.test.ts` tripwire fails first if the
 * convention drifts. */
export const PLAYWRIGHT_REPORT_PATH = 'html-report/index.html'

/** Schema versions stamped onto persisted documents. Split per collection
 * so each can advance independently and future migrations target the right
 * generation. Mirrors the defaults on the canonical Mongoose models in
 * `db/models/`.
 *
 * TestExecution timeline: v1 baseline → v2 (runType) → v3 (testScriptId)
 *                          → v4 (issuesSummary, populated post-run by
 *                            `application/testReporting/issuesSummaryComputation.ts`).
 * RunExecutionSummary timeline: v1 baseline → v2 (runType) → v3 (costCents, no longer written: ADR 0039)
 *                                → v4 (browser).
 * Note: adding testScriptId did NOT bump RunExecutionSummary — only TestExecution gained
 * testScriptId at v3. The two schemaVersion counters are independent and
 * advance separately. */
export const TEST_EXECUTION_SCHEMA_VERSION = 4
export const RUN_SUMMARY_SCHEMA_VERSION = 4

/** Allowed values for `OTTOTESTER_BROWSER`. Mirrored as the
 * Mongoose enum on RunExecutionSummary.browser and on ReplayTemplate.browser.
 * Reporter coalesces an unset/invalid value to 'chromium' (matches the
 * historical default — replays were once Chromium-only). */
export type BrowserName = 'chromium' | 'firefox' | 'webkit'
export const VALID_BROWSERS: ReadonlySet<BrowserName> = new Set(['chromium', 'firefox', 'webkit'])

/** Allowed values for `OTTOTESTER_RUN_TYPE`. Mirrored as the
 * Mongoose enum on both TestExecution and RunExecutionSummary. */
export const VALID_RUN_TYPES: ReadonlySet<RunType> = new Set(['discovery', 'replay'])

// ── testScriptId manifest ──────────────────────────────────────────
// The reporter runs in the Playwright subprocess; it doesn't have
// access to the orchestrator's in-memory `name → testScriptId` map.
// The orchestrator writes a JSON manifest to a known path and threads
// the path via `OTTOTESTER_MANIFEST_PATH`. The reporter loads the
// manifest in its constructor (fail-closed if missing/unreadable) and
// looks up `testScriptId` at `onTestEnd` by the test's file and title
// (`resultKeyOf`, through `scriptIdForReportedResult`). Manifest shape: `{ [resultKey: string]: testScriptId }`.

/** Manifest map type: keyed by `resultKeyOf(file, title)`; value is
 * `TestScript._id`. */
export type TestScriptManifest = Record<string, string>

/** Load + parse the manifest. Throws on missing path / unreadable file /
 * malformed JSON / non-object shape. Caller fails-closed on any throw.
 * Exported so tests can exercise the parser in isolation. */
export function loadManifest(manifestPath: string): TestScriptManifest {
  const raw = fs.readFileSync(manifestPath, 'utf-8')
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`manifest at ${manifestPath} is not a JSON object`)
  }
  // Shallow-validate: every value must be a string.
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      throw new Error(`manifest entry for '${k}' is not a string (got ${typeof v})`)
    }
  }
  return parsed as TestScriptManifest
}

// ── Pure helpers (exported for tests) ─────────────────────────────

/**
 * Truncate a string by byte budget. UTF-8 codepoints aren't split
 * mid-character — we use UTF-16 length as a fast proxy (JavaScript
 * string length); a multi-byte tail might exceed the byte budget
 * by a few characters, which is acceptable for our purposes.
 */
export function truncateString(s: string, maxLen: number): string {
  if (!s) return s
  if (s.length <= maxLen) return s
  return s.slice(0, maxLen) + '... [truncated]'
}

/**
 * Flatten a Playwright nested step tree into a flat array with
 * `parentStepIndex` pointing at the enclosing step in the same array.
 *
 * Playwright's `TestResult.steps[]` is a tree (each step has
 * `step.steps[]`). For querying ergonomics and storage simplicity we
 * flatten to an array. The parent linkage survives so the dashboard
 * can re-render hierarchy when it wants to.
 */
export function flattenSteps(rootSteps: ReadonlyArray<TestStep>): ITestStepExecution[] {
  const flat: ITestStepExecution[] = []

  function visit(step: TestStep, parentIndex: number | undefined): void {
    const errorMsg = step.error?.message
    const stepStatus: 'passed' | 'failed' | 'skipped' = errorMsg ? 'failed' : 'passed'
    const myIndex = flat.length
    flat.push({
      name: step.title,
      category: step.category,
      status: stepStatus,
      durationMs: step.duration,
      startedAt: step.startTime,
      ...(errorMsg ? { errorMessage: truncateString(errorMsg, MAX_STEP_ERROR_BYTES) } : {}),
      ...(parentIndex !== undefined ? { parentStepIndex: parentIndex } : {}),
    })
    for (const child of step.steps || []) visit(child, myIndex)
  }

  for (const root of rootSteps) visit(root, undefined)
  return flat
}

/**
 * Apply the >200-step truncation policy. Returns the original array
 * unchanged when at-or-below threshold; otherwise returns
 * `[...head, marker, ...tail]` where `marker.category === 'meta'` so
 * downstream renderers can identify the synthetic entry.
 *
 * The marker's `startedAt` is interpolated between the last head and
 * first tail step so the overall time ordering of the steps array
 * remains monotonic — keeps "step #N started at" charts honest.
 *
 * The marker's `parentStepIndex` is intentionally unset — collapsing
 * the middle of the array breaks parent linkage by definition; we
 * don't try to rewrite indexes on either side of the marker (a
 * head-step's `parentStepIndex` may legitimately point at another
 * head index, but a tail-step's index pre-truncation could refer to
 * a removed middle step). v1 accepts this limitation — phases B/C
 * just render orphan tail steps at root level and label the marker.
 */
export function truncateSteps(steps: ITestStepExecution[]): ITestStepExecution[] {
  if (steps.length <= STEP_TRUNCATION_THRESHOLD) return steps
  const head = steps.slice(0, STEP_TRUNCATION_HEAD)
  const tail = steps.slice(steps.length - STEP_TRUNCATION_TAIL)
  const truncatedCount = steps.length - STEP_TRUNCATION_HEAD - STEP_TRUNCATION_TAIL

  // Interpolated mid-time so the array stays time-ordered. Fall back
  // to head's last-step time if the tail starts at a stale date.
  const headEnd = head[head.length - 1]?.startedAt ?? new Date()
  const tailStart = tail[0]?.startedAt ?? headEnd
  const midMs = Math.floor((headEnd.getTime() + tailStart.getTime()) / 2)

  const marker: ITestStepExecution = {
    name: `... ${truncatedCount} steps truncated ...`,
    category: TRUNCATION_MARKER_CATEGORY,
    status: 'skipped',
    durationMs: 0,
    startedAt: new Date(midMs),
  }
  return [...head, marker, ...tail]
}

/**
 * Map Playwright's `TestResult.status` to our reduced
 * `TestExecutionStatus`. 1:1 today — kept as a function so a future
 * Playwright version that grows the enum can fail-fast here instead
 * of writing an unknown string.
 */
export function mapTestStatus(s: TestResult['status']): TestExecutionStatus {
  switch (s) {
    case 'passed':
    case 'failed':
    case 'skipped':
    case 'timedOut':
    case 'interrupted':
      return s
    default: {
      const _exhaust: never = s
      void _exhaust
      return 'failed'
    }
  }
}

/**
 * Pull the test file path off a Playwright `TestCase`. The `location`
 * field is most reliable; `titlePath()` includes intermediate suite
 * titles we don't want here. Returns undefined when no location is
 * present (rare — synthetic TestCase in tests).
 */
export function extractTestFile(test: TestCase): string | undefined {
  return test.location?.file
}

/**
 * Build a `TestExecution` document body from Playwright's
 * `(test, result)` pair plus the reporter's scope. Pure function —
 * no Mongo access, no side effects, idempotent for the same input.
 * Tests exercise this directly.
 */
export interface ReporterScope {
  workspaceId: string
  variantId: string
  runId: string
  /** Discovery vs replay. Required — drives the dashboard's
   * default filter. Threaded via `OTTOTESTER_RUN_TYPE`. */
  runType: RunType
  /** result key → testScriptId map. Loaded from the orchestrator-
   * written manifest. The reporter looks up by the test's file and title
   * (`scriptIdForReportedResult`) and stamps `testScriptId` on the upsert
   * payload. */
  testScriptManifest: TestScriptManifest
  /** The run folder, which the manifest's files are relative to. The
   * reporter sets it from the config file's folder at `onBegin`; absent,
   * the process's working folder, where a run starts Playwright. */
  runDir?: string
  /** Optional output dir from Playwright config — used to record an
   * approximate report path for the test. Best-effort; the dashboard
   * uses it as a deep-link hint, not a load-bearing pointer. */
  outputDir?: string
  /** The Playwright pass this reporter runs in, from
   * `OTTOTESTER_RUN_PASS` (`FIRST_PASS_NAME` when unset), stamped on
   * every result it saves. */
  runPass?: string
  /** The data row this pass runs, counted from 0, from
   * `OTTOTESTER_DATA_ROW_INDEX`, only when it is the second row or later
   * (`dataRowIndexFromEnv`). Such a pass saves each result apart, under
   * `rowResultName`, and adds its counts to the run's totals. Absent for
   * the first row and for every run that doesn't use all rows. */
  dataRowIndex?: number
}

/** The row a pass runs, from the raw `OTTOTESTER_DATA_ROW_INDEX`, when it
 * is the second row or later: a whole number of 1 or more. The first row
 * (`0`), an unset value and anything that isn't a whole number give
 * `undefined`, so that pass saves exactly as a run without rows. Pure. */
export function dataRowIndexFromEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined
}

/** Which saved result a save replaces: the one with the run, the spec file,
 * the name and the row. Two files can hold tests with one title, and each
 * keeps its own result; the unique index is on run, file and name. Test
 * titles are free text, so a test titled `Checkout [row 2]` has the same
 * name as row 2 of `Checkout`. Matching on the row too means neither save
 * can replace the other's result: the second is refused by the unique
 * index, and logged, instead. A first row's result, and every result saved
 * before rows were, has no row. A result with no file matches only others
 * with none. Pure. */
export function resultFilter(runId: string, doc: { testName: string; testFile?: string; dataRowIndex?: number }): Record<string, unknown> {
  return { runId, testFile: doc.testFile ?? null, testName: doc.testName, dataRowIndex: doc.dataRowIndex ?? { $exists: false } }
}

/** A Playwright test's result key (`resultKeyOf`): its spec file relative
 * to the run folder, and its title. What the reporter keys a test by
 * everywhere, so two files' tests with one title stay apart, while a
 * test's chain copies, which run its one file in several projects, share
 * it. Pure. */
export function testResultKey(test: TestCase, runDir: string): string {
  return resultKeyOf(runRelativeFile(runDir, test.location?.file ?? ''), test.title)
}

/** The saved script a Playwright test's results belong to, from the
 * manifest: by its file and title, then by its file alone for an imported
 * script. Undefined when the run didn't write the test. Pure. */
export function manifestScriptId(manifest: TestScriptManifest, test: TestCase, runDir: string): string | undefined {
  return scriptIdForReportedResult(manifest, runRelativeFile(runDir, test.location?.file ?? ''), test.title)
}

/** The name a test's result is saved under: its title, with `[row N]`
 * (N counted from 1) from the second row on, the way the run's results
 * name a row with no class label. The row number is used rather than the
 * label, so two rows with one label never share a saved result. Pure. */
export function rowResultName(title: string, dataRowIndex: number | undefined): string {
  return dataRowIndex === undefined ? title : `${title} [row ${dataRowIndex + 1}]`
}

/**
 * Compute the per-test `IssuesSummary` from a `ConsoleLog` +
 * `NetworkLog` pair. Pure aggregation — no I/O. The loaders return
 * the structured event lists; this function reduces them to the
 * small integer counters the row pill + run tile read at render
 * time.
 *
 * Returns `undefined` when both inputs are absent — distinguishes
 * "no signal captured" (which the row pill should treat as silence)
 * from "signal captured but zero events" (which still persists a
 * summary with all zeros so the schema-version v4 invariant holds:
 * a v4 doc with a populated summary AND a doc with neither input
 * shouldn't be confusable).
 */
export function computeIssuesSummary(
  consoleLog?: { entries: { kind: 'pageError' | 'console-error' | 'console-warn' }[] },
  networkLog?: { entries: { status?: number }[] },
): IssuesSummary | undefined {
  if (!consoleLog && !networkLog) return undefined
  const console = { errors: 0, warns: 0, pageErrors: 0 }
  for (const e of consoleLog?.entries ?? []) {
    if (e.kind === 'pageError') console.pageErrors += 1
    else if (e.kind === 'console-error') console.errors += 1
    else if (e.kind === 'console-warn') console.warns += 1
  }
  const network = { count: 0, severe: 0 }
  for (const e of networkLog?.entries ?? []) {
    // Any 4xx/5xx response OR a failed request (status undefined +
    // pending in the loader's shape, but we only see undefined here)
    // counts as a network issue. 5xx specifically bumps severe.
    const s = e.status
    if (s === undefined || (s >= 400 && s <= 599)) network.count += 1
    if (s !== undefined && s >= 500 && s <= 599) network.severe += 1
  }
  return { console, network }
}

/** A result's attachments as a document keeps them. Playwright populates
 * these on the test result; only the ones with on-disk paths are kept
 * (skip Buffer-body ones), since the dashboard renders a link, not the
 * bytes. The one filter, for a test's document and each copy's outcome. */
export function attachmentsOf(result: Pick<TestResult, 'attachments'> | undefined): Array<{ name: string; path: string; contentType: string }> {
  return (result?.attachments || [])
    .filter(a => typeof a.path === 'string' && a.path.length > 0)
    .map(a => ({ name: a.name, path: a.path as string, contentType: a.contentType }))
}

export function buildTestExecutionDoc(
  test: TestCase,
  result: TestResult,
  scope: ReporterScope,
  /** Optional precomputed aggregate of run-health signals for this
   * test. The caller (`onTestEnd`)
   * sources this from `loadConsoleLog` + `loadNetworkLog` walks of
   * the just-written trace.zip — out-of-band from this function so
   * the pure-function contract here stays intact (no I/O). When
   * omitted the doc's `issuesSummary` is left undefined; the row
   * pill renders nothing, which is the correct surface for a test
   * whose template disabled both reporting flags. */
  issuesSummary?: IssuesSummary,
): Omit<ITestExecution, keyof Document | '__v'> & { _id: string } {
  const flatSteps = flattenSteps(result.steps || [])
  const steps = truncateSteps(flatSteps)

  const errorMessage = result.error?.message
    ? truncateString(result.error.message, MAX_ERROR_MESSAGE_BYTES)
    : undefined
  const errorStack = result.error?.stack
    ? truncateString(result.error.stack, MAX_ERROR_STACK_BYTES)
    : undefined

  const status = mapTestStatus(result.status)
  const errorType: ErrorType | undefined = errorMessage
    ? categorizeFailure(errorMessage)
    : undefined

  const attachments = attachmentsOf(result)

  return {
    _id: uuid(),
    workspaceId: scope.workspaceId,
    variantId: scope.variantId,
    runId: scope.runId,
    // A later row's result is saved apart from the first row's, so each
    // row keeps its own error, steps and evidence.
    testName: rowResultName(test.title, scope.dataRowIndex),
    ...(scope.dataRowIndex !== undefined ? { dataRowIndex: scope.dataRowIndex } : {}),
    testFile: extractTestFile(test),
    status,
    durationMs: result.duration ?? 0,
    ...(errorType ? { errorType } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(errorStack ? { errorStack } : {}),
    retryCount: result.retry ?? 0,
    runPass: scope.runPass ?? FIRST_PASS_NAME,
    ...(scope.outputDir ? { playwrightReportPath: scope.outputDir } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    steps,
    runType: scope.runType,
    // testScriptId: looked up by the test's file and title (never
    // the row's name), then its file alone, against the manifest. Caller
    // (`onTestEnd`) guarantees the entry exists before calling — a missing
    // entry fails closed at the call site (warn + skip), so we don't get
    // here with an undefined lookup. The non-null assertion documents that
    // contract.
    testScriptId: manifestScriptId(scope.testScriptManifest, test, scope.runDir ?? process.cwd())!,
    ...(issuesSummary ? { issuesSummary } : {}),
    createdAt: new Date(),
  } as unknown as ReturnType<typeof buildTestExecutionDoc>
}

/**
 * Rolling counters maintained by the reporter across `onTestEnd`
 * callbacks; aggregated into a `RunExecutionSummary` doc on `onEnd`.
 *
 * Exported so tests can construct one, feed it test outcomes, and
 * assert the final shape.
 */
export interface RunCounters {
  totalTests: number
  passed: number
  failed: number
  skipped: number
  timedOut: number
  flaky: number
  totalSteps: number
  startedAtMs: number | null
  endedAtMs: number | null
}

export function emptyRunCounters(): RunCounters {
  return {
    totalTests: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    timedOut: 0,
    flaky: 0,
    totalSteps: 0,
    startedAtMs: null,
    endedAtMs: null,
  }
}

/**
 * Update counters for a finished test. `outcome` is Playwright's
 * `test.outcome()` value — `'flaky'` is what we use for the cross-
 * attempt flake count (test that ultimately passed after at least
 * one retry).
 */
export function updateCountersForTest(
  counters: RunCounters,
  result: TestResult,
  outcome: ReturnType<TestCase['outcome']>,
  stepCount: number,
): void {
  counters.totalTests++
  counters.totalSteps += stepCount
  bucketStatus(counters, mapTestStatus(result.status), 1)

  if (outcome === 'flaky') counters.flaky++

  updateTimingForTest(counters, result)
}

/**
 * The update that saves a pass's counts on the run's `RunExecutionSummary`.
 * A pass sets the counts, so the run step's pass, and any pass that runs
 * the whole run again, leaves the totals as it found them. A later data
 * row's pass (`scope.dataRowIndex`) adds its counts instead, so the totals
 * count every row's result, as the run's results list does. Pure.
 */
export function runSummaryUpdate(
  scope: ReporterScope,
  counters: Readonly<RunCounters>,
  durationMs: number,
  browser: BrowserName,
): Record<string, unknown> {
  const counts = {
    totalTests: counters.totalTests,
    passed: counters.passed,
    failed: counters.failed,
    skipped: counters.skipped,
    timedOut: counters.timedOut,
    flaky: counters.flaky,
    totalSteps: counters.totalSteps,
    durationMs,
  }
  const addsToTotals = scope.dataRowIndex !== undefined
  return {
    $set: {
      _id: scope.runId,
      workspaceId: scope.workspaceId,
      variantId: scope.variantId,
      runId: scope.runId,
      ...(addsToTotals ? {} : counts),
      runType: scope.runType,
      // Browser engine, read from `OTTOTESTER_BROWSER` at construction;
      // 'chromium' when missing or invalid.
      browser,
    },
    ...(addsToTotals ? { $inc: counts } : {}),
    $setOnInsert: { createdAt: new Date(), schemaVersion: RUN_SUMMARY_SCHEMA_VERSION },
  }
}

/** Move a test's status bucket by `delta`. `interrupted` is not bucketed
 * into pass/fail — phase B can sum (totalTests - passed - failed - skipped
 * - timedOut) for it. */
export function bucketStatus(counters: RunCounters, status: TestExecutionStatus, delta: 1 | -1): void {
  if (status === 'passed') counters.passed += delta
  else if (status === 'failed') counters.failed += delta
  else if (status === 'timedOut') counters.timedOut += delta
  else if (status === 'skipped') counters.skipped += delta
}

/** Widen the run's start and end to cover one result. */
export function updateTimingForTest(counters: RunCounters, result: TestResult): void {
  const startMs = result.startTime instanceof Date ? result.startTime.getTime() : 0
  const endMs = startMs + (result.duration ?? 0)
  if (counters.startedAtMs === null || startMs < counters.startedAtMs) {
    counters.startedAtMs = startMs
  }
  if (counters.endedAtMs === null || endMs > counters.endedAtMs) {
    counters.endedAtMs = endMs
  }
}

// ── Own copies of a chain (ADR 0041) ──────────────────────────────

/** One run of a test in one copy, as the reporter keeps it until the pass
 * ends. `result` is absent for a copy that never started. */
export interface CopyExecution extends Partial<CopyRef> {
  project: string
  /** The project's place in the run's project list. */
  order: number
  status: TestExecutionStatus
  test: TestCase
  result?: TestResult
  /** For a copy that never started, the tests that failed in its chain. */
  blockedBy?: FailedRun[]
}

/** The fields of a test's stored document that a result supplies only
 * when it has them. Every save clears any of these the new result lacks,
 * so an earlier result's error or evidence never survives beside a later
 * one: a healed test's failed first pass, or another copy of the test. */
export const OPTIONAL_RESULT_FIELDS = ['errorType', 'errorMessage', 'errorStack', 'attachments'] as const

/** What a copy that never started stands in with: skipped, nothing run. */
function notStartedResult(): TestResult {
  return { status: 'skipped', duration: 0, steps: [], attachments: [], retry: 0, errors: [], startTime: new Date(0) } as unknown as TestResult
}

/**
 * The document for a test that ran in an own copy of a chain: the copy
 * that speaks for it (`representativeCopy`) supplies its status, error,
 * stack, steps and attachments together, so the detailed report and the
 * console and network report show evidence that matches the error, and
 * its error names that copy. Every copy's own outcome goes in `copies`, in
 * project order. Pure.
 */
export function buildCopiedTestExecutionDoc(
  executions: readonly CopyExecution[],
  scope: ReporterScope,
): { doc: ReturnType<typeof buildTestExecutionDoc>; representative: CopyExecution } {
  const ordered = inProjectOrder(executions)
  const representative = representativeCopy(ordered)!
  const title = representative.test.title
  const doc = buildTestExecutionDoc(representative.test, representative.result ?? notStartedResult(), scope)
  doc.status = representative.status
  const own = representative.result?.error?.message
  const message = !representative.result ? notStartedMessage(representative, title, representative.blockedBy)
    : own ? failedInCopyMessage(representative, title, own) : undefined
  if (message) doc.errorMessage = truncateString(message, MAX_ERROR_MESSAGE_BYTES)
  doc.copies = ordered.map(e => {
    const error = e.result ? e.result.error?.message : notStartedMessage(e, title, e.blockedBy)
    const attachments = attachmentsOf(e.result)
    return {
      ...(e.copy ? { copy: e.copy, copyFor: e.copyFor } : {}),
      project: e.project,
      status: e.status,
      ...(error ? { errorMessage: truncateString(error, MAX_ERROR_MESSAGE_BYTES) } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  })
  return { doc, representative }
}

// ── Saving through the server ─────────────────────────────────────

/** How long one save may take before the reporter gives up on the
 * server, so a server that stopped answering can't hold the end of the
 * run forever. */
export const SAVE_TIME_LIMIT_MS = 30_000

/** The results route's address for a run (`routes/runtime/results.ts`),
 * with `/totals` for the run's totals. Pure. */
export function resultsUrl(backendUrl: string, runId: string, totals = false): string {
  return `${backendUrl.replace(/\/+$/, '')}/api/runtime/runs/${encodeURIComponent(runId)}/results${totals ? '/totals' : ''}`
}

/** A save the server couldn't take, such that every later save would fail
 * the same way: it can't be reached, it can't reach its database (503,
 * or a gateway's 502 or 504 in front of it), or it refused the run's
 * token. The reporter then saves nothing more for the run, as it did when
 * it wrote to the database itself and the database went away. Any other
 * refusal is that one save's, and the run's other saves go on. */
export class SavingStopped extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SavingStopped'
  }
}

/** The server's answers that stop every save, not just the one. */
const STOPPING_STATUSES = new Set([401, 403, 502, 503, 504])

/** Why a request never got an answer, in a few words: Node's `fetch`
 * says only "fetch failed" and puts the reason (`ECONNREFUSED`) in
 * `cause`. Pure. */
export function unansweredReason(err: unknown): string {
  const { name, message, cause } = (err ?? {}) as { name?: string; message?: string; cause?: { code?: string; message?: string } }
  if (name === 'TimeoutError') return `no answer within ${SAVE_TIME_LIMIT_MS / 1000} seconds`
  const why = cause?.code ?? cause?.message
  return why ? `${message ?? String(err)} (${why})` : message ?? String(err)
}

/**
 * Post one save to the results route with the run's token. Resolves when
 * it is saved. Throws `SavingStopped` when the server can't be reached or
 * gives an answer that stops every save (`STOPPING_STATUSES`), and a plain
 * error with the server's own message for a save it refused, such as a
 * second result with one file and name, which the reporter logs against
 * that test.
 */
export async function postSave(url: string, token: string, body: unknown): Promise<void> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SAVE_TIME_LIMIT_MS),
    })
  } catch (err) {
    throw new SavingStopped(`could not reach the server at ${url}: ${unansweredReason(err)}`)
  }
  if (res.ok) return
  const answer = await res.json().catch(() => null) as { message?: unknown } | null
  const said = typeof answer?.message === 'string' && answer.message ? answer.message : `the server answered ${res.status}`
  if (res.status === 401 || res.status === 403) throw new SavingStopped(`the server refused this run's token (${res.status})`)
  if (STOPPING_STATUSES.has(res.status)) throw new SavingStopped(said)
  throw new Error(said)
}

// ── Reporter class (production runtime) ───────────────────────────

/**
 * Production Playwright reporter. Instantiated by the runner when the
 * config's `reporter` array references this file. The constructor
 * reads `OTTOTESTER_*` env vars; missing required vars are logged but
 * not fatal — reporter falls into a no-op mode so a misconfigured run
 * still produces test output.
 */
export class ResultsReporter implements Reporter {
  private readonly scope: ReporterScope | null
  /** The server and the run's token every save is posted with. */
  private readonly backendUrl: string | undefined
  private readonly runToken: string | undefined
  /** Browser engine this run executed against. Threaded from
   * `OTTOTESTER_BROWSER`. Unset / invalid degrades to 'chromium' —
   * matches the older reality where every replay was Chromium. */
  private readonly browser: BrowserName
  private readonly counters: RunCounters = emptyRunCounters()
  /** Set to `true` once we've decided to disable writes (missing scope,
   * a server that can't take saves, etc.). The reporter still receives
   * Playwright callbacks but they become no-ops. */
  private disabled = false
  private outputDir: string | undefined
  /** The run's project names, in config order: a copy's place. */
  private projectNames: string[] = []
  /** The run folder, where the config file is. */
  private runDir = process.cwd()
  /** For each test that runs in an own copy, every copy this pass
   * scheduled, from `onBegin`'s test list. */
  private readonly scheduledCopies = new Map<string, Array<Omit<CopyExecution, 'status' | 'result'>>>()
  /** Each copy's outcome so far, by test and copy. */
  private readonly copyOutcomes = new Map<string, Map<string, CopyExecution>>()
  /** How each test with copies is counted in the totals now, so a change
   * moves it instead of counting it again. */
  private readonly countedCopies = new Map<string, { status: TestExecutionStatus; steps: number; flaky: boolean }>()
  /** Each test's queued saves. Playwright doesn't wait for `onTestEnd`,
   * so a test's next save (another copy, a retry) can start while the
   * last is still saving, and the run can end with saves in progress.
   * Queued, they save in order, and `onEnd` waits for every one before
   * the totals and the disconnect. */
  private readonly testWrites = new Map<string, Promise<void>>()
  /** Each project's dependencies, and the titles that failed in each, so a
   * copy that never started can name what it was waiting for. */
  private readonly projectDeps = new Map<string, readonly string[]>()
  private readonly failedByProject = new Map<string, FailedRun[]>()
  /** The sign-in steps' projects, which `failuresBefore` stops at. */
  private readonly signInProjects = new Set<string>()

  constructor() {
    const workspaceId = process.env.OTTOTESTER_WORKSPACE_ID
    const variantId = process.env.OTTOTESTER_VARIANT_ID
    const runId = process.env.OTTOTESTER_RUN_ID
    const runTypeRaw = process.env.OTTOTESTER_RUN_TYPE
    const manifestPath = process.env.OTTOTESTER_MANIFEST_PATH
    this.backendUrl = process.env.OTTOTESTER_BACKEND_URL?.trim() || undefined
    this.runToken = process.env.OTTOTESTER_RUN_TOKEN?.trim() || undefined
    // No run cost here: it is saved once, on the run's `RunMetrics`, after
    // the run ends (ADR 0039). The reporter runs before that is known.
    // Browser env var. Validate against the known set so a typo
    // ('chrome', 'safari') degrades to 'chromium' rather than silently
    // writing an unknown enum value the RunExecutionSummary schema
    // would reject. Unset is also fine — older runs (no env var set
    // because the orchestrator hadn't been updated yet) read as
    // chromium, which matches their actual behavior.
    const browserRaw = process.env.OTTOTESTER_BROWSER
    this.browser = browserRaw && VALID_BROWSERS.has(browserRaw as BrowserName)
      ? (browserRaw as BrowserName)
      : 'chromium'

    // Without the server's address and the run's token there is nowhere
    // to save to (a run made before run tokens existed has none).
    if (!workspaceId || !variantId || !runId || !this.backendUrl || !this.runToken) {
      this.warnOnce(
        `ResultsReporter: missing required env vars (workspaceId=${!!workspaceId}, ` +
        `variantId=${!!variantId}, runId=${!!runId}, OTTOTESTER_BACKEND_URL=${!!this.backendUrl}, ` +
        `OTTOTESTER_RUN_TOKEN=${!!this.runToken}) — reporter disabled for this run`,
      )
      this.scope = null
      this.disabled = true
      return
    }
    // `OTTOTESTER_RUN_TYPE` is required for the dashboard's
    // discriminator. Missing or invalid value disables the
    // reporter rather than silently writing bad data — same failure
    // mode as missing OTTOTESTER_RUN_ID.
    if (!runTypeRaw || !VALID_RUN_TYPES.has(runTypeRaw as RunType)) {
      this.warnOnce(
        `ResultsReporter: OTTOTESTER_RUN_TYPE is missing or invalid (got=${JSON.stringify(runTypeRaw)}; ` +
        `expected one of ${[...VALID_RUN_TYPES].join('|')}) — reporter disabled for this run`,
      )
      this.scope = null
      this.disabled = true
      return
    }
    // `OTTOTESTER_MANIFEST_PATH` is required for the triage endpoint.
    // Missing path / unreadable file / malformed JSON all
    // disable the reporter — same fail-closed pattern as RUN_TYPE.
    // Without the manifest we'd write TestExecution docs with no
    // `testScriptId`, breaking the join the triage endpoint depends on.
    if (!manifestPath) {
      this.warnOnce(
        `ResultsReporter: OTTOTESTER_MANIFEST_PATH is missing — reporter disabled for this run`,
      )
      this.scope = null
      this.disabled = true
      return
    }
    let manifest: TestScriptManifest
    try {
      manifest = loadManifest(manifestPath)
    } catch (err) {
      this.warnOnce(
        `ResultsReporter: failed to load manifest at ${manifestPath}: ` +
        `${(err as Error).message} — reporter disabled for this run`,
      )
      this.scope = null
      this.disabled = true
      return
    }
    this.scope = {
      workspaceId,
      variantId,
      runId,
      runType: runTypeRaw as RunType,
      testScriptManifest: manifest,
      runPass: process.env.OTTOTESTER_RUN_PASS || FIRST_PASS_NAME,
    }
    const dataRowIndex = dataRowIndexFromEnv(process.env.OTTOTESTER_DATA_ROW_INDEX)
    if (dataRowIndex !== undefined) this.scope.dataRowIndex = dataRowIndex
  }

  onBegin(config: FullConfig, suite: Suite): void {
    // Persist the path to the Playwright HTML report's entry point on
    // each TestExecution doc so the dashboard's drill-down link
    // (`/api/runs/:runId/report/*`) lands on a real page. Convention is
    // fixed by `configGenerator.ts` (`reporter: [['html', { outputFolder:
    // 'html-report', ... }]]`) — if that ever changes, the
    // `configGenerator.resultsReporter.test.ts` tripwire fails first.
    if (this.scope) this.scope.outputDir = PLAYWRIGHT_REPORT_PATH
    // Every copy this pass will run, so one that never starts is still
    // written at `onEnd` (ADR 0041). Only tests with an own copy are kept.
    this.projectNames = (config?.projects ?? []).map(p => p.name)
    if (config?.configFile) this.runDir = path.dirname(config.configFile)
    if (this.scope) this.scope.runDir = this.runDir
    for (const p of config?.projects ?? []) {
      this.projectDeps.set(p.name, p.dependencies ?? [])
      if (isSignInProjectMetadata(p.metadata)) this.signInProjects.add(p.name)
    }
    // By result key, not title: a test's copies run its one file, so they
    // share a key, and another file's test with the same title stays apart.
    const byKey = new Map<string, Array<Omit<CopyExecution, 'status' | 'result'>>>()
    for (const test of suite?.allTests?.() ?? []) {
      if (isSetupTestFile(test.location?.file, this.runDir)) continue
      const project = test.parent?.project?.()
      const key = testResultKey(test, this.runDir)
      const list = byKey.get(key) ?? []
      list.push({ ...copyOfProjectMetadata(project?.metadata), project: project?.name ?? '', order: this.projectNames.indexOf(project?.name ?? ''), test })
      byKey.set(key, list)
    }
    for (const [key, list] of byKey) {
      if (list.some(e => e.copy)) this.scheduledCopies.set(key, list)
    }
  }

  async onTestEnd(test: TestCase, result: TestResult): Promise<void> {
    if (this.disabled || !this.scope) return

    // Setup steps (sign-in and data setup steps, whose specs are under
    // `_fixtures/`, see fixtureFilter.ts) are framework
    // scaffolding, not user-owned tests. They appear in PW's HTML report (correct, for debugging
    // fixture failures), but ottotester's own reporting surfaces
    // (dashboard health, trends, triage, sparklines) should ignore
    // them — a fixture failure isn't actionable for the customer and
    // a one-off fixture flake firing "Attention needed" is noise.
    // Skip BOTH the TestExecution write AND the counter bump so
    // RunExecutionSummary totals match what we actually surface
    // downstream.
    // Every failure, so a copy that never started can name what it was
    // waiting for (`failuresBefore`, which leaves out sign-in steps).
    if (isFailingCopyStatus(mapTestStatus(result.status))) {
      const failedProject = test.parent?.project?.()
      const name = failedProject?.name ?? ''
      this.failedByProject.set(name, [...(this.failedByProject.get(name) ?? []), { title: test.title, ...copyOfProjectMetadata(failedProject?.metadata) }])
    }

    const filePath = test.location?.file
    if (isSetupTestFile(filePath, this.runDir)) {
      return
    }

    // A test that runs in an own copy of a chain is kept per copy and
    // written as one aggregate (ADR 0041).
    const project = test.parent?.project?.()
    const copy = copyOfProjectMetadata(project?.metadata)
    const key = testResultKey(test, this.runDir)
    if (copy || this.scheduledCopies.has(key)) {
      updateTimingForTest(this.counters, result)
      const outcomes = this.copyOutcomes.get(key) ?? new Map<string, CopyExecution>()
      outcomes.set(copy?.copy ?? '', {
        ...copy, project: project?.name ?? '', order: this.projectNames.indexOf(project?.name ?? ''),
        status: mapTestStatus(result.status), test, result,
      })
      this.copyOutcomes.set(key, outcomes)
      await this.queueSave(key, () => this.writeCopiedTestNow(key))
      return
    }

    // Every test that fires must have a manifest entry. A missing
    // entry means the orchestrator didn't know about this test (e.g.
    // a fixture-spawned phantom, or a manifest write that skipped a
    // script). Skip the write + warn-once rather than crash the run
    // or write a doc with no `testScriptId` (which would break the
    // triage-endpoint join). Counters are still updated so the run
    // summary reflects the actual outcomes.
    if (manifestScriptId(this.scope.testScriptManifest, test, this.runDir) === undefined) {
      this.warnOnce(
        `ResultsReporter: no manifest entry for test '${test.title}' — ` +
        `skipping TestExecution write (run was: ${this.scope.runId})`,
      )
      // Still bump counters — the test really ran; we just can't link
      // it to a TestScript. The RunExecutionSummary roll-up shouldn't
      // be biased by a manifest gap.
      const localFlat = flattenSteps(result.steps || [])
      const localSteps = truncateSteps(localFlat)
      updateCountersForTest(
        this.counters,
        result,
        test.outcome(),
        localSteps.length,
      )
      return
    }
    try {
      const doc = buildTestExecutionDoc(test, result, this.scope)
      // Counted when the test ends, saved or not, as a test with copies
      // or with no manifest entry is: the totals describe the run.
      updateCountersForTest(
        this.counters,
        result,
        test.outcome(),
        Array.isArray(doc.steps) ? doc.steps.length : 0,
      )
      // Queued before anything is awaited, so `onEnd` waits for it.
      await this.queueSave(key, () => this.saveTestDoc(doc))
    } catch (err) {
      // Reporter MUST NOT throw — that would crash the Playwright run.
      // A save's own failure is logged in `queueSave`; this is building
      // the document, and only this test is affected.
      this.warnOnce(`ResultsReporter.onTestEnd failed: ${(err as Error).message}`)
    }
  }

  async onEnd(_result: FullResult): Promise<void> {
    if (!this.scope) return
    // Every test's saves finish before the totals.
    await Promise.all(this.testWrites.values())
    if (this.disabled) return
    // A copy the pass scheduled that never started sent no `onTestEnd`: a
    // test it needs failed first. It is written now as skipped, so a test
    // whose other copy passed doesn't read as passed (ADR 0041).
    for (const [key, scheduled] of this.scheduledCopies) {
      const outcomes = this.copyOutcomes.get(key) ?? new Map<string, CopyExecution>()
      const missing = scheduled.filter(s => !outcomes.has(s.copy ?? ''))
      if (missing.length === 0) continue
      for (const s of missing) {
        const blockedBy = failuresBefore(s.project, p => this.projectDeps.get(p), p => this.failedByProject.get(p), p => this.signInProjects.has(p))
        outcomes.set(s.copy ?? '', { ...s, status: 'skipped', blockedBy })
      }
      this.copyOutcomes.set(key, outcomes)
      await this.queueSave(key, () => this.writeCopiedTestNow(key))
    }
    if (this.disabled) return
    try {
      const durationMs =
        this.counters.endedAtMs !== null && this.counters.startedAtMs !== null
          ? this.counters.endedAtMs - this.counters.startedAtMs
          : 0
      // One totals document per run, which the server keys on the run.
      await postSave(resultsUrl(this.backendUrl!, this.scope.runId, true), this.runToken!, {
        update: runSummaryUpdate(this.scope, this.counters, durationMs, this.browser),
      })
    } catch (err) {
      this.warnOnce(`ResultsReporter.onEnd failed: ${(err as Error).message}`)
    }
  }

  /** Queue a save behind the test's earlier saves (`testWrites`), by its
   * result key. A save that fails is logged against this test alone and
   * the run's other saves go on, so the returned promise never rejects. */
  private queueSave(key: string, save: () => Promise<void>): Promise<void> {
    const next = (this.testWrites.get(key) ?? Promise.resolve())
      .then(save)
      .catch(err => this.warnOnce(`ResultsReporter: could not save ${JSON.stringify(titleOfResultKey(key))}: ${(err as Error).message}`))
    this.testWrites.set(key, next)
    return next
  }

  /** Save a test's document as an upsert on its run, file, name and row
   * (`resultFilter`), so a retry, a heal check or a replayed event doesn't
   * break the unique index. The name is the document's, so a later data
   * row's result (`rowResultName`) is its own document. It sets what the
   * result has and clears the `OPTIONAL_RESULT_FIELDS` it lacks, so nothing
   * from an earlier result survives beside it. Posted to the server
   * (`postSave`): a server that can't take saves, at the start or after it
   * goes away mid-run, turns the reporter off for the run; a save it
   * refused throws, for `queueSave` to log. */
  private async saveTestDoc(doc: ReturnType<typeof buildTestExecutionDoc>): Promise<void> {
    if (this.disabled || !this.scope) return
    const { _id, ...docWithoutId } = doc as Record<string, unknown> & { _id: string }
    const cleared = OPTIONAL_RESULT_FIELDS.filter(f => docWithoutId[f] === undefined)
    try {
      await postSave(resultsUrl(this.backendUrl!, this.scope.runId), this.runToken!, {
        filter: resultFilter(this.scope.runId, doc),
        update: {
          $set: docWithoutId,
          $setOnInsert: { _id, schemaVersion: TEST_EXECUTION_SCHEMA_VERSION },
          ...(cleared.length > 0 ? { $unset: Object.fromEntries(cleared.map(f => [f, 1])) } : {}),
        },
      })
    } catch (err) {
      if (!(err instanceof SavingStopped)) throw err
      this.stopSaving(err)
    }
  }

  /** The server can't take saves: save nothing more for this run. */
  private stopSaving(err: SavingStopped): void {
    this.warnOnce(`ResultsReporter: nothing more is saved for this run: ${err.message}`)
    this.disabled = true
  }

  /** Write a test with copies as one document and move its count in the
   * totals to its aggregate (ADR 0041), from its outcomes as they are when
   * the write starts. Counted even without a manifest entry, as a test
   * with no copies is. */
  private async writeCopiedTestNow(key: string): Promise<void> {
    if (this.disabled || !this.scope) return
    const executions = [...(this.copyOutcomes.get(key)?.values() ?? [])]
    if (executions.length === 0) return
    const { doc, representative } = buildCopiedTestExecutionDoc(executions, this.scope)
    const steps = Array.isArray(doc.steps) ? doc.steps.length : 0
    const flaky = representative.result ? representative.test.outcome() === 'flaky' : false
    const before = this.countedCopies.get(key)
    if (!before) this.counters.totalTests++
    else {
      bucketStatus(this.counters, before.status, -1)
      this.counters.totalSteps -= before.steps
      if (before.flaky) this.counters.flaky--
    }
    bucketStatus(this.counters, doc.status, 1)
    this.counters.totalSteps += steps
    if (flaky) this.counters.flaky++
    this.countedCopies.set(key, { status: doc.status, steps, flaky })

    if (manifestScriptId(this.scope.testScriptManifest, representative.test, this.runDir) === undefined) {
      this.warnOnce(
        `ResultsReporter: no manifest entry for test '${representative.test.title}' — ` +
        `skipping TestExecution write (run was: ${this.scope.runId})`,
      )
      return
    }
    // The representative's whole payload: fields it lacks are cleared,
    // not left from an earlier representative.
    await this.saveTestDoc(doc)
  }

  /** True when the reporter is wired but writes are suppressed (missing
   * env, a server that can't take saves). Surfaces internal state for
   * tests. */
  isDisabled(): boolean {
    return this.disabled
  }

  /** Read-only snapshot of the rolling counters. Tests rely on this. */
  getCounters(): Readonly<RunCounters> {
    return this.counters
  }

  private warnedKeys = new Set<string>()
  private warnOnce(msg: string): void {
    if (this.warnedKeys.has(msg)) return
    this.warnedKeys.add(msg)
    // Reporter runs in the Playwright subprocess — its stderr is
    // surfaced by the orchestrator's `onStderr` callback in
    // `runPlaywright`. Prefix so the orchestrator can recognize and
    // route these.
    process.stderr.write(`[results-reporter] ${msg}\n`)
  }
}

export default ResultsReporter
