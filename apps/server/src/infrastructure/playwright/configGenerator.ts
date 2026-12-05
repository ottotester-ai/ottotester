/**
 * PlaywrightConfigGenerator — generates playwright.config.ts for a test run.
 *
 * Each run needs its own Playwright configuration file in the runDir.
 * This generator creates a config that:
 * - Points to the correct test directory
 * - Sets up the base URL from the environment
 * - Configures reporters (JSON for parsing, HTML for debugging)
 * - Sets appropriate timeouts and retries
 */

// A setup step's budget is `max(floor, mainTimeout)`. Imported as a pure
// formula from the shared leaf package (not the domain re-export, which this
// infrastructure layer must not reach into) so the number rendered here is the
// same one the orchestrator names when a sign-in helper times out.
import { RUN_OUTPUT_FOLDER } from './runFolderNames.js'
import * as path from 'path'
import { resolveFixturesTimeoutMs } from '@ottotester/shared-types'
import { isFixtureTestFile } from './fixtureFilter.js'
import type { CopyRef } from '@server/db/models/plannedDataField.js'

/**
 * Resolve the effective per-action slow-motion (ms) for a run.
 * Slow-motion is a TEMPLATE setting: the template's value applies when set
 * (> 0); 0 / undefined means none, so the config generator omits
 * `launchOptions.slowMo`. Through Slice 2 a variant's stored value — then
 * briefly a deploy-level default — was also consulted; both were dropped so
 * a template's 0 unambiguously means "no slow-motion" (the operator's
 * "0 = no pause"), with no hidden source that could re-enable it.
 */
export function resolveSlowMotionMs(templateMs: number | undefined): number | undefined {
  return typeof templateMs === 'number' && templateMs > 0 ? templateMs : undefined
}

export interface PlaywrightConfigOptions {
  /** Base URL for the application under test */
  baseUrl: string
  /** Directory containing test files (relative to runDir) */
  testDir?: string
  /** Test timeout in ms (default: 30000) */
  timeout?: number
  /** Timeout for a setup step, sign-in or data, in ms. Supplied by the
   * caller because the floor is policy, not a Playwright detail — this
   * layer must not reach into `domain/` for it. Falls back to `timeout`,
   * which is the behavior from before the floor. */
  fixturesTimeout?: number
  /** Number of retries on failure (default: 0) */
  retries?: number
  /** Per-action timeout in ms. Normally derived — see `actionTimeoutFloor`
   * — so this is the explicit override for a caller that needs one. */
  actionTimeout?: number
  /** Floor for the derived per-action budget, in ms. Supplied by
   * the caller for the same reason as `fixturesTimeout`: the floor is
   * policy, not a Playwright detail, and this layer must not reach into
   * `domain/` for it. Absent falls back to the historical 10000, so a
   * caller that forgets degrades to today's behavior rather than to no
   * timeout at all. */
  actionTimeoutFloor?: number
  /** Navigation timeout in ms (default: 30000) */
  navigationTimeout?: number
  /** Per-assertion polling timeout in ms. When set,
   * renders as `expect: { timeout: <ms> }` on the top-level
   * `defineConfig({...})` block, controlling how long
   * `await expect(...)` assertions poll before failing. When
   * undefined, the block is omitted entirely — Playwright falls
   * back to its own built-in default (5000 ms). Operator-facing
   * field is named `assertionTimeout` on the Replay and Discover
   * templates; the orchestrator threads the value through here as
   * `expectTimeout` so the generator parameter name matches
   * Playwright's `expect` config key. */
  expectTimeout?: number
  /** Run in headless mode (default: true) */
  headless?: boolean
  /** Viewport width (default: 1920) — SINGLE SOURCE OF TRUTH */
  viewportWidth?: number
  /** Viewport height (default: 1080) — SINGLE SOURCE OF TRUTH */
  viewportHeight?: number
  /** IANA timezone, e.g. 'America/New_York'. Omit for Playwright default. */
  timezone?: string
  /** Locale, e.g. 'en-US'. Omit for Playwright default. */
  locale?: string
  /** Record video on failure */
  video?: 'off' | 'on' | 'retain-on-failure' | 'on-first-retry'
  /** Take screenshots */
  screenshot?: 'off' | 'on' | 'only-on-failure'
  /** Record trace */
  trace?: 'off' | 'on' | 'retain-on-failure' | 'on-first-retry'
  /** Browser to use */
  browser?: 'chromium' | 'firefox' | 'webkit'
  /** Number of parallel workers (default: 1 for deterministic runs) */
  workers?: number
  /** The sign-in steps this run runs, each in a project of its own, before
   * the projects that name it in `dependsOn`. A sign-in step whose spec is
   * in the run folder but isn't listed here doesn't run. Empty or omitted
   * when nothing in the run signs in. */
  signIns?: ReadonlyArray<PlaywrightSignIn>
  /** The run's groups: one Playwright project each, matching its spec files
   * by exact path (relative to the run folder, e.g.
   * `tests/make-the-employee-active.spec.ts`) and depending on the projects
   * named in `dependsOn`: the groups it needs first (ADR 0041) and the
   * sign-in steps its tests need. The main project leaves these files out
   * and depends on nothing. Plain data, worked out by the caller, so this
   * layer knows nothing about labels or logins. Empty or omitted leaves
   * every test in the main project. */
  runGroups?: ReadonlyArray<PlaywrightRunGroup>
  /** Milliseconds Playwright waits between actions.
   * Renders as `launchOptions.slowMo` on the use block when > 0.
   * Omit (or set 0) for the fast path — line is left out of the
   * generated config entirely so default behavior is unchanged for
   * variants that don't need slowing down. Useful for sites whose
   * backends rate-limit or anti-bot reject rapid-fire automated
   * traffic (USPTO TM Search, sam.gov, etc.). */
  slowMotionMs?: number
}

/** One run group as the config writes it: a project name, its spec files
 * (relative to the run folder), the projects it runs after, and, for an
 * own copy of a chain (ADR 0041), the copy (`copy`, `copyFor`). The copy
 * is written as the project's `metadata`, under the same keys, which a
 * spec reads through `test.info().project.metadata` and a reporter through
 * the project: the one way a run tells a copy's values and results apart.
 * A group with no copy writes no metadata. The helpers and reporters
 * emitted into the run folder are plain text and spell the keys out; their
 * tests check them. */
export interface PlaywrightRunGroup extends Partial<CopyRef> {
  name: string
  files: readonly string[]
  dependsOn: readonly string[]
}

/** One sign-in step as the config writes it: its project's name, its spec
 * file (relative to the run folder), and the projects it runs after, such
 * as another sign-in it needs. */
export interface PlaywrightSignIn {
  name: string
  file: string
  dependsOn: readonly string[]
}

/** What a sign-in step's project carries as `metadata`, so a reader of the
 * run's projects can tell one from a group, whatever either is named. */
const SIGN_IN_METADATA = '{ signIn: true }'

/** Whether a project's metadata says it is a sign-in step's. The one
 * reader, for the report's project list and the reporter's projects alike:
 * the walk that names what a run waited for (`failuresBefore`) stops at
 * one. */
export function isSignInProjectMetadata(metadata: unknown): boolean {
  return (metadata as { signIn?: unknown } | undefined)?.signIn === true
}

/** How every cleanup copy of a script is named: the copy the run writes
 * beside a script, once the pass's tests are done, to remove what a test
 * other tests need made (`writePrerequisiteCleanupSpecs`). Beside the
 * script, so its imports need no change. Only the cleanup step's config
 * (`cleanupConfigSource`) runs these files; every project of the run's own
 * config leaves them out. A planned file name is kebab case, so none
 * starts with an underscore. */
export const CLEANUP_COPY_PREFIX = '_cleanup-'

/** `CLEANUP_COPY_PREFIX` as a regex literal for a generated config: any
 * spec file whose name starts with it, in any folder, with either path
 * separator. */
const CLEANUP_COPY_MATCH = `/[\\\\/]${CLEANUP_COPY_PREFIX}[^\\\\/]*\\.spec\\.ts$/`

/** The repository copy's saved mirrors, as a regex literal for a generated
 * config: `_cases` (each test's file and script), and `_shared`, a folder
 * of a team's files that a copy made while OttoTester ran imported tests
 * may hold until its next sync removes it. The run folder is that copy's
 * worktree, so no project may collect either. A project's own `testIgnore`
 * replaces the top-level one, so every project lists it. */
const MIRRORS_IGNORE = `/[\\\\/]_(?:cases|shared)[\\\\/]/`

/** `MIRRORS_IGNORE` with `_fixtures`, for the main project, which leaves
 * setup steps to their own projects. */
const FIXTURES_AND_MIRRORS_IGNORE = `/[\\\\/]_(?:fixtures|cases|shared)[\\\\/]/`

/** A regex literal for a generated config that matches one file in the
 * run folder exactly, with either path separator: `tests/admin/x.spec.ts`
 * becomes `/(?:^|[\\/])tests[\\/]admin[\\/]x\.spec\.ts$/`. Only plain
 * names are allowed in the path, so nothing in it can act as a pattern. */
function exactFileMatch(file: string): string {
  const parts = file.split(/[\\/]/).filter(p => p !== '')
  if (parts.length === 0 || parts.some(p => p === '.' || p === '..' || !/^[\w.-]+$/.test(p))) {
    throw new Error(`not a file in the run folder: "${file}"`)
  }
  return `/(?:^|[\\\\/])${parts.map(p => p.replace(/\./g, '\\.')).join('[\\\\/]')}$/`
}

/** The cleanup step's config file, in the run folder beside the run's
 * own. */
export const CLEANUP_CONFIG_FILE = 'cleanup.config.ts'

/**
 * The config of the cleanup step the run starts once a pass's tests are
 * done, for the tests other tests need. It imports the pass's own config
 * (`mainConfigFile`) and keeps its settings and the main project's browser
 * settings, so the copies run as their tests did, then runs only the
 * cleanup copies (`copyFiles`, relative to the run folder) in the order
 * given: one project per copy, each waiting for the one before, so a leave
 * request goes before its employee whatever folder each script sits in.
 * A copy's stand-in test never fails (`takeOverCleanup` throws nothing),
 * so the chain never skips one that way.
 *
 * It has no sign-in project: the copies use the sign-in sessions the pass
 * saved, so the step never signs in again. None of the run's reporters,
 * so nothing it runs is a result, a count or a report: what it did is in
 * the tests' evidence files. Its own output folder, since Playwright
 * empties a run's output folder when it starts, and the pass's traces are
 * still to be read.
 */
export function cleanupConfigSource(mainConfigFile: string, projectName: string, copyFiles: readonly string[]): string {
  if (!/^[\w.-]+\.ts$/.test(mainConfigFile)) throw new Error(`not a config file in the run folder: "${mainConfigFile}"`)
  // Each project sets its own `testIgnore`: the pass's config, spread in
  // below, ignores every cleanup copy at the top level.
  const projects = copyFiles.map((file, i) => `    {
      name: ${quoted(`Cleanup ${i + 1}`)},
      testMatch: [${exactFileMatch(file)}],
      testIgnore: [],
      use: { ...(main?.use ?? {}) },${i > 0 ? `
      dependencies: [${quoted(`Cleanup ${i}`)}],` : ''}
    },`).join('\n')
  return `import { defineConfig } from '@playwright/test';
import base from ${quoted(`./${mainConfigFile.replace(/\.ts$/, '')}`)};

/**
 * The cleanup step OttoTester runs after a pass, for the tests other
 * tests need. Generated on each run; do not edit.
 */
const main = (base.projects ?? []).find((p) => p.name === ${quoted(projectName)});

export default defineConfig({
  ...base,
  reporter: [['list']],
  outputDir: '${RUN_OUTPUT_FOLDER}/cleanup-results/',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  projects: [
${projects}
  ],
});
`
}

/** The own copy a project's metadata names, as this config writes it, or
 * undefined for the shared run. The one reader, for the report's project
 * list and the reporter's projects alike. */
export function copyOfProjectMetadata(metadata: unknown): CopyRef | undefined {
  const meta = metadata as Partial<Record<keyof CopyRef, unknown>> | undefined
  if (typeof meta?.copy !== 'string' || meta.copy === '') return undefined
  return { copy: meta.copy, copyFor: typeof meta.copyFor === 'string' && meta.copyFor ? meta.copyFor : meta.copy }
}

/** `copyOfProjectMetadata` as plain JavaScript, for the two reporters a
 * run loads, which can't import it: the streaming reporter and the results
 * reporter both paste this one snippet. Its test checks it agrees with the
 * function above. */
export const COPY_OF_PROJECT_METADATA_JS = `function copyOfProjectMetadata(meta) {
  const copy = meta && meta.copy
  if (typeof copy !== 'string' || copy === '') return undefined
  return { copy: copy, copyFor: typeof meta.copyFor === 'string' && meta.copyFor ? meta.copyFor : copy }
}`

/** The source of a regex literal that matches exactly one spec file, by
 * its path under the run folder, with either path separator. Exact so a
 * file of the same name elsewhere, such as the saved copy under `_cases/`,
 * is never put in the group. */
export function specFileMatcherSource(file: string): string {
  const sep = '[\\\\/]'
  const segments = file.split(/[\\/]+/).filter(Boolean).map(seg => seg.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
  return `/${sep}${segments.join(sep)}$/`
}

/** The run config's reporter that saves each test's result and the run's
 * totals to the database. A narrowed check leaves it out
 * (`narrowedCheckConfigSource`). */
const RESULTS_REPORTER = './results-reporter.cjs'

/** A string for a single-quoted literal in the generated config. A line
 * break in a role or a test's name is a space, since a quoted string can't
 * hold one. */
function quoted(value: string): string {
  return `'${value.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * Generate a playwright.config.ts file content.
 */
/**
 * Default viewport applied when no override is passed. Single source of
 * truth — import these anywhere else that needs to report the effective
 * viewport (e.g. activity log pre-run header) so we don't duplicate the
 * literal numbers across files.
 */
export const DEFAULT_VIEWPORT_WIDTH = 1280
export const DEFAULT_VIEWPORT_HEIGHT = 720

/**
 * Browser context defaults — single source of truth so anything that
 * spins up a browser context (the generated playwright.config below,
 * the auth module's ephemeral browser, the variant scanner) presents
 * the same fingerprint to remote servers. UA mismatches between the
 * MCP browser and our ephemeral auth browser would invalidate
 * fingerprint-bound sessions.
 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'

export const DEFAULT_EXTRA_HEADERS: Record<string, string> = {
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-CH-UA': '"Google Chrome";v="125", "Chromium";v="125", "Not.A/Brand";v="24"',
  'Sec-CH-UA-Mobile': '?0',
  'Sec-CH-UA-Platform': '"Windows"',
}

/**
 * Browser engine → Playwright device descriptor. The generated
 * Playwright config selects a device per project; this map keeps every
 * project block in sync with the browser choice, so a sign-in step runs on
 * the same engine as the tests that use its session.
 */
export const BROWSER_TO_DEVICE: Record<'chromium' | 'firefox' | 'webkit', string> = {
  chromium: 'Desktop Chrome',
  firefox: 'Desktop Firefox',
  webkit: 'Desktop Safari',
}

/**
 * Project name for the generated `playwright.config.ts`.
 * Also surfaces verbatim in the patched HTML report's "Browser: <X>"
 * header. Casing matches the rest of the UI (BrowserSelect.tsx uses
 * "WebKit", not "Webkit") — a naive `charAt(0).toUpperCase()` would
 * emit the wrong casing for WebKit specifically.
 *
 * Load-bearing at runtime, not display-only: Playwright matches
 * projects by exact string when callers pass `--project <name>` or the
 * MCP planner calls `planner_setup_page({ project: <name> })`. Any
 * agent prompt that hardcodes a project name (today: planner.ts asks
 * for `"Chromium"`) MUST match the value emitted here, or runs fail
 * with "Project <name> not found". The deferred Firefox/WebKit planner
 * support (see issue tracker) needs to thread the configured project
 * name through the planner prompt rather than hardcoding it.
 */
export const BROWSER_TO_PROJECT_NAME: Record<'chromium' | 'firefox' | 'webkit', string> = {
  chromium: 'Chromium',
  firefox: 'Firefox',
  webkit: 'WebKit',
}

/** What joins the browser to a group's name in a project name. */
const BROWSER_GROUP_SEPARATOR = ' · '

/**
 * A run group's or sign-in step's Playwright project name: the browser,
 * then the group's own name, such as "Firefox · Sign in as Applicant".
 * The report shows a test's project name on its badge, so without the
 * browser a test with a sign-in or prerequisites never says where it ran.
 *
 * The one formatter, for every project name and dependency name the config
 * writes and for the project generation's setup runs under: Playwright
 * matches all of them by exact name, so a second spelling would break a
 * dependency or a setup. The domain graph keeps its own labels; the
 * browser is added here, where names are handed to Playwright. The main
 * project keeps the browser's name alone (`BROWSER_TO_PROJECT_NAME`).
 */
export function browserGroupProjectName(browser: keyof typeof BROWSER_TO_PROJECT_NAME, groupName: string): string {
  return `${BROWSER_TO_PROJECT_NAME[browser]}${BROWSER_GROUP_SEPARATOR}${groupName}`
}

/**
 * Map the operator-facing capture knobs ('off' / 'on-failure' /
 * 'always') on a Run Template to the Playwright config values
 * (`trace`, `screenshot` and `video`).
 *
 * Lives in this module — not inlined at each callsite — because
 * three separate writers used to inline this mapping (orchestrator
 * scaffold, orchestrator post-plan rewrite, scriptWriter for
 * replay/heal) and one of them (scriptWriter) had a wrong default
 * (`'on-first-retry'` instead of `'retain-on-failure'`) that meant
 * setting `captureTrace = 'on-failure'` on a Replay Template
 * produced a config that effectively never traced (Playwright's
 * `'on-first-retry'` only fires on a retry attempt, and the
 * generated configs default `retries: 0`). Going
 * forward, all three callsites go through `mapCaptureSettings` so
 * the mapping can't drift again.
 *
 * `undefined` on either knob falls back to the value the config
 * generator would have emitted before this knob existed — so the
 * function is safe to call with a partial template that lacks a
 * field. Trace default: `'retain-on-failure'` (matches the
 * `options.trace` fallback inside `generatePlaywrightConfig`, which
 * is also `'retain-on-failure'` — keep both in sync). Screenshot
 * default: `'only-on-failure'` (matches the `options.screenshot`
 * fallback inside `generatePlaywrightConfig`).
 */
export type CaptureTrace = 'off' | 'on-failure' | 'always'
export type CaptureScreenshot = 'off' | 'on-failure' | 'always'
export type CaptureVideo = 'off' | 'on-failure' | 'always'

export function mapCaptureSettings(input: {
  captureTrace?: CaptureTrace
  captureScreenshot?: CaptureScreenshot
  /** Applies to ordinary tests only: sign-in and data-setup projects set
   * `video: 'on'` themselves (`projectsBlock`). Default `'retain-on-failure'`,
   * the `options.video` fallback in `generatePlaywrightConfig`. */
  captureVideo?: CaptureVideo
  /** Console/network reporting flags. When either is on, console
   * and network errors must be captured for EVERY test, pass or fail — and
   * the only source for a passing test is a retained trace. So either flag
   * forces `trace: 'on'`, overriding `captureTrace` (including an explicit
   * 'off'): asking for error capture IS asking for the trace it needs. The
   * flags are opt-in (default off), so this only fires when a template
   * deliberately turned one on. */
  reportConsoleErrors?: boolean
  reportNetworkErrors?: boolean
}): {
  trace: 'off' | 'on' | 'retain-on-failure' | 'on-first-retry'
  screenshot: 'off' | 'on' | 'only-on-failure'
  video: 'off' | 'on' | 'retain-on-failure'
} {
  let trace: 'off' | 'on' | 'retain-on-failure' | 'on-first-retry' = 'retain-on-failure'
  if (input.captureTrace === 'off') trace = 'off'
  else if (input.captureTrace === 'always') trace = 'on'
  // `captureTrace === 'on-failure'` (the default) maps to
  // `'retain-on-failure'` via the initialization above — this is the
  // bug fix vs. scriptWriter.ts's old `'on-first-retry'` default.

  // Error reporting needs a trace per test (pass or fail) → force 'on'.
  if (input.reportConsoleErrors || input.reportNetworkErrors) trace = 'on'

  let screenshot: 'off' | 'on' | 'only-on-failure' = 'only-on-failure'
  if (input.captureScreenshot === 'off') screenshot = 'off'
  else if (input.captureScreenshot === 'always') screenshot = 'on'

  let video: 'off' | 'on' | 'retain-on-failure' = 'retain-on-failure'
  if (input.captureVideo === 'off') video = 'off'
  else if (input.captureVideo === 'always') video = 'on'

  return { trace, screenshot, video }
}

export function generatePlaywrightConfig(options: PlaywrightConfigOptions): string {
  const testDir = options.testDir || 'tests'
  const timeout = options.timeout || 30000
  // A sign-in must never get less than a normal test. The caller
  // supplies the floor; absent one, behavior is unchanged.
  const fixturesTimeout = resolveFixturesTimeoutMs(options.fixturesTimeout, timeout)
  const retries = options.retries || 0
  // Derived, not configured. No caller ever passed
  // `actionTimeout`, so every click and fill gave up after 10s however
  // the operator set the run's timeouts — Run and fix raises the page
  // budget to 60s and the assertion budget to 15s, and neither reached
  // the step that actually waits for an element. The assertion timeout
  // answers the same question as the action timeout (how long does one
  // step wait for the page), so it drives both, floored so nobody's
  // action budget drops below what it has today. Same `Math.max` shape
  // as `fixturesTimeout` two lines up, for the same reason.
  // A POSITIVE explicit override only. `0` is Playwright's "wait forever",
  // and nothing here asks for a way to disable the budget — the previous
  // `|| 10000` swallowed a zero, and switching to `??` would have started
  // emitting it. Negative is meaningless. Both fall through to the
  // derived value rather than silently becoming the config. (This
  // matches how `expectTimeout` treats 0 two lines down.)
  const explicitActionTimeout =
    typeof options.actionTimeout === 'number' && options.actionTimeout > 0
      ? options.actionTimeout
      : undefined
  const actionTimeout = explicitActionTimeout
    ?? Math.max(options.expectTimeout ?? 0, options.actionTimeoutFloor ?? 10000)
  const navigationTimeout = options.navigationTimeout || 30000
  const headless = options.headless !== false
  const viewportWidth = options.viewportWidth || DEFAULT_VIEWPORT_WIDTH
  const viewportHeight = options.viewportHeight || DEFAULT_VIEWPORT_HEIGHT
  const video = options.video || 'retain-on-failure'
  const screenshot = options.screenshot || 'only-on-failure'
  const trace = options.trace || 'retain-on-failure'
  const browser = options.browser || 'chromium'
  const device = BROWSER_TO_DEVICE[browser]
  // Use the explicit project-name map so casing matches the rest of
  // the UI (e.g. "WebKit", not "Webkit"). Load-bearing at runtime —
  // see `BROWSER_TO_PROJECT_NAME` jsdoc for why agent prompts must
  // match this value exactly.
  const projectName = BROWSER_TO_PROJECT_NAME[browser]
  const workers = options.workers || 1
  // A group with no files would be an empty project; leave it out.
  const runGroups = (options.runGroups ?? []).filter(g => g.files.length > 0)
  const signIns = options.signIns ?? []
  const localeLine = options.locale ? `\n    locale: '${options.locale}',` : ''
  const timezoneLine = options.timezone ? `\n    timezoneId: '${options.timezone}',` : ''
  // Render launchOptions.slowMo only when slowMotionMs is set and > 0.
  // Omitting the launchOptions block entirely on the fast path keeps the
  // default behavior unchanged for variants that don't need slowing down.
  const slowMoMs = options.slowMotionMs && options.slowMotionMs > 0 ? options.slowMotionMs : 0
  const slowMoLine = slowMoMs > 0 ? `\n    launchOptions: { slowMo: ${slowMoMs} },` : ''
  // Per-assertion polling timeout (`await expect(...)`).
  // Emitted as a top-level `expect: { timeout: <ms> }` block on the
  // `defineConfig({...})` only when the value is set; absent value
  // falls through to Playwright's own built-in default (5000 ms)
  // so the rendered output is byte-identical to older configs
  // for callers that don't pass `expectTimeout`. Defensive guard:
  // a 0 or negative value (UI bug / stale data) is treated as the
  // omit path rather than emitting nonsense like `timeout: 0`
  // (which Playwright treats as "no timeout" — almost never what
  // the operator meant). Same defensive shape as `slowMotionMs`.
  const expectTimeoutMs = options.expectTimeout && options.expectTimeout > 0 ? options.expectTimeout : 0
  const expectBlock = expectTimeoutMs > 0 ? `\n  expect: { timeout: ${expectTimeoutMs} },` : ''
  // UA + Sec-CH-UA are Chrome-specific; emitting them under a Firefox
  // or WebKit project creates a fingerprint mismatch (engine reports
  // Firefox while headers say Chrome) that WAFs flag and that some
  // sites use to route. For non-Chromium engines we omit the custom
  // UA (Playwright's defaults present the right engine) and keep only
  // Accept-Language. The Chrome UA override + Sec-CH-UA hint set is
  // only needed for Chromium because of the well-known headless-Chrome
  // UA leak that WAFs (CloudFront / Cloudflare / Akamai) block on.
  const userAgentLine = browser === 'chromium'
    ? `\n    userAgent: '${DEFAULT_USER_AGENT}',`
    : ''
  const extraHeadersBlock = browser === 'chromium'
    ? `
    // Client-hints headers sent by real Chrome but missing from headless.
    // CloudFront and Cloudflare specifically check for these.
    // Mirrors DEFAULT_EXTRA_HEADERS.
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-CH-UA': '"Google Chrome";v="125", "Chromium";v="125", "Not.A/Brand";v="24"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Windows"',
    },`
    : `
    // Firefox/WebKit don't send Sec-CH-UA-* headers — including them
    // here would mismatch the engine and tip off bot-detection that
    // routes on header consistency. Accept-Language stays for locale
    // preference; everything else is left to Playwright defaults.
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
    },`

  return `import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright configuration generated by OttoTester.
 * Do not edit manually — regenerated on each run.
 */
export default defineConfig({
  testDir: '${testDir}',
  // Skip the per-app git repo's canonical test materializations
  // (tests/_cases/<variant>/...). Those files mirror Mongo state at
  // each phase boundary; the runtime executes the writer-side
  // tests/*.spec.ts files emitted by the generator.
  testIgnore: [${MIRRORS_IGNORE}, ${CLEANUP_COPY_MATCH}],
  timeout: ${timeout},
  retries: ${retries},
  workers: ${workers},${expectBlock}

  // Fail the build on CI if you accidentally left test.only in the source code
  forbidOnly: !!process.env.CI,

  // Reporter configuration
  //
  // - \`json\`/\`html\`: parsing + debugging artifacts (unchanged).
  // - \`streaming-reporter.cjs\`: per-test stdout stream the orchestrator
  //   reads to update in-memory progress + WebSocket broadcasts.
  // - \`results-reporter.cjs\`: saves per-test \`TestExecution\` and
  //   per-run \`RunExecutionSummary\` docs, through the server's results
  //   route, for the AUT regression dashboard. Self-contained CJS file emitted by the orchestrator
  //   alongside the streaming reporter. Reads scope from \`OTTOTESTER_*\`
  //   env vars; gracefully no-ops when those are missing.
  reporter: [
    ['json', { outputFile: '${RUN_OUTPUT_FOLDER}/results.json' }],
    ['html', { outputFolder: '${RUN_OUTPUT_FOLDER}/html-report', open: 'never' }],
    ['./streaming-reporter.cjs'],
    ['${RESULTS_REPORTER}'],
  ],

  // Shared settings for all projects
  use: {
    baseURL: '${options.baseUrl}',
    headless: ${headless},

    // Viewport
    viewport: { width: ${viewportWidth}, height: ${viewportHeight} },${localeLine}${timezoneLine}${slowMoLine}

    // Timeouts
    actionTimeout: ${actionTimeout},
    navigationTimeout: ${navigationTimeout},

    // Artifacts
    video: '${video}',
    screenshot: '${screenshot}',
    trace: '${trace}',

    // Ignore HTTPS errors (useful for local/staging environments)
    ignoreHTTPSErrors: true,${userAgentLine}${extraHeadersBlock}
  },

  // Project configuration
${projectsBlock({ signIns, runGroups, device, browser, projectName, fixturesTimeout })}

  // Output directory for test artifacts: inside the one folder test code
  // may write (\`runOutputDir\`).
  outputDir: '${RUN_OUTPUT_FOLDER}/test-results/',
});
`
}

/**
 * The run's `projects` block, the one builder of it.
 *
 * Each sign-in step the run needs is a project of its own, and each run
 * group (ADR 0041) another, depending on the projects it needs first. So
 * Playwright runs what a test needs before it and, when one fails, skips
 * only the projects that depend on it. The main project runs every other
 * test and depends on nothing: a test that needs no sign-in never waits for
 * one. It leaves the grouped files out, matched by exact path, so no spec
 * runs twice, and everything under `_fixtures/`, so a sign-in or data setup
 * step no project here names doesn't run though its file is in the folder.
 *
 * A setup step, sign-in or data, gets its OWN budget and full artifacts,
 * never just the main ones. A real federated sign-in is two page loads and
 * three form submissions against a third party; ordinary tests are not. An
 * operator tuning the main timeout down for fast feedback would otherwise
 * starve login, and the failure reads only "Test timeout of Nms exceeded",
 * which looks like a broken credential, not a config value. And a "passing"
 * sign-in that didn't actually sign in is hard to diagnose without its
 * video and screenshots. A group of prerequisite tests runs like any test.
 *
 * Every project lists the saved mirrors in its own `testIgnore`
 * (`MIRRORS_IGNORE`): a setup step's saved copy sits at
 * `_cases/<variantId>/_fixtures/<name>.spec.ts`, which would otherwise run
 * the same sign-in twice.
 */
function projectsBlock(opts: {
  signIns: ReadonlyArray<PlaywrightSignIn>
  runGroups: ReadonlyArray<PlaywrightRunGroup>
  device: string
  browser: keyof typeof BROWSER_TO_PROJECT_NAME
  projectName: string
  fixturesTimeout: number
}): string {
  const { signIns, runGroups, device, browser, projectName, fixturesTimeout } = opts
  const named = (name: string) => quoted(browserGroupProjectName(browser, name))
  const setupStepSettings = `
      timeout: ${fixturesTimeout},
      use: {
        ...devices['${device}'],
        video: 'on',
        screenshot: 'on',
        trace: 'on',
      },`
  const testSettings = `
      use: { ...devices['${device}'] },`
  const dependencies = (names: readonly string[]) => (names.length > 0 ? `
      dependencies: [${names.map(named).join(', ')}],` : '')
  // A file runs in each copy's group as well as the shared one, but is
  // left out of the main project once.
  const grouped = [...new Set(runGroups.flatMap(g => g.files.map(specFileMatcherSource)))]
  const blocks: string[] = []
  for (const s of signIns) {
    blocks.push(`    {
      name: ${named(s.name)},
      testMatch: [${specFileMatcherSource(s.file)}],
      testIgnore: [${MIRRORS_IGNORE}],${dependencies(s.dependsOn)}
      metadata: ${SIGN_IN_METADATA},${setupStepSettings}
    },`)
  }
  for (const g of runGroups) {
    const isSetupGroup = g.files.every(f => isFixtureTestFile(`/${f}`))
    const metadata = g.copy
      ? `
      metadata: { copy: ${quoted(g.copy)}, copyFor: ${quoted(g.copyFor ?? g.copy)} },`
      : ''
    blocks.push(`    {
      name: ${named(g.name)},
      testMatch: [${g.files.map(specFileMatcherSource).join(', ')}],
      testIgnore: [${MIRRORS_IGNORE}],${dependencies(g.dependsOn)}${metadata}${isSetupGroup ? setupStepSettings : testSettings}
    },`)
  }
  blocks.push(`    {
      name: '${projectName}',
      testIgnore: [${[FIXTURES_AND_MIRRORS_IGNORE, CLEANUP_COPY_MATCH, ...grouped].join(', ')}],${testSettings}
    },`)
  return `  projects: [
${blocks.join('\n')}
  ],`
}

/**
 * The config of a narrowed check: the run's own config with its reports
 * moved to `reportDir`, a folder relative to the run's output folder
 * (`runOutputDir`). Results go to
 * `reportDir/results.json`, the HTML report to `reportDir/html-report`,
 * and attachments and traces to `reportDir/test-results`, so the run's own
 * stay as its last full pass left them. Every reporter comes from the
 * run's config, so one added there runs here too, except the results
 * reporter, which saves the run's history and totals: a check of a few
 * tests must never replace them. Written beside the run's config and
 * importing it, so every other setting, the projects and their
 * dependencies included, is the run's.
 *
 * A later data row's pass uses the same config with
 * `keepResultsReporter`: its results are the run's, saved apart from the
 * first row's, and its reports go to the row's own folder, so no row's
 * trace, screenshot, video or report replaces another's.
 */
export function narrowedCheckConfigSource(
  baseConfigFile: string,
  reportDir: string,
  opts: { keepResultsReporter?: boolean } = {},
): string {
  const base = `./${path.posix.basename(baseConfigFile.replace(/\\/g, '/')).replace(/\.ts$/, '')}`
  // The folder is named inside the output folder, the only place test
  // code may write.
  const dir = `${RUN_OUTPUT_FOLDER}/${reportDir.replace(/\\/g, '/').replace(/\/+$/, '')}`
  const reporterFilter = opts.keepResultsReporter ? '' : `
    .filter(([name]: any[]) => name !== ${quoted(RESULTS_REPORTER)})`
  return `import base from ${quoted(base)};

// ${opts.keepResultsReporter ? 'A pass of this run with its own report folder' : 'A narrowed check of this run'} (generated by OttoTester; see
// narrowedCheckConfigSource). Its reports go to their own folder.
const reporters = (Array.isArray(base.reporter) ? base.reporter : [base.reporter])
  .filter(Boolean)
  .map((r: any) => (Array.isArray(r) ? r : [r]));
export default {
  ...base,
  outputDir: ${quoted(`${dir}/test-results`)},
  reporter: reporters${reporterFilter}
    .map(([name, options]: any[]) =>
      name === 'json' ? [name, { ...options, outputFile: ${quoted(`${dir}/results.json`)} }]
      : name === 'html' ? [name, { ...options, outputFolder: ${quoted(`${dir}/html-report`)} }]
      : options === undefined ? [name] : [name, options]),
};
`
}

/**
 * Generate a minimal config for quick validation runs.
 */
export function generateMinimalConfig(baseUrl: string): string {
  return generatePlaywrightConfig({
    baseUrl,
    timeout: 15000,
    retries: 0,
    video: 'off',
    screenshot: 'only-on-failure',
    trace: 'off',
    workers: 1,
  })
}

/**
 * Generate a debug-friendly config with full artifacts.
 */
export function generateDebugConfig(baseUrl: string): string {
  return generatePlaywrightConfig({
    baseUrl,
    timeout: 60000,
    retries: 0,
    headless: false,
    video: 'on',
    screenshot: 'on',
    trace: 'on',
    workers: 1,
  })
}
