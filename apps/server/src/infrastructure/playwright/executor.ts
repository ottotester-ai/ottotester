/**
 * Playwright execution module — spawns the Playwright CLI in a run directory
 * and streams per-test results back to the caller.
 */
import { PARSED_FILE_LIMIT_BYTES, readFileUnder, removeUnder, writeFileInFolder } from '../pathSafety.js'
import { RUN_OUTPUT_FOLDER, runOutputDir } from './runFolderNames.js'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { stripVTControlCharacters } from 'util'
import { v4 as uuid } from 'uuid'
import type { TestRunRequest, TestResult } from '@server/types/index.js'
import type { BrowserConfig } from './browser.js'
import { applyInterTestPause, clampInterTestDelayMs, spawnTimeoutForPacing } from './interTestPause.js'
import { applyDownloadWatch } from './downloadWatch.js'
import { readSignInRouteDisposition, type RawAttachment } from './signInRouteDisposition.js'
import { isFixtureTestFile, isSetupTestFile } from './fixtureFilter.js'
import { COPY_OF_PROJECT_METADATA_JS, narrowedCheckConfigSource } from './configGenerator.js'
import { CLEANUP_EVIDENCE_FILE_JS, CLEANUP_TIME_LIMIT_MS, passCleanupFromEvidence } from './cleanupOutcome.js'
import { emailWaitAllowanceMs } from './emailWait.js'
import { MAX_ERROR_MESSAGE_BYTES, truncateString } from './resultsReporter.js'
import { maskActiveSecrets } from '@server/infrastructure/observability/redaction.js'
import { linkFolder } from './folderLink.js'
import { categorizeFailure } from './failureCategorizer.js'
import { prepareTestLaunch, type RunUserLease, type TestLaunch } from './testUser.js'
import { modelKeySettingNames } from '../llm/supplierSettings.js'

/** The file, beside results.json, where the streaming reporter saves each
 * project's dependencies as Playwright ran them. results.json doesn't list
 * them, and the run needs them to say what a test that never started was
 * waiting for (`failuresBefore`). */
export const RUN_PROJECTS_FILE = 'run-projects.json'

/** Each project's dependencies from the last pass in `runDir`, by name.
 * Undefined when the file is missing or unreadable: nothing is then named
 * as waited for, rather than a guess, and the caller says so. */
export function readProjectDependencies(runDir: string): Map<string, string[]> | undefined {
  try {
    const projects = JSON.parse(readFileUnder(runOutputDir(runDir), path.join(runOutputDir(runDir), RUN_PROJECTS_FILE), PARSED_FILE_LIMIT_BYTES, 'utf-8')) as Array<{ name?: unknown; dependencies?: unknown }>
    return new Map(projects.flatMap(p => (typeof p?.name === 'string' && Array.isArray(p.dependencies)
      ? [[p.name, p.dependencies.filter((d): d is string => typeof d === 'string')] as const]
      : [])))
  } catch {
    return undefined
  }
}

// The streaming reporter is the ONLY per-test signal that reaches the
// checkpoint handler: the execute phase checkpoints from `progress.results`
// (filled by `onTestComplete` below), NOT from `postProcess`. So a per-route
// sign-in disposition has to ride this line to reach the stale-write.
//
// The reporter runs in the Playwright subprocess as plain CommonJS — it has no
// access to app types and cannot import `readSignInRouteDisposition`. So it
// does NOT parse: it FORWARDS the raw disposition attachment (base64 body /
// path), and `onTestComplete` below parses it through the ONE shared parser,
// the same one `postProcess` uses. That keeps a single parse implementation
// and makes the streaming path and the persisted-report path unable to drift.
/** How much of a failed test's error message the streaming reporter sends:
 * four times what the result keeps (`MAX_ERROR_MESSAGE_BYTES`), so the
 * color codes Playwright adds don't use up the kept text before the
 * server removes them. */
const STREAMED_ERROR_CAP = MAX_ERROR_MESSAGE_BYTES * 4

export const STREAMING_REPORTER_CODE = `
// copyOfProjectMetadata, from configGenerator.ts.
${COPY_OF_PROJECT_METADATA_JS}
// cleanupEvidenceFile, from cleanupOutcome.ts.
${CLEANUP_EVIDENCE_FILE_JS}
class StreamingReporter {
  // The tests this run will run, and each one as it starts, so the live run
  // card can name the test in progress. Forwarded raw; the backend decides
  // which are sign-in helpers, with the same predicate it uses elsewhere.
  onBegin(config, suite) {
    // Project names in the order the config writes them, so a result from a
    // test's own copy of a chain can say where its project sorts.
    this.projectNames = ((config && config.projects) || []).map(function (p) { return p.name; });
    // Each project's dependencies, beside results.json, which doesn't list
    // them: what a test that never started was waiting for is read from
    // the graph Playwright actually ran (ADR 0041).
    try {
      const path = require('path');
      const projects = ((config && config.projects) || []).map(function (p) { return { name: p.name, dependencies: p.dependencies || [] }; });
      const dir = config && config.configFile ? path.dirname(config.configFile) : process.cwd();
      this.rootDir = dir;
      require('fs').writeFileSync(path.join(dir, '${RUN_OUTPUT_FOLDER}', '${RUN_PROJECTS_FILE}'), JSON.stringify(projects));
    } catch (e) {
      // Best-effort: without it, a test that never started names no cause.
    }
    try {
      const tests = suite.allTests().map(function (t) {
        return { title: t.title, file: (t.location && t.location.file) || undefined };
      });
      process.stdout.write('TEST_PLAN:' + JSON.stringify({ tests: tests }) + '\\n');
    } catch (e) {
      // Best-effort: the card falls back to the caller's count.
    }
  }
  onTestBegin(test) {
    const line = JSON.stringify({
      title: test.title,
      file: (test.location && test.location.file) || undefined,
    });
    process.stdout.write('TEST_BEGIN:' + line + '\\n');
  }
  onTestEnd(test, result) {
    let signInRouteDispositionAttachment;
    try {
      const att = (result.attachments || []).find(function (a) {
        return a && a.name === 'signInRouteDisposition' && (a.body || a.path);
      });
      if (att) {
        // Forward the raw attachment (body re-encoded as base64, matching the
        // JSON report's shape) — the backend does the single parse.
        signInRouteDispositionAttachment = {
          name: att.name,
          body: att.body ? Buffer.from(att.body).toString('base64') : undefined,
          path: att.path,
        };
      }
    } catch (e) {
      // Best-effort: a malformed attachment must never break result streaming.
    }
    // A test in its own copy of a chain (ADR 0041): the copy its project's
    // metadata names. Nothing for the shared run, so its line is unchanged.
    let copy, copyFor, order;
    try {
      const project = test.parent && test.parent.project && test.parent.project();
      const own = copyOfProjectMetadata(project && project.metadata);
      if (own) {
        copy = own.copy;
        copyFor = own.copyFor;
        order = (this.projectNames || []).indexOf(project.name);
      }
    } catch (e) {
      // Best-effort, like the attachment above.
    }
    // The test's cleanup evidence, when it noted a create: its file in the
    // run folder, forwarded as it stands for the live run card. The layout
    // is cleanupOutcome.ts's; the backend reads it with the one reader.
    let cleanupEvidence;
    try {
      const path = require('path');
      const file = cleanupEvidenceFile(path.join, this.rootDir || process.cwd(), test.id, process.env);
      if (file) cleanupEvidence = require('fs').readFileSync(file, 'utf8');
    } catch (e) {
      // No file: the test noted no create.
    }
    // The title of the first step the script wrote with test.step that
    // failed, for the run log's line naming the plan step. Only the test's
    // own steps: a hook or a step inside another never names a plan step.
    let failedStep;
    try {
      const own = (result.steps || []).find(function (s) {
        return s && s.category === 'test.step' && s.error;
      });
      if (own && typeof own.title === 'string') failedStep = own.title.slice(0, 500);
    } catch (e) {
      // Best-effort: the line then names no step.
    }
    const line = JSON.stringify({
      title: test.title,
      status: result.status,
      duration: result.duration,
      // Why it failed, for the run's results: a later data row's result
      // has no other source. Capped here, with room for the color codes
      // the server removes before it cuts the text to its limit.
      error: result.error && result.error.message ? String(result.error.message).slice(0, ${STREAMED_ERROR_CAP}) : undefined,
      file: (test.location && test.location.file) || undefined,
      signInRouteDispositionAttachment: signInRouteDispositionAttachment,
      copy: copy,
      copyFor: copyFor,
      order: order,
      cleanupEvidence: cleanupEvidence,
      failedStep: failedStep,
    });
    process.stdout.write('TEST_RESULT:' + line + '\\n');
  }
  // Each step the script wrote with test.step, at the top level, as it
  // ends, for the run log's live line naming the plan step. Hooks,
  // Playwright's own calls, checks and steps inside a step are left out,
  // as they are for failedStep above.
  onStepEnd(test, result, step) {
    try {
      if (!step || step.category !== 'test.step' || step.parent) return;
      let copy;
      try {
        const project = test.parent && test.parent.project && test.parent.project();
        const own = copyOfProjectMetadata(project && project.metadata);
        if (own) copy = own.copy;
      } catch (e) {
        // Best-effort: the line then names no copy.
      }
      const line = JSON.stringify({
        testTitle: test.title,
        file: (test.location && test.location.file) || undefined,
        copy: copy,
        // Sent whole up to the same far limit as an error, never cut short
        // here: the server masks a title before it cuts it to fit a line,
        // and a title cut first could leave part of a secret unmasked.
        title: String(step.title || '').slice(0, ${STREAMED_ERROR_CAP}),
        duration: step.duration,
        // How it ended, on its own: a step can fail with an error that has
        // no message, such as a thrown string.
        failed: !!step.error,
        // Its error's message, else the value thrown, else the stack, capped
        // as a test's error is, with room for the color codes.
        error: step.error ? String(step.error.message || step.error.value || step.error.stack || '').slice(0, ${STREAMED_ERROR_CAP}) || undefined : undefined,
      });
      process.stdout.write('TEST_STEP:' + line + '\\n');
    } catch (e) {
      // Best-effort: a step that can't be written never breaks the run.
    }
  }
}
module.exports = StreamingReporter;
`

/** One step a test's script wrote with test.step, as the streaming reporter
 * sends it when the step ends (`onStepEnd`). */
export interface StreamedStep {
  testTitle: string
  file?: string
  copy?: string
  title: string
  duration?: number
  /** Whether the step failed, sent apart from its error text, which can be
   * missing even when it did. Absent from an older reporter. */
  failed?: boolean
  /** The step's error message (else the value thrown, else the stack), as
   * Playwright wrote it, capped at `STREAMED_ERROR_CAP`. */
  error?: string
}

/** A failed step's text when its error said nothing. */
export const STEP_FAILED_WITHOUT_MESSAGE = 'The step failed without an error message.'

/** A test step that just ended, as the run reads it. */
export interface TestStepDone {
  testTitle: string
  file?: string
  copy?: string
  /** The step's title as the script wrote it. */
  title: string
  passed: boolean
  durationMs: number
  /** Without color codes, masked, then cut to the limit a test's error is. */
  error?: string
  /** A sign-in helper's step: its run line comes from the setup lines. */
  setupStep?: boolean
}

/** A streamed step as the run reads it: the error masked before it is cut,
 * as a test's error is (`streamedResultToTestResult`). */
export function streamedStepToTestStep(data: StreamedStep, runDir: string): TestStepDone {
  // The reporter's own outcome; an older one sends only the error.
  const failed = data.failed ?? !!data.error
  const error = data.error || (failed ? STEP_FAILED_WITHOUT_MESSAGE : undefined)
  return {
    testTitle: data.testTitle,
    ...(data.file ? { file: data.file } : {}),
    ...(typeof data.copy === 'string' && data.copy ? { copy: data.copy } : {}),
    title: data.title,
    passed: !failed,
    durationMs: data.duration || 0,
    ...(error ? { error: truncateString(maskActiveSecrets(stripVTControlCharacters(error)), MAX_ERROR_MESSAGE_BYTES) } : {}),
    ...(isSetupTestFile(data.file, runDir) ? { setupStep: true } : {}),
  }
}

export interface StreamingTestResult {
  title: string
  status: 'passed' | 'expected' | 'failed' | 'unexpected' | 'timedOut' | 'skipped' | 'interrupted'
  duration: number
  /** The failed test's error message, as Playwright wrote it (color codes
   * included), capped at `STREAMED_ERROR_CAP`. Absent when it passed. */
  error?: string
  /** Absolute spec path Playwright reported for this test. Lets the
   * orchestrator tell a sign-in helper (a spec under `_fixtures/`) apart from
   * an ordinary test, and name a helper that timed out. */
  file?: string
  /** The RAW sign-in-route-disposition attachment the reporter forwarded, set
   * only when a fixture spec replayed a recorded route that failed to reach the
   * form. Parsed by `readSignInRouteDisposition` in `onTestComplete` —
   * the reporter never parses it, so there is one parser. */
  signInRouteDispositionAttachment?: RawAttachment
  /** The own copy of a chain the test ran in (ADR 0041), from its project's
   * metadata, and the project's place in the run's project list. Absent
   * for the shared run. */
  copy?: string
  copyFor?: string
  order?: number
  /** The test's cleanup evidence file as it stood when the test ended,
   * when it noted a create. Read by `passCleanupFromEvidence`. */
  cleanupEvidence?: string
  /** The title of the first `test.step` of the test's own that failed.
   * Absent when it passed, or failed outside such a step. */
  failedStep?: string
}

/** One test as the reporter names it, before it has a result. */
export interface StreamedTest {
  title: string
  file?: string
}

/** A test that has just started, numbered for the live run card. */
export interface BegunTest {
  name: string
  position: number
  total: number
}

/**
 * Numbers tests in the order they begin, for the live run card. Sign-in
 * helpers are neither counted nor reported: they run first and are not
 * what the user asked to run. A retry of a test keeps its first number.
 * The total comes from the reporter's own list when it arrives, and from
 * the caller's count until then. Pure, so it is testable without
 * spawning Playwright.
 */
export function createTestBeginCounter(fallbackTotal: number) {
  let total = fallbackTotal
  const positions = new Map<string, number>()
  const key = (t: StreamedTest) => `${t.file ?? ''}|${t.title}`
  return {
    plan(tests: StreamedTest[]): void {
      total = tests.filter(t => !isFixtureTestFile(t.file)).length
    },
    begin(test: StreamedTest): BegunTest | null {
      if (isFixtureTestFile(test.file)) return null
      let position = positions.get(key(test))
      if (position === undefined) {
        position = positions.size + 1
        positions.set(key(test), position)
      }
      return { name: test.title, position, total: Math.max(total, position) }
    },
  }
}

/**
 * Map one streamed reporter line to the `TestResult` the run-feed callback
 * consumes. Extracted so the field forwarding is unit-testable without
 * spawning Playwright — in particular `file` and `timedOut`, which
 * the `status` collapse below would otherwise hide (a `timedOut` becomes a
 * plain `failed`, and nothing else marks which failure was a sign-in helper).
 */
/** Whether a streamed status is a test that didn't pass. */
const failed = (status: StreamingTestResult['status']): boolean =>
  status !== 'passed' && status !== 'expected' && status !== 'skipped'

export function streamedResultToTestResult(data: StreamingTestResult, runId: string, runDir: string): TestResult {
  const cleanup = passCleanupFromEvidence(data.cleanupEvidence)
  return {
    id: uuid(),
    runId,
    category: 'crud',
    name: data.title,
    status: data.status === 'passed' || data.status === 'expected' ? 'passed'
      : data.status === 'skipped' ? 'skipped' : 'failed',
    // Carry the spec file + the real timed-out signal through, so the
    // orchestrator can name a sign-in helper that timed out.
    file: data.file,
    // Marked here, where the run's folder is known, so the summary and the
    // dedupe downstream need no path rules of their own.
    ...(isSetupTestFile(data.file, runDir) ? { setupStep: true } : {}),
    timedOut: data.status === 'timedOut',
    ...(data.status === 'interrupted' ? { interrupted: true } : {}),
    ...(typeof data.copy === 'string' && data.copy ? { copy: data.copy, copyFor: data.copyFor ?? data.copy, order: data.order } : {}),
    steps: [],
    duration: data.duration || 0,
    // The error without its color codes, cut to the limit the saved result
    // uses, so a later data row's line can say why it failed.
    // Masked before it is cut, so a cut never leaves part of a secret.
    ...(data.error ? { error: truncateString(maskActiveSecrets(stripVTControlCharacters(data.error)), MAX_ERROR_MESSAGE_BYTES) } : {}),
    // For the run log's line about a test that didn't pass: the step that
    // failed and the kind of failure, never the error's words. Not saved.
    ...(data.failedStep ? { failedStep: data.failedStep } : {}),
    ...(failed(data.status)
      ? { failureKind: data.error ? categorizeFailure(stripVTControlCharacters(data.error)) : data.status === 'timedOut' ? 'timeout' as const : 'unknown' as const }
      : {}),
    // Parse the reporter-forwarded raw attachment through the ONE shared parser
    // (also used by postProcess), so the load-bearing streaming path can't
    // drift from the persisted-report path.
    signInRouteDisposition: readSignInRouteDisposition(
      data.signInRouteDispositionAttachment ? [data.signInRouteDispositionAttachment] : [],
      runOutputDir(runDir),
    ),
    // This pass's cleanup, for the live card; the run's record keeps it
    // across passes and reads the file again once the pass is over.
    ...(cleanup ? { cleanup } : {}),
  }
}

/**
 * Structured outcome of a Playwright subprocess run. Before this,
 * `runPlaywright` returned `void` and dropped the exit code — so a spec that
 * failed to LOAD (broken import, compile error) exited non-zero, was ignored,
 * and the run reported a silent "0 tests". The caller now classifies a
 * load/collection failure (distinct from normal assertion failures) from this.
 */
export interface PlaywrightRunResult {
  /** Process exit code; `null` when killed by a signal or never spawned. */
  exitCode: number | null
  /** Signal that terminated the process, if any. */
  signal: NodeJS.Signals | null
  /** Spawn-level error (e.g. the runner binary missing) — the subprocess
   *  never started. Absent on a normal run. */
  spawnError?: Error
  /** Bounded tail of the subprocess stderr — the load/compile error excerpt,
   *  for the run log + Sentry. Capped so a chatty run can't balloon memory. */
  stderrTail: string
}

export interface ExecuteOptions {
  runDir: string
  /** The run's own system user, reserved at run start (`reserveRunUser`).
   * Every launch in a run uses the same one. */
  runUser: RunUserLease
  request: TestRunRequest
  browserConfig: BrowserConfig
  totalTests: number
  runId: string
  /** Called for each test as Playwright streams results */
  onTestComplete: (result: TestResult) => void
  /** Each step a test's script wrote with test.step, as it ends, for the
   * run log's live step line. */
  onStepComplete?: (step: TestStepDone) => void
  /** Called as each test starts, sign-in helpers excluded. */
  onTestBegin?: (test: BegunTest) => void
  /** Called for any stderr line from Playwright */
  onStderr?: (line: string) => void
  /** Config file to use (default: playwright.config.ts) */
  configFile?: string
  /** Additional env vars to set on the Playwright subprocess. Used to
   * inject credential values for the emitted auth-helper.ts without
   * baking them into source. */
  extraEnv?: Record<string, string>
  /** How many cleanup time limits the run may spend: in a pass, one for
   * each test that cleans up after itself; in the cleanup step after the
   * pass, one for each waiting record, since each record gets its own.
   * The subprocess's time limit grows by that, as it does for the
   * between-tests pause. */
  cleanupTests?: number
  /** A narrowed check: run only these spec files, relative to the run
   * folder, with the projects they depend on, which Playwright runs in
   * full. Its reports go to `reportDir` (relative to the run folder,
   * `narrowedCheckConfigSource`), so the run's own results.json, report,
   * test-results and saved history are untouched. Each file must pass
   * `isNarrowableSpecFile`. */
  only?: { files: readonly string[]; reportDir: string }
  /** A full pass whose reports go to `reportDir`, a folder relative to the
   * run folder, through the same config as a narrowed check, but with the
   * results reporter kept: its results are the run's. A later data row's
   * pass uses it, so its trace, screenshots, videos and report don't
   * replace another row's. Ignored when `only` is given. */
  reportDir?: string
}

/** Whether a spec file can be named on the command line of a narrowed
 * check: a path of letters, digits, `.`, `_`, `-` and `/` only, not
 * starting with `-`, which Playwright would read as a flag. The command
 * goes through a shell, and Playwright reads each name as a pattern, so
 * anything else is never passed. */
export function isNarrowableSpecFile(file: string): boolean {
  return /^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/.test(file) && !file.split('/').includes('..')
}

/** The system's own settings a Playwright process needs, by exact name.
 * Matched without regard to case, as Windows reads them (`Path`,
 * `SystemRoot`), so `http_proxy` and `HTTP_PROXY` both pass.
 *
 * - Everywhere: `PATH` finds `npx` and `node`; `HOME`, the temp folders,
 *   language, time zone and display settings are what Node, npm and the
 *   browsers read; the proxy settings and `NODE_EXTRA_CA_CERTS` let a test
 *   reach an app behind a company proxy.
 * - Windows: `cmd.exe` needs `ComSpec` and `PATHEXT` to run `npx.cmd`;
 *   Node's network and crypto calls fail without `SystemRoot`; npm and
 *   Playwright find their caches and the browsers under `APPDATA`,
 *   `LOCALAPPDATA` and `USERPROFILE`. */
const SYSTEM_ENV_NAMES = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMW6432', 'SYSTEMDRIVE',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'LANG', 'LANGUAGE', 'TZ', 'DISPLAY', 'WAYLAND_DISPLAY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS',
])

/** Families of system settings, by the start of their name: Windows's
 * program folders, the language settings, Playwright's own settings (where
 * the browsers are installed, among others) and the desktop's standard
 * folders (`XDG_CACHE_HOME` moves Playwright's browser cache). */
const SYSTEM_ENV_PREFIXES = ['PROGRAMFILES', 'COMMONPROGRAM', 'LC_', 'PLAYWRIGHT_', 'XDG_']

/** Server secrets that a run's own settings never use as a name. They are
 * dropped from `extra` too, so a mistake that copies one into the run's
 * settings still can't hand it to a test. */
const SERVER_SECRET_NAMES = new Set([
  'MASTER_KEY', 'MONGODB_URI', 'MONGODB_BI_URI', 'BETTER_AUTH_SECRET',
  // Every model key, the older supplier names included.
  ...modelKeySettingNames(),
])
const SERVER_SECRET_PREFIXES = ['MODEL_API_KEY_']

/**
 * The environment for a Playwright process: the system settings above,
 * taken from this server's own, and then `extra`, the run's own settings
 * (`AUTH_*`, `OTTOTESTER_*`), which win over a system setting of the same
 * name. Nothing else of the server's environment is passed: a team's own
 * test code and config run inside that process, and must never see the
 * server's database address, its master key, its sign-in secret or its AI
 * suppliers' keys. An allowlist rather than a list of secrets to remove,
 * so a secret added to the server later is left out without anyone
 * remembering to add it here. Pure.
 */
export function playwrightProcessEnv(extra: Record<string, string>, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue
    const upper = name.toUpperCase()
    if (SYSTEM_ENV_NAMES.has(upper) || SYSTEM_ENV_PREFIXES.some(p => upper.startsWith(p))) env[name] = value
  }
  for (const [name, value] of Object.entries(extra)) {
    const upper = name.toUpperCase()
    if (SERVER_SECRET_NAMES.has(upper) || SERVER_SECRET_PREFIXES.some(p => upper.startsWith(p))) continue
    env[name] = value
  }
  return env
}

/**
 * Link the server's node_modules into the run directory so Playwright can
 * find @playwright/test. The kind of link, and how a run folder holding one
 * must be deleted, are `linkFolder`'s.
 */
export function ensureNodeModulesLink(runDir: string): void {
  linkFolder(path.join(runDir, 'node_modules'), path.resolve(process.cwd(), 'node_modules'))
}

/**
 * Spawn Playwright and stream per-test results.
 * Resolves with the structured run outcome when the process exits or errors
 * and never rejects, so the caller always gets the exit code + stderr
 * tail to classify a load/collection failure vs a normal test failure.
 */
export async function runPlaywright(options: ExecuteOptions): Promise<PlaywrightRunResult> {
  const { runDir, runId, totalTests, request, onTestComplete, onStepComplete, onTestBegin, onStderr, configFile = 'playwright.config.ts', extraEnv = {} } = options

  // Between-tests pacing. When the driving template configured a
  // pause, inject a per-test `afterEach` delay into each spec in this run
  // dir (the ephemeral copies — never the canonical Mongo script) so a
  // rate-limited app under test gets breathing room between back-to-back
  // specs, and extend the subprocess timeout by the pacing budget so the
  // added wall-clock can't trip the hard spawn timeout. No-op at 0.
  // Clamp regardless of what a template doc or API caller supplies (the
  // UI already caps at 30s) — bounds the per-test wait AND keeps the
  // derived spawn timeout below Node's timer ceiling.
  const interTestDelayMs = clampInterTestDelayMs(request.interTestDelayMs)
  if (interTestDelayMs > 0) applyInterTestPause(runDir, interTestDelayMs)
  // Every run checks every file its tests download for viruses: add the
  // download watcher to each spec copy. A run that can't have it doesn't
  // start, rather than running its tests unchecked.
  try {
    applyDownloadWatch(runDir)
  } catch (err) {
    return { exitCode: null, signal: null, spawnError: err instanceof Error ? err : new Error(String(err)), stderrTail: '' }
  }
  // Room for each cleanup and each email wait, so the process limit never
  // cuts one short; both stay bounded.
  const spawnTimeoutMs = spawnTimeoutForPacing(
    interTestDelayMs,
    totalTests,
    (options.cleanupTests ?? 0) * CLEANUP_TIME_LIMIT_MS + emailWaitAllowanceMs(runDir),
  )

  // Append the AUTH_* keys we're about to hand to spawn into a file so
  // we can verify env propagation without speculation. APPEND not
  // overwrite, because the same run may invoke runPlaywright multiple
  // times (main run, healer re-run, multi-row passes). Each call gets
  // a timestamped section so we see the full history. Compare against
  // .auth-env-keys.txt (orchestrator's composition output) and the
  // assertCredentialEnv throw (subprocess view at runtime).
  // Only the system settings and the run's own: never the server's secrets
  // (`playwrightProcessEnv`). `CI` makes the config refuse a `test.only`
  // left in a spec.
  const childEnv = playwrightProcessEnv({ CI: 'true', ...extraEnv })
  try {
    const authKeys = Object.keys(childEnv).filter(k => k.startsWith('AUTH_')).sort()
    const stamp = new Date().toISOString()
    const section = `=== spawn at ${stamp} (extraEnv keys: ${Object.keys(extraEnv).length}) ===\n${authKeys.length > 0 ? authKeys.join('\n') : '(no AUTH_* keys present)'}\n\n`
    writeFileInFolder(runDir, '.executor-spawn-env.txt', section, { append: true })
  } catch { /* best effort */ }

  // A narrowed check runs its own config, beside the run's, and names its
  // files. Its report folder starts empty, so nothing an earlier check left
  // is read as this one's.
  let args = ['playwright', 'test', `--config=${configFile}`]
  if (options.only) {
    const files = options.only.files.map(f => f.replace(/\\/g, '/'))
    const refused = files.find(f => !isNarrowableSpecFile(f))
    if (refused !== undefined || files.length === 0) {
      return { exitCode: null, signal: null, spawnError: new Error(`a narrowed check can't name ${refused === undefined ? 'no file' : `"${refused}"`}`), stderrTail: '' }
    }
    const checkConfig = configFile.replace(/\.ts$/, '') + '.check.ts'
    try {
      removeUnder(runOutputDir(runDir), path.join(runOutputDir(runDir), options.only.reportDir))
      writeFileInFolder(runDir, checkConfig, narrowedCheckConfigSource(configFile, options.only.reportDir))
    } catch (err) {
      return { exitCode: null, signal: null, spawnError: err instanceof Error ? err : new Error(String(err)), stderrTail: '' }
    }
    args = ['playwright', 'test', `--config=${checkConfig}`, ...files]
  } else if (options.reportDir) {
    // A full pass with its own report folder, which starts empty like a
    // narrowed check's.
    const passConfig = configFile.replace(/\.ts$/, '') + '.pass.ts'
    try {
      removeUnder(runOutputDir(runDir), path.join(runOutputDir(runDir), options.reportDir))
      writeFileInFolder(runDir, passConfig, narrowedCheckConfigSource(configFile, options.reportDir, { keepResultsReporter: true }))
    } catch (err) {
      return { exitCode: null, signal: null, spawnError: err instanceof Error ? err : new Error(String(err)), stderrTail: '' }
    }
    args = ['playwright', 'test', `--config=${passConfig}`]
  }

  // As the test user, inside the network fence, with only the run's
  // output places writable (`testUser.ts`). If that can't be set up, the
  // team's code doesn't start.
  let launch: TestLaunch
  try {
    launch = await prepareTestLaunch(runDir, options.runUser)
  } catch (err) {
    return { exitCode: null, signal: null, spawnError: err instanceof Error ? err : new Error(String(err)), stderrTail: '' }
  }
  const started = launch.wrap('npx', args)

  return await new Promise<PlaywrightRunResult>((resolve) => {
    const proc = spawn(started.command, started.args, {
      cwd: runDir,
      timeout: spawnTimeoutMs,
      stdio: 'pipe',
      env: { ...childEnv, ...launch.env },
      shell: true,
    })

    let stdoutBuffer = ''
    const begun = createTestBeginCounter(totalTests)
    // Keep only the last N chars of stderr — enough for the load/compile error
    // excerpt, bounded so a noisy run can't grow unbounded.
    const STDERR_CAP = 8000
    let stderrTail = ''

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString()
      let newlineIdx: number
      while ((newlineIdx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim()
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1)

        if (line.startsWith('TEST_PLAN:')) {
          try {
            const data = JSON.parse(line.slice('TEST_PLAN:'.length)) as { tests: StreamedTest[] }
            begun.plan(data.tests)
          } catch {
            // Ignore malformed lines
          }
        } else if (line.startsWith('TEST_BEGIN:')) {
          try {
            const started = begun.begin(JSON.parse(line.slice('TEST_BEGIN:'.length)) as StreamedTest)
            if (started) onTestBegin?.(started)
          } catch {
            // Ignore malformed lines
          }
        } else if (line.startsWith('TEST_STEP:')) {
          try {
            const data = JSON.parse(line.slice('TEST_STEP:'.length)) as StreamedStep
            onStepComplete?.(streamedStepToTestStep(data, runDir))
          } catch {
            // Ignore malformed lines
          }
        } else if (line.startsWith('TEST_RESULT:')) {
          try {
            const data = JSON.parse(line.slice('TEST_RESULT:'.length)) as StreamingTestResult
            onTestComplete(streamedResultToTestResult(data, runId, runDir))
          } catch {
            // Ignore malformed lines
          }
        }
      }
    })

    proc.stderr.on('data', (chunk: Buffer) => {
      const stderr = chunk.toString()
      // Always accumulate the bounded tail even when no onStderr
      // callback is wired, so the failure excerpt is available on the result.
      stderrTail = (stderrTail + stderr).slice(-STDERR_CAP)
      const trimmed = stderr.trim()
      if (trimmed && onStderr) onStderr(trimmed)
    })

    proc.on('close', (code, signal) => { launch.release(); resolve({ exitCode: code, signal, stderrTail }) })
    proc.on('error', (err) => { launch.release(); resolve({ exitCode: null, signal: null, spawnError: err, stderrTail }) })
  })
}
