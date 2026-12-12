/**
 * The shape of a run log line a tester reads, and the fixed words for a
 * test that didn't end well.
 *
 * Every such line starts with a stage word and a result word from the fixed
 * lists below, then names the test and the plan step where they apply, then
 * says what happened and what to do next, in fixed words:
 *
 *   run · failed · test: Filter loans by date · step 2: Open the loans page · the page didn't load · check the page's address in step 2
 *
 * A line may also carry what happened in the words of whoever said it: a
 * failed test's Playwright error, a compiler's message, the AI supplier's
 * error. That text goes after the fixed words, on lines of its own, with
 * its line breaks kept (`RunLogParts.text`), so a code frame still reads as
 * one. The fixed words come first either way, so the filters keep working.
 * The run log masks secrets and trims server paths out of every line in one
 * place (`maskForRunLog`), this text included. The other runners build
 * their lines here, so the words stay the same everywhere.
 *
 * What a line may hold: ADR 0048, docs/adrs/README.md#0048-what-the-run-log-records.
 */
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'
import { planStepOfTitle, type PlanStepWords } from '@server/application/scriptProcessing/outputChecks.js'
import type { TestResult } from '@server/types/index.js'
import { RUN_LOG_RESULTS, RUN_LOG_STAGES, type RunLogResult, type RunLogStage, type RunLogWords } from '@ottotester/shared-types'
import { healthDestinationOf, type ResultScriptMaps } from './healthUpdater.js'
import { ModelUnavailableError } from '@server/application/modelVerification/availability.js'
import { LlmGateTimeoutError, supplierErrorText } from '@server/infrastructure/llm/index.js'
import { maskKeyShapes } from '@server/infrastructure/crypto/sanitizeBearers.js'
import { CUT_MARKER, wasCut } from '@server/infrastructure/cutText.js'
import { maskActiveSecrets } from '@server/infrastructure/observability/redaction.js'
import { stripAnsi } from './ansi.js'
import { MAX_ERROR_MESSAGE_BYTES } from '@server/infrastructure/playwright/resultsReporter.js'
import type { TestStepDone } from '@server/infrastructure/playwright/index.js'
import { ExtractorNoAnswerError } from '@server/domain/hints/index.js'

// The fixed lists, shared with the run log screen.
export { RUN_LOG_STAGES, RUN_LOG_RESULTS }
export type { RunLogStage, RunLogResult, RunLogWords }

/** A plan step as a line names it; one the plan doesn't have; or a step of
 * a test whose plan wasn't found. Never the script's own step title: a
 * script can hold any text, values among it. */
export type LineStep = { number?: number; words: string } | 'not-in-plan' | 'no-plan'

/** Plan step words are cut to this many characters in a line. */
const STEP_WORDS_LIMIT = 120

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

function stepSaid(step: LineStep): string {
  if (step === 'not-in-plan') return 'a step not in the plan'
  if (step === 'no-plan') return "a step of this test (its plan wasn't found)"
  const words = oneLine(step.words)
  const cut = words.length > STEP_WORDS_LIMIT ? `${words.slice(0, STEP_WORDS_LIMIT - 1)}…` : words
  if (step.number === undefined) return cut ? `the step "${cut}"` : 'a step'
  return cut ? `step ${step.number}: ${cut}` : `step ${step.number}`
}

/** What a run log line is built from. */
export type RunLogParts = {
  stage: RunLogStage
  result: RunLogResult
  test?: string
  step?: LineStep
  said?: readonly string[]
  /** What happened in the words of whoever said it (`errorText`), shown
   * under the line's words with its line breaks kept. */
  text?: string
}

/** One run log line: the stage and result words, then the test, the step,
 * and what is said, joined by " · ". Its `text`, when there is one, goes on
 * the lines after, as it was written. */
export function runLogLine(parts: RunLogParts): string {
  const words = [
    parts.stage,
    parts.result,
    ...(parts.test ? [`test: ${oneLine(parts.test)}`] : []),
    ...(parts.step ? [stepSaid(parts.step)] : []),
    ...(parts.said ?? []).map(oneLine).filter(Boolean),
  ].join(' · ')
  return parts.text ? `${words}\n${parts.text}` : words
}

/* ── Text in someone else's words ───────────────────────────────────── */

/** The most characters of someone else's text one line shows: what a
 * saved test result keeps of its error, so a saved error shows whole. */
export const LINE_TEXT_LIMIT = MAX_ERROR_MESSAGE_BYTES


/**
 * An error's own text as a line shows it: without color codes, with its
 * line breaks, anything shaped like a key masked (`maskKeyShapes`), and cut
 * to `LINE_TEXT_LIMIT`. Every kind of error text the log or the run's saved
 * reason shows comes through here: a test's, a compiler's, a supplier's.
 * The key mask is a second layer under the exact match every line gets
 * (`maskForRunLog`): an error can echo a key the run never held, and a
 * key shown is worse than a token masked by mistake.
 *
 * A cut says where the rest is only when that is true:
 * `fullTextInRunFiles` when the run's own files (its Playwright report)
 * hold the whole text. A text already cut before it got here, with the
 * shared marker (`wasCut`), is marked the same way. Undefined for an empty
 * text.
 */
export function errorText(text: string | undefined | null, fullTextInRunFiles: boolean): string | undefined {
  if (!text) return undefined
  // Masked before it is cut (the run's secrets, then key shapes), so a cut
  // never leaves the start of a secret showing.
  let body = maskKeyShapes(maskActiveSecrets(stripAnsi(text))).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '')
  let cut = false
  if (wasCut(body)) {
    body = body.slice(0, -CUT_MARKER.length).trimEnd()
    cut = true
  }
  if (body.length > LINE_TEXT_LIMIT) {
    body = body.slice(0, LINE_TEXT_LIMIT).trimEnd()
    cut = true
  }
  if (!body) return undefined
  if (!cut) return body
  return `${body}… ${fullTextInRunFiles ? "(cut: the full text is in the run's files)" : '(cut)'}`
}

/**
 * What an AI supplier said about a failed call: the supplier's own text
 * (`supplierErrorText`), cut with the shared marker when it is long. A
 * line shows it through `errorText`, which masks key shapes and says
 * "(cut)". Undefined when it said nothing.
 */
export function supplierSaid(err: unknown): string | undefined {
  const said = supplierErrorText(err).trim()
  return said ? `The AI supplier said: ${said}` : undefined
}

/**
 * `text` with the server's folders taken out of its paths, so a path reads
 * from the run's folder (`tests/login.spec.ts:12`) and the server's layout
 * stays private. Pure: `maskForRunLog` calls it on every line.
 *
 * Two steps:
 *   1. The run's folder and the server's working folder are cut from the
 *      front of any path, everywhere in the text. The run's folder goes
 *      first, since it can sit inside the working folder. A folder of one
 *      character (`/`) is never cut.
 *   2. Any other absolute path left in the error text under a line, which
 *      starts on the line after the line's words, is cut to its file name,
 *      such as a browser under `/ms-playwright`. A path is one of at least
 *      two parts that ends in a file name with an extension, or one of at
 *      least three parts. Only the error text is touched: a line's own
 *      words can hold a page's path a tester wrote, such as `/loans/2`,
 *      and that must read as written.
 */
export function trimServerPaths(text: string, runDir: string | undefined, serverDir: string = process.cwd()): string {
  if (!text) return text
  const roots = [...new Set([runDir, serverDir].filter((r): r is string => typeof r === 'string' && r.length > 1))]
    .map(r => r.replace(/[\\/]+$/, ''))
    .sort((a, b) => b.length - a.length)
  let out = text
  for (const root of roots) {
    for (const sep of ['/', '\\']) {
      const prefix = `${root}${sep}`
      if (out.includes(prefix)) out = out.split(prefix).join('')
    }
  }
  const breakAt = out.indexOf('\n')
  if (breakAt === -1) return out
  return out.slice(0, breakAt + 1) + toFileNames(out.slice(breakAt + 1))
}

/** An absolute path, Unix or Windows, standing on its own: at the start of
 * a line or after a space, a quote, a bracket or `=`, never inside an
 * address (`https://host/a/b.js`, where a letter comes before it). */
const ABSOLUTE_PATH = /(^|[\s"'`(\[=])((?:\/[\w.@+~-]+){2,}|[A-Za-z]:\\(?:[^\\\s"'`:]+\\)*[^\\\s"'`:]+)/gm

/** Every absolute path in `text` cut to its file name (`trimServerPaths`). */
function toFileNames(text: string): string {
  return text.replace(ABSOLUTE_PATH, (whole, before: string, full: string) => {
    const parts = full.split(/[\\/]/).filter(Boolean)
    const name = parts[parts.length - 1] ?? ''
    const isWindows = /^[A-Za-z]:/.test(full)
    const looksLikeFile = /\.[A-Za-z0-9]{1,8}$/.test(name) || parts.length >= 3 || isWindows
    return looksLikeFile ? `${before}${name}` : whole
  })
}

/* ── A line's words as data ─────────────────────────────────────────── */

/** The words of the line `runLogLine(parts)` builds. Pure. */
export function runLogWordsFor(parts: RunLogParts): RunLogWords {
  const step = parts.step && typeof parts.step === 'object' ? parts.step : undefined
  const stepWords = step ? oneLine(step.words) : ''
  return {
    stage: parts.stage,
    result: parts.result,
    ...(parts.test ? { test: oneLine(parts.test) } : {}),
    ...(step && typeof step.number === 'number' ? { stepNumber: step.number } : {}),
    ...(stepWords ? { stepWords: stepWords.length > STEP_WORDS_LIMIT ? `${stepWords.slice(0, STEP_WORDS_LIMIT - 1)}…` : stepWords } : {}),
  }
}

/** A log function that takes a line's words after its other arguments. */
type LogWithWords = (
  level: 'info' | 'warn' | 'error',
  message: string,
  details?: undefined,
  agent?: undefined,
  modelSpec?: undefined,
  words?: RunLogWords,
) => void

/**
 * Log the line built from `parts`, with its words as data. A log function
 * that doesn't pass the words on still logs the line, with no words.
 */
export function logRunLine(log: LogWithWords, level: 'info' | 'warn' | 'error', parts: RunLogParts): void {
  log(level, runLogLine(parts), undefined, undefined, undefined, runLogWordsFor(parts))
}

/** The lines each logger has said once (`logRunLineOnce`). Weak: a logger
 * goes with its run or stage. */
const SAID_ONCE = new WeakMap<object, Set<string>>()

/**
 * Log the line built from `parts` unless this logger has already said it.
 * For a line many calls would each say, such as a review or learning that
 * didn't run: the run log says it once.
 */
export function logRunLineOnce(log: LogWithWords, level: 'info' | 'warn' | 'error', parts: RunLogParts): void {
  const line = runLogLine(parts)
  const said = SAID_ONCE.get(log) ?? new Set<string>()
  if (said.has(line)) return
  said.add(line)
  SAID_ONCE.set(log, said)
  logRunLine(log, level, parts)
}

/* ── Runs that stop early, and steps that are skipped ──────────────── */

/** Why a review or learning didn't run, in fixed words. A failed call also
 * carries what the supplier said (`supplierSaid`), which the line shows
 * under its words. */
export type SkippedWhy =
  | { kind: 'model-unavailable'; model: string }
  | { kind: 'timed-out' }
  | { kind: 'no-answer' }
  | { kind: 'call-failed'; supplierSaid?: string }
  | { kind: 'unexpected' }

/** The reviews a run makes, by the judge's kind. */
const REVIEW_NAMES: Readonly<Record<string, { name: string; what: string }>> = {
  'plan-quality': { name: 'the plan review', what: "this run's plan wasn't reviewed" },
  'gen-quality': { name: 'the script review', what: "this run's new scripts weren't reviewed" },
  'heal-quality': { name: 'the repair review', what: "this run's repairs weren't reviewed" },
  'hint-adoption': { name: 'the hint review', what: "this run's use of hints wasn't reviewed" },
  'generator-hint-adoption': { name: 'the hint review', what: "this run's use of hints wasn't reviewed" },
}

const PICK_ANOTHER = 'pick another model under Global Admin > AI Models > Assignments'

function skippedSaid(why: SkippedWhy): { because: string; next?: string } {
  if (why.kind === 'model-unavailable') return { because: `its model, ${oneLine(why.model)}, isn't available on this install`, next: PICK_ANOTHER }
  if (why.kind === 'timed-out') return { because: 'its AI call ran out of time' }
  if (why.kind === 'no-answer') return { because: 'its AI model sent no usable answer' }
  if (why.kind === 'unexpected') return { because: "it stopped on an error OttoTester didn't expect" }
  return { because: 'its AI call failed' }
}

/**
 * A review that didn't run: which one, why in fixed words, what that means
 * for this run, and what to do when there is something to do. The run goes
 * on: a review never stops it.
 */
export function reviewSkippedParts(kind: string, why: SkippedWhy): RunLogParts {
  const review = REVIEW_NAMES[kind] ?? { name: 'a review', what: "part of this run wasn't reviewed" }
  const { because, next } = skippedSaid(why)
  return { stage: 'review', result: 'skipped', said: [`${review.name} didn't run: ${because}`, review.what, ...(next ? [next] : [])], ...supplierTextOf(why) }
}

/** Learning from the run (finding hints for later runs) that didn't run.
 * The run goes on, and its results don't change. `partial` when another
 * part of learning still found hints, so the line doesn't say none came. */
export function learningSkippedParts(why: SkippedWhy, partial = false): RunLogParts {
  const { because, next } = skippedSaid(why)
  return {
    stage: 'finish', result: 'skipped',
    said: partial
      ? [`part of learning from this run didn't run: ${because}`, 'hints from the rest were still kept; its results are unchanged', ...(next ? [next] : [])]
      : [`learning from this run didn't run: ${because}`, 'this run added no hints for later runs; its results are unchanged', ...(next ? [next] : [])],
    ...supplierTextOf(why),
  }
}

/** A skipped line's `text`: what the supplier said, when it said something. */
function supplierTextOf(why: SkippedWhy): Pick<RunLogParts, 'text'> {
  const text = why.kind === 'call-failed' ? errorText(why.supplierSaid, false) : undefined
  return text ? { text } : {}
}

/** Why a review or learning call failed, read from the error's type. A
 * call that failed for any other reason keeps what the supplier said
 * (`supplierSaid`), for the line to show as it was sent. */
export function skippedWhyOf(err: unknown): SkippedWhy {
  if (err instanceof ModelUnavailableError) return { kind: 'model-unavailable', model: err.modelSpec }
  if (err instanceof LlmGateTimeoutError) return { kind: 'timed-out' }
  if (err instanceof ExtractorNoAnswerError) return { kind: 'no-answer' }
  const said = supplierSaid(err)
  return said ? { kind: 'call-failed', supplierSaid: said } : { kind: 'call-failed' }
}

/** The stage a run was in, from its saved phase, as a line names it. */
const PHASE_SAID: Readonly<Record<string, string>> = {
  planning: 'planning tests',
  generating: 'writing tests',
  executing: 'running tests',
  healing: 'repairing tests',
}

/** The saved reason of a run the server restart cut off. Fixed words. */
export function restartReason(phase: string | undefined): string {
  const during = phase && PHASE_SAID[phase] ? ` while it was ${PHASE_SAID[phase]}` : ''
  return `The server restarted${during}, so this run stopped. Run it again.`
}

/** The last line of a run the server restart cut off. */
export function restartStoppedParts(phase: string | undefined): RunLogParts {
  const during = phase && PHASE_SAID[phase] ? ` while this run was ${PHASE_SAID[phase]}` : ''
  return { stage: 'finish', result: 'stopped', said: [`the server restarted${during}`, 'run it again'] }
}

/** The last line of a run that stopped early: its saved reason, which says
 * what to do next. With no reason the run can explain, fixed words. */
export function runStoppedParts(reason: string | undefined): RunLogParts {
  return reason?.trim()
    ? { stage: 'finish', result: 'stopped', said: [reason.trim().replace(/\.$/, '')] }
    : { stage: 'finish', result: 'stopped', said: ["the run stopped on an error OttoTester didn't expect", "run it again, and if it stops the same way, report it with the run's details"] }
}

/** The last line of a run its person canceled. */
export function runCanceledParts(): RunLogParts {
  return { stage: 'finish', result: 'stopped', said: ['the run was canceled', 'run it again for its results'] }
}

/** The plan step a failing `test.step` title names: `not-in-plan` when no
 * single plan step has that title, `no-plan` when the test's plan isn't
 * known, or undefined when no step failed. */
export function lineStepOf(failedStep: string | undefined, planSteps: readonly PlanStepWords[] | undefined): LineStep | undefined {
  if (!failedStep?.trim()) return undefined
  if (!planSteps || planSteps.length === 0) return 'no-plan'
  const planned = planStepOfTitle(planSteps, failedStep)
  // Masked once, here, right after matching: a line's text and its saved
  // step words both cut these words to fit (`stepSaid`, `runLogWordsFor`),
  // and a cut before masking could leave part of a secret showing. Plan
  // words get the exact-match masking only, as ADR 0048 says.
  return planned ? { ...planned, words: maskActiveSecrets(planned.words) } : 'not-in-plan'
}

/** "step 4", or "the step" when the line names none. */
const stepRef = (step: LineStep | undefined): string =>
  step && typeof step === 'object' && step.number !== undefined ? `step ${step.number}` : 'the step'

/** Each kind of failure: its result word, what the app did, and what to do
 * next, in fixed words. */
const FAILURE_WORDS: Readonly<Record<ErrorType, { result: RunLogResult; did: string; next: (step: LineStep | undefined) => string }>> = {
  'assertion-failure': {
    result: 'failed',
    did: "a check didn't hold",
    next: step => `compare what ${stepRef(step)} checks with what the app shows`,
  },
  'selector-not-found': {
    result: 'failed',
    did: "the step's element never appeared",
    next: step => `look at ${stepRef(step)} in the app, then edit the step or the test`,
  },
  'navigation-error': {
    result: 'failed',
    did: "the page didn't load",
    next: step => `check the page's address in ${stepRef(step)}`,
  },
  'timeout': {
    result: 'error',
    did: 'the test ran out of time',
    next: step => `look at what ${stepRef(step)} waits for in the app`,
  },
  'network-error': {
    result: 'app-down',
    did: "couldn't reach the app",
    next: () => 'check the app is running, then run again',
  },
  'unknown': {
    result: 'error',
    did: 'it stopped with an error',
    next: () => "open the test's result for the full error",
  },
}

/** The line for a test that failed in a run or in a repair's re-run, or
 * undefined for one that passed or was skipped. */
export function failedTestLine(
  stage: 'run' | 'repair',
  result: { name: string; status: string; failedStep?: string; failureKind?: ErrorType; error?: string },
  planSteps: readonly PlanStepWords[] | undefined,
): string | undefined {
  const parts = failedTestParts(stage, result, planSteps)
  return parts && runLogLine(parts)
}

/** What `failedTestLine` is built from, for `logRunLine`. The test's
 * Playwright error goes under the fixed words (`errorText`). */
export function failedTestParts(
  stage: 'run' | 'repair',
  result: { name: string; status: string; failedStep?: string; failureKind?: ErrorType; error?: string },
  planSteps: readonly PlanStepWords[] | undefined,
): RunLogParts | undefined {
  if (result.status !== 'failed') return undefined
  const words = FAILURE_WORDS[result.failureKind ?? 'unknown']
  const step = lineStepOf(result.failedStep, planSteps)
  const text = playwrightErrorText(result.error)
  return { stage, result: words.result, test: result.name, step, said: [words.did, words.next(step)], ...(text ? { text } : {}) }
}

/** A test's Playwright error as a line shows it. The run's Playwright
 * report keeps the whole error, so a cut says so. */
function playwrightErrorText(error: string | undefined): string | undefined {
  return errorText(error, true)
}

/** A test of the run, as the lines read it to find a result's plan. */
export type RunTestForLine = { _id: string; testScriptId?: string | null; mcpSteps?: readonly PlanStepWords[] | null }

/**
 * The plan steps of the test a result belongs to, found by the same lookup
 * the run writes the result's health with (`healthDestinationOf`): the test
 * id in the result's spec header first, then its file, then its title. So
 * two tests that share a title each get their own plan, and a replay finds
 * its test by its script. Undefined when no test of `tests` is found.
 */
export function planStepsForResult(
  result: Pick<TestResult, 'name' | 'file'>,
  tests: readonly RunTestForLine[],
  maps: ResultScriptMaps,
): readonly PlanStepWords[] | undefined {
  return testForResult(result, tests, maps)?.mcpSteps ?? undefined
}

/** The test of `tests` a result belongs to, by the same lookup as
 * `planStepsForResult`. Undefined when none is found. */
export function testForResult<T extends RunTestForLine>(
  result: Pick<TestResult, 'name' | 'file'>,
  tests: readonly T[],
  maps: ResultScriptMaps,
): T | undefined {
  const to = healthDestinationOf(result, maps)
  if (!to) return undefined
  return to.by === 'testCase' ? tests.find(tc => tc._id === to.id) : tests.find(tc => tc.testScriptId === to.id)
}

/** The line for a test that failed in the run itself, with its own test's
 * plan (`planStepsForResult`), or undefined for one that passed. */
export function failedRunLine(
  result: Pick<TestResult, 'name' | 'status' | 'file' | 'failedStep' | 'failureKind' | 'error'>,
  tests: readonly RunTestForLine[],
  maps: ResultScriptMaps,
): string | undefined {
  const parts = failedRunParts(result, tests, maps)
  return parts && runLogLine(parts)
}

/** What `failedRunLine` is built from, for `logRunLine`. */
export function failedRunParts(
  result: Pick<TestResult, 'name' | 'status' | 'file' | 'failedStep' | 'failureKind' | 'error'>,
  tests: readonly RunTestForLine[],
  maps: ResultScriptMaps,
): RunLogParts | undefined {
  const test = testForResult(result, tests, maps)
  return failedTestParts('run', result, test?.mcpSteps ?? undefined)
}

/** The line for a test whose repair the re-run confirmed. */
export function repairedLine(test: string): string {
  return runLogLine(repairedParts(test))
}

/** What `repairedLine` is built from, for `logRunLine`. */
export function repairedParts(test: string): RunLogParts {
  return { stage: 'repair', result: 'repaired', test, said: ['the re-run passed, so the repaired script is saved'] }
}

/**
 * The line for a test the repair couldn't fix, once the tries are over: the
 * step that still fails and why, what each try changed, and what to do next.
 */
export function notRepairedLine(parts: {
  test: string
  failedStep?: string
  failureKind?: ErrorType
  planSteps?: readonly PlanStepWords[]
  /** What each try changed, oldest first (`scriptChangeSaid`). */
  tries: readonly string[]
}): string {
  return runLogLine(notRepairedParts(parts))
}

/** What `notRepairedLine` is built from, for `logRunLine`. */
export function notRepairedParts(parts: Parameters<typeof notRepairedLine>[0]): RunLogParts {
  const words = FAILURE_WORDS[parts.failureKind ?? 'unknown']
  const step = lineStepOf(parts.failedStep, parts.planSteps)
  const tried = parts.tries.length === 0 ? []
    : [`tried ${parts.tries.length === 1 ? 'once' : `${parts.tries.length} times`}: ${parts.tries.join(', then ')}`]
  return { stage: 'repair', result: 'not-repaired', test: parts.test, step, said: [words.did, ...tried, words.next(step)] }
}

/** The kinds of change a repair can make to a script, in the order a line
 * names them, each with how a changed line shows it. First match wins. */
const CHANGE_KINDS: ReadonlyArray<{ said: string; shows: RegExp }> = [
  { said: 'the page address', shows: /\.goto\(|\bappUrl\(|toHaveURL\(|waitForURL\(/ },
  { said: 'a check', shows: /\bexpect(\.soft)?\(/ },
  { said: 'a wait', shows: /\bwaitFor|\btimeout\s*:|waitForLoadState\(/ },
  { said: 'how an element is found', shows: /\bgetBy\w+\(|\blocator\(|\.nth\(|\.first\(\)|\.last\(\)|\.filter\(/ },
]

const STEP_TITLE = /\btest\.step\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/

/** Each line of a script, trimmed, with the title of the `test.step` it
 * sits under, if any. A step's title holds until the next step opens. */
function linesWithStep(code: string): Array<{ line: string; title?: string }> {
  let title: string | undefined
  return code.split('\n').map(raw => {
    const line = raw.trim()
    const opened = STEP_TITLE.exec(line)
    if (opened) title = opened[2]
    return { line, title }
  })
}

const isComment = (line: string): boolean => line === '' || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')

/**
 * What a repair changed in a script, in fixed words: the kinds of change and
 * the plan steps they were in, such as "changed the page address in step 2
 * and a check in step 4". "changed the script" when no line shows a known
 * kind, and "made no change" when the code is the same. Built from the two
 * scripts, never from the AI's description of its change. Pure.
 */
export function scriptChangeSaid(before: string, after: string | null | undefined, planSteps: readonly PlanStepWords[] | undefined): string {
  if (after == null || after === before) return 'made no change'
  const count = (lines: Array<{ line: string }>) => {
    const n = new Map<string, number>()
    for (const { line } of lines) n.set(line, (n.get(line) ?? 0) + 1)
    return n
  }
  const was = linesWithStep(before)
  const now = linesWithStep(after)
  // A line counts as changed when one side has more copies of it.
  const onlyIn = (side: typeof was, other: Map<string, number>) => {
    const left = new Map(other)
    return side.filter(({ line }) => {
      const n = left.get(line) ?? 0
      if (n > 0) { left.set(line, n - 1); return false }
      return !isComment(line)
    })
  }
  const changed = [...onlyIn(now, count(was)), ...onlyIn(was, count(now))]
  // Kind → the plan step numbers it changed in (0 for outside any step).
  const found = new Map<string, Set<number>>()
  for (const { line, title } of changed) {
    const kind = CHANGE_KINDS.find(k => k.shows.test(line))
    if (!kind) continue
    const step = title ? planStepOfTitle(planSteps ?? [], title) : undefined
    const steps = found.get(kind.said) ?? new Set<number>()
    steps.add(step ? step.number : 0)
    found.set(kind.said, steps)
  }
  if (found.size === 0) return 'changed the script'
  const parts = CHANGE_KINDS.filter(k => found.has(k.said)).map(k => {
    const numbers = [...found.get(k.said)!].filter(n => n > 0).sort((a, b) => a - b)
    return numbers.length === 0 ? k.said
      : `${k.said} in step${numbers.length === 1 ? '' : 's'} ${listed(numbers.map(String))}`
  })
  return `changed ${listed(parts)}`
}

/** "a", "a and b", "a, b and c". */
function listed(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** Why a written script was sent back, as the write check says it in fixed
 * words: the script's checks (`summary`, which never quotes the script), the
 * code not compiling, or values in neither its plan nor its Test Data. */
export type SentBackFor =
  | { check: 'contract'; summary: string | undefined; teamChecks?: TeamCheckSteps }
  | { check: 'types'; errors: number; steps?: ErrorSteps }
  | { check: 'values'; count: number }
  | { check: 'no-script'; refused?: string | null }

/** The steps, as the line numbers them, whose checks of the team's own a
 * script dropped, and whose it checks another way. */
export interface TeamCheckSteps {
  dropped: readonly number[]
  changed: readonly number[]
}

/** The steps, as the line numbers them, that a script's compile errors fall
 * in, and whether every error fell in one. */
export interface ErrorSteps {
  numbers: readonly number[]
  all: boolean
}

/** "(8 errors)", or with the steps they fall in: "(8 errors, in steps 2
 * and 4)", or "(8 errors, some in step 2)" when not all of them do. */
function errorsSaid(errors: number, steps: ErrorSteps | undefined): string {
  const count = `${errors} error${errors === 1 ? '' : 's'}`
  if (!steps || steps.numbers.length === 0) return `(${count})`
  return `(${count}, ${steps.all ? '' : 'some '}in ${stepsSaid(steps.numbers)})`
}

/** "step 2", "steps 2, 3 and 5". */
function stepsSaid(numbers: readonly number[]): string {
  return `step${numbers.length === 1 ? '' : 's'} ${listed(numbers.map(String))}`
}

/** What a script did to the team's own checks, by step, each a line part. */
function teamChecksSaid(steps: TeamCheckSteps | undefined): string[] {
  if (!steps) return []
  return [
    ...(steps.dropped.length > 0 ? [`dropped the checks in ${stepsSaid(steps.dropped)}`] : []),
    ...(steps.changed.length > 0 ? [`changed the checks in ${stepsSaid(steps.changed)}`] : []),
  ]
}

/**
 * The line for a written script sent back for another try: what sent it
 * back, and whether the next try repairs this script or writes it again.
 */
export function sentBackLine(test: string, whys: SentBackFor | readonly SentBackFor[], next: 'repair' | 'rewrite'): string {
  return runLogLine(sentBackParts(test, whys, next))
}

/** What `sentBackLine` is built from, for `logRunLine`. */
export function sentBackParts(test: string, whys: SentBackFor | readonly SentBackFor[], next: 'repair' | 'rewrite'): RunLogParts {
  // One line for a try, however many checks sent it back.
  const said = (Array.isArray(whys) ? whys : [whys] as readonly SentBackFor[]).flatMap(why => why.check === 'contract' ? [checksSaid(why.summary), ...teamChecksSaid(why.teamChecks)]
    : why.check === 'types' ? [`the script doesn't compile ${errorsSaid(why.errors, why.steps)}`]
      : why.check === 'values' ? [`the script uses ${why.count} value${why.count === 1 ? '' : 's'} not in its plan or Test Data`]
        : [WRITE_TOOL_REFUSED[why.refused ?? ''] ?? 'the try ended without writing a script'])
  return ({ stage: 'write', result: 'refused', test, said: [...said, next === 'repair' ? 'trying a repair of this script' : 'writing it again'] })
}

/** The write tool's own fixed reasons for refusing a script
 * (`WRITE_TEST_REJECTION_REASONS`), as a line's words. */
const WRITE_TOOL_REFUSED: Readonly<Record<string, string>> = {
  'test.step() required': 'the write tool refused the script: it has no test steps',
  'over-assertion': 'the write tool refused the script: too many checks for its steps',
  'wrong-path': 'the write tool refused the script: it was written to the wrong file',
}

/** The write check's fixed summary, as a line's words; a missing one says
 * only that the checks failed. */
const checksSaid = (summary: string | undefined): string =>
  summary?.trim() ? summary.replace(/^The script/, 'the script') : 'the script failed its checks'

/** The line for a write that stopped before its last try: sent back again
 * for the same checks, or a repair that wrote no script. Another try would
 * end the same way. */
export function writeStoppedLine(test: string, why: 'same-checks' | 'repair-wrote-nothing'): string {
  return runLogLine(writeStoppedParts(test, why))
}

/** What `writeStoppedLine` is built from, for `logRunLine`. */
export function writeStoppedParts(test: string, why: 'same-checks' | 'repair-wrote-nothing'): RunLogParts {
  return ({
    stage: 'write', result: 'refused', test,
    said: [why === 'same-checks' ? 'sent back again for the same checks' : 'the repair wrote no script', 'no more tries'],
  })
}

/** The line for a script that still doesn't compile once the tries are
 * over. It is run anyway, so its test is expected to fail. The compiler's
 * own words quote the script, so they never go in this line. */
export function stillNotCompilingLine(test: string, tries: number, errors: number, steps?: ErrorSteps): string {
  return runLogLine(stillNotCompilingParts(test, tries, errors, steps))
}

/** What `stillNotCompilingLine` is built from, for `logRunLine`. */
export function stillNotCompilingParts(test: string, tries: number, errors: number, steps?: ErrorSteps): RunLogParts {
  return ({
    stage: 'write', result: 'error', test,
    said: [
      `the script still doesn't compile after ${tries} tr${tries === 1 ? 'y' : 'ies'} ${errorsSaid(errors, steps)}`,
      'it runs anyway, so expect it to fail; run it again, and if it fails the same way, edit the test\'s plan',
    ],
  })
}

/** The line for a test whose script the write check refused once the tries
 * were over: the check's fixed summary, and what to do next. */
export function refusedNotWrittenLine(test: string, summary: string | undefined): string {
  return runLogLine(refusedNotWrittenParts(test, summary))
}

/** What `refusedNotWrittenLine` is built from, for `logRunLine`. */
export function refusedNotWrittenParts(test: string, summary: string | undefined): RunLogParts {
  return ({
    stage: 'write', result: 'not-written', test,
    said: [checksSaid(summary), "run it again, and if it's refused again, edit the test's plan"],
  })
}

/** The line for one step of a test the writer couldn't see working. */
export function notSeenLine(test: string, step: LineStep | undefined): string {
  return runLogLine(notSeenParts(test, step))
}

/** What `notSeenLine` is built from, for `logRunLine`. */
export function notSeenParts(test: string, step: LineStep | undefined): RunLogParts {
  return ({ stage: 'write', result: 'not-seen', test, step: step ?? 'not-in-plan', said: ["OttoTester couldn't see this step working in the app"] })
}

/** What became of a test that couldn't be written. */
export type NotWrittenKept = 'script' | 'setup' | 'prerequisite' | 'proposed' | 'removed'

const NOT_WRITTEN_SAID: Readonly<Record<NotWrittenKept, string>> = {
  script: 'kept its saved script and marked the test blocked',
  setup: 'kept this setup step, marked blocked, so the tests that use it can be written once it works',
  prerequisite: 'kept this prerequisite test, marked blocked, so the tests that require it can be written once it works',
  proposed: 'sent back to Proposed tests with the reason',
  removed: 'removed the test',
}

/**
 * The line for a test that couldn't be written, after its not-seen lines:
 * what became of it and what to do next, about `step`, the first step it
 * couldn't see working.
 */
export function notWrittenLine(test: string, kept: NotWrittenKept, step: LineStep | undefined): string {
  return runLogLine(notWrittenParts(test, kept, step))
}

/** What `notWrittenLine` is built from, for `logRunLine`. */
export function notWrittenParts(test: string, kept: NotWrittenKept, step: LineStep | undefined): RunLogParts {
  const which = step && typeof step === 'object' && step.number !== undefined ? `step ${step.number}` : 'that step'
  const next = kept === 'proposed'
    ? `edit ${which} of the proposed test, then create it again`
    : `check ${which} in the app, then run again`
  // The step it's about is on this line too, so the line reads on its own.
  return ({ stage: 'write', result: 'not-written', test, step: step ?? 'not-in-plan', said: [NOT_WRITTEN_SAID[kept], next] })
}

/** Why a test was stopped before it was written: its sign-in isn't ready, a
 * setup step or prerequisite test it needs isn't ready, or it couldn't be
 * set up to write. */
export type SkippedFor = 'sign-in' | 'needs-prerequisite' | 'setup'

const SKIPPED_SAID: Readonly<Record<SkippedFor, [string, string]>> = {
  'sign-in': ["its sign-in isn't ready", 'check its role on the Credentials tab of Test Data, then run again'],
  'needs-prerequisite': ["a setup step or prerequisite test it needs isn't ready", 'get that test written first (Resume Tests writes it), then run again'],
  setup: ["it couldn't be set up to write", 'open the test for the reason, then run again'],
}

/** The line for a test stopped before it was written. The reason saved on
 * the test can quote other text, so the line gives only fixed words. */
export function skippedNotWrittenLine(test: string, why: SkippedFor): string {
  return runLogLine(skippedNotWrittenParts(test, why))
}

/** What `skippedNotWrittenLine` is built from, for `logRunLine`. */
export function skippedNotWrittenParts(test: string, why: SkippedFor): RunLogParts {
  const [said, next] = SKIPPED_SAID[why]
  return ({ stage: 'write', result: 'not-written', test, said: [said, next] })
}

/** The write stage's last line: how many tests were written, of how many,
 * and how many weren't. */
export function writeDoneLine(written: number, total: number, notWritten: number): string {
  return runLogLine(writeDoneParts(written, total, notWritten))
}

/** What `writeDoneLine` is built from, for `logRunLine`. */
export function writeDoneParts(written: number, total: number, notWritten: number): RunLogParts {
  const tests = (n: number) => `${n} test${n === 1 ? '' : 's'}`
  return ({
    stage: 'write', result: 'done',
    said: [`wrote ${written} of ${tests(total)}`, ...(notWritten > 0 ? [`${tests(notWritten)} not written`] : [])],
  })
}

/* ── Slice 4: lines that used to quote the AI ───────────────────────── */

/** Why a repair left a test as it was, as the code knows it. */
export type RepairDeclinedFor = 'declined' | 'used-up-unmarked' | 'dropped-check' | 'failed-typecheck'

const REPAIR_DECLINED_SAID: Record<RepairDeclinedFor, readonly string[]> = {
  declined: ['the repair left the test as it was', 'look at the failure in the app, then edit the test or its plan'],
  'used-up-unmarked': [
    "an earlier run used up the test's setup data, and the test couldn't be marked to make it new",
    "edit the test's plan so it makes its data new each run",
  ],
  'dropped-check': ["the repair took away or loosened the test's checks, so it was put back", 'look at the failure in the app, then edit the test'],
  'failed-typecheck': ["the repaired script didn't compile, so it was put back", 'look at the failure in the app, then edit the test'],
}

/** The line for a test a repair left as it was, with a fixed reason. Never
 * the AI's own reason, which goes to debug. */
export function repairDeclinedParts(test: string, why: RepairDeclinedFor): RunLogParts {
  return { stage: 'repair', result: 'not-repaired', test, said: REPAIR_DECLINED_SAID[why] }
}

/* ── Slice 1: each stage's start and end lines ──────────────────────── */

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** Setup starts: the run signs in as a role first, for some of its tests. */
export function setupStartedParts(role: string, tests: number): RunLogParts {
  return { stage: 'setup', result: 'started', said: [`signing in first as ${oneLine(role)}, for ${count(tests, 'test')}`] }
}

/** Setup ends: a setup step, such as a sign-in, passed or didn't. One that
 * didn't skips the tests that need it. `why` is a fixed reason the code
 * knows, such as a sign-in's time limit. */
export function setupEndedParts(step: string, passed: boolean, seconds: number, why?: string): RunLogParts {
  return passed
    ? { stage: 'setup', result: 'done', test: step, said: [`passed (${seconds.toFixed(1)}s)`] }
    : { stage: 'setup', result: 'failed', test: step, said: [...(why ? [why] : [`didn't pass (${seconds.toFixed(1)}s)`]), 'the tests that need it are skipped'] }
}

/** Planning starts. */
export function planStartedParts(): RunLogParts {
  return { stage: 'plan', result: 'started', said: ['planning tests'] }
}

/** Planning ends: how many tests the plan saved. */
export function planDoneParts(tests: number): RunLogParts {
  return { stage: 'plan', result: 'done', said: [`planned ${count(tests, 'test')}`] }
}

/** Planning ends before a plan was saved: it stopped early, failed or was
 * canceled. The lines before it say why. */
export function planEndedEarlyParts(): RunLogParts {
  return { stage: 'plan', result: 'stopped', said: ['planning ended before a plan was saved'] }
}

/** Writing starts: how many tests this pass writes. Its end is
 * `writeDoneParts`. */
export function writeStartedParts(tests: number): RunLogParts {
  return { stage: 'write', result: 'started', said: [`writing ${count(tests, 'test')}`] }
}

/** Writing ends on an error before its last test: how many it wrote, of
 * how many. The lines before it say why. */
export function writeEndedEarlyParts(written: number, total: number): RunLogParts {
  return { stage: 'write', result: 'stopped', said: [`wrote ${written} of ${count(total, 'test')} before writing stopped`] }
}

/** Running starts: how many tests this pass runs, and which data row when
 * the run goes through each row. */
export function runStartedParts(tests: number, row?: { row: number; of: number }): RunLogParts {
  return { stage: 'run', result: 'started', said: [`running ${count(tests, 'test')}${row ? ` on data row ${row.row} of ${row.of}` : ''}`] }
}

/** The counts a run's results add up to, as `summarizeResults` gives them. */
export type RunCounts = {
  total: number
  passed: number
  failed: number
  skipped: number
  generationFailed?: number
  setupFailed?: number
}

function countsSaid(c: RunCounts): string[] {
  return [
    `${count(c.total, 'test')}: ${c.passed} passed, ${c.failed} failed, ${c.skipped} skipped`,
    ...(c.generationFailed ? [`${count(c.generationFailed, 'test')} not written`] : []),
    ...(c.setupFailed ? [`${count(c.setupFailed, 'setup step')} failed`] : []),
  ]
}

/** Running ends: what the pass's tests did, on which data row. */
export function runDoneParts(c: RunCounts, row?: { row: number; of: number }): RunLogParts {
  return { stage: 'run', result: 'done', said: [...(row ? [`data row ${row.row} of ${row.of}`] : []), ...countsSaid(c)] }
}

/** Repair starts: how many failing tests, and cleanups, it tries to fix. */
export function repairStartedParts(tests: number, cleanups: number): RunLogParts {
  return {
    stage: 'repair', result: 'started',
    said: [[tests > 0 ? `repairing ${count(tests, 'failing test')}` : '', cleanups > 0 ? `fixing ${count(cleanups, 'cleanup')}` : '']
      .filter(Boolean).join(' and ') || 'repairing'],
  }
}

/** Repair ends: how many it repaired, and how many still fail. */
export function repairDoneParts(repaired: number, stillFailing: number): RunLogParts {
  return {
    stage: 'repair', result: 'done',
    said: [`repaired ${count(repaired, 'test')}`, ...(stillFailing > 0 ? [`${count(stillFailing, 'test')} still failing`] : [])],
  }
}

/** A review starts, or ends. One that didn't run says so with
 * `reviewSkippedParts` instead of ending. */
export function reviewEdgeParts(kind: string, edge: 'started' | 'done'): RunLogParts {
  const review = REVIEW_NAMES[kind]?.name ?? 'a review'
  return { stage: 'review', result: edge, said: [edge === 'started' ? `${review} started` : `${review} ended`] }
}

/** Finishing starts: the run saves its results. */
export function finishStartedParts(): RunLogParts {
  return { stage: 'finish', result: 'started', said: ['saving the results'] }
}

/**
 * The run's last counts line, from the counts saved on the run. A run that
 * failed follows it with its stopped line (`runStoppedParts`), so the
 * counts never read as a run that ended well.
 */
export function finishDoneParts(c: RunCounts): RunLogParts {
  return { stage: 'finish', result: 'done', said: countsSaid(c) }
}

/** The saved reason of a run whose tests couldn't be kept at its end. */
export const FINALIZE_FAILED_REASON =
  "The run's tests couldn't be saved at its end, so this run failed. Run it again, and if it fails the same way, report it with the run's details."

/** The saved reason of a run whose end couldn't be saved. */
export const RESULTS_NOT_SAVED_REASON =
  "The run's results couldn't be saved at its end, so this run failed. Run it again, and if it fails the same way, report it with the run's details."

/* ── Slice 1b: the other lines a tester reads ──────────────────────── */

/** "1 test", "2 tests": a count and its noun, for a line. */
export const countSaid = count

/** A run's log, for code that says a line a tester reads (`logRunLine`)
 * and detail at debug. */
export type RunLog = (
  level: 'info' | 'warn' | 'error' | 'debug',
  message: string,
  details?: string,
  agent?: undefined,
  modelSpec?: undefined,
  words?: RunLogWords,
) => void

/** A test the site answered "too many requests" during: no Agent Memory
 * note is saved from it (`dropRateLimitedFailures`). */
export function rateLimitedParts(stage: 'write' | 'finish', test: string | undefined): RunLogParts {
  return {
    stage, result: 'skipped', ...(test ? { test } : {}),
    said: ['the site answered "too many requests" during it, so no Agent Memory note was saved from it', 'if this keeps happening, raise "Pause between test steps" in the run settings'],
  }
}

/** A review's scores that couldn't be saved: the review ran, but its
 * scores are missing from the run's results. */
export function reviewScoresNotSavedParts(kind: string, test?: string): RunLogParts {
  const review = REVIEW_NAMES[kind]?.name ?? 'a review'
  return { stage: 'review', result: 'error', ...(test ? { test } : {}), said: [`${review}'s scores couldn't be saved, so they're missing from this run's results`] }
}

/** A prerequisite test's data that the cleanup step couldn't remove, with
 * the fixed reason. */
export function cleanupNotRemovedParts(stage: 'run' | 'repair', test: string, why: string): RunLogParts {
  return { stage, result: 'error', test, said: [`couldn't remove what it made: ${why}`, "if it's still in the app, delete it by hand"] }
}

/** Tests left out because a prerequisite test they need couldn't be
 * found: before writing them, or before running them. */
export function unreadPrerequisiteParts(tests: number, stage: 'write' | 'run'): RunLogParts {
  return {
    stage, result: 'skipped',
    said: [
      `${count(tests, 'test')} left out: a prerequisite test ${tests === 1 ? 'it needs' : 'they need'} couldn't be found`,
      `open ${tests === 1 ? 'the test' : 'each test'} and choose its prerequisites again`,
    ],
  }
}

/** One test's run ended: passed, or failed with no step the code can name
 * (a failure it can name gets `failedRunParts` instead), such as a test
 * that ran out of time. A failed one's Playwright error goes under it. */
export function testRanParts(stage: 'run' | 'repair', test: string, passed: boolean, seconds: number, error?: string): RunLogParts {
  const text = passed ? undefined : playwrightErrorText(error)
  return { stage, result: passed ? 'passed' : 'failed', test, said: [`${passed ? 'passed' : 'failed'} (${seconds.toFixed(1)}s)`], ...(text ? { text } : {}) }
}

/** A test file that didn't compile or load, as Playwright reported it: where
 * (relative to the run's folder), and the compiler's own message. */
export type LoadError = { message: string; file?: string; line?: number; column?: number }

/** Where a load error is, as `tests/login.spec.ts:12`, or undefined. */
export function loadErrorPlace(err: Pick<LoadError, 'file' | 'line'>): string | undefined {
  if (!err.file) return undefined
  return err.line !== undefined ? `${err.file}:${err.line}` : err.file
}

/** The line for a test file that didn't compile or load: where, and the
 * compiler's message under it. */
export function loadErrorParts(err: LoadError): RunLogParts {
  const place = loadErrorPlace(err)
  const text = errorText(err.message, false)
  return {
    stage: 'run', result: 'error',
    said: [place ? `${place} didn't compile or load` : "a test file didn't compile or load", 'fix the test at that line and run it again'],
    ...(text ? { text } : {}),
  }
}

/** A test skipped because something it needs didn't run, with the fixed
 * reason the code gives it. */
export function testSkippedParts(stage: 'run' | 'repair', test: string, reason: string): RunLogParts {
  return { stage, result: 'skipped', test, said: [oneLine(reason).replace(/\.$/, '')] }
}

/** A page address as a line may show it: its path only. Its query and
 * fragment can carry a token, so they never reach a line; the host is the
 * app's own. An address that can't be read says so. */
export function pathOnly(address: string | undefined | null): string {
  if (!address) return 'an unknown page'
  try {
    return new URL(address).pathname || '/'
  } catch {
    const cut = address.split(/[?#]/)[0] ?? ''
    return cut.startsWith('/') ? cut : 'an unknown page'
  }
}

/* ── What an agent does and says ────────────────────────────────────── */

/** The longest value a step quotes, such as typed text or a link. */
const QUOTED_LIMIT = 300

/** A value a step names, in quotes, on one line, cut to `QUOTED_LIMIT`,
 * with the running runs' secrets and anything shaped like a key masked
 * first. The run log masks the run's own secrets again when it logs the
 * line (`maskForRunLog`). */
function quoted(value: unknown): string {
  // Masked before it is cut, so a cut never leaves part of a secret.
  const text = maskKeyShapes(maskActiveSecrets(oneLine(String(value ?? ''))))
  return `"${text.length > QUOTED_LIMIT ? `${text.slice(0, QUOTED_LIMIT - 1)}…` : text}"`
}

/** The first of `keys` that `args` holds as non-empty text. */
function argText(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return undefined
}

/** What a browser step was on, in words: `element`, the agent's own
 * description of it, or else the target it named. */
function onWhat(args: Record<string, unknown>): string {
  const what = argText(args, 'element', 'target', 'ref')
  return what ? quoted(what) : 'an element'
}

/**
 * What a browser step did, in words a tester reads, or undefined for a
 * step that only looks (a snapshot, the console, a screenshot), which the
 * run log leaves out. The one place a tool's name becomes words, so every
 * agent says a step the same way. A check (`browser_verify_*`) and a wait
 * are steps a tester cares about, so they get words too, and so does code
 * the agent runs on the page, which can change it. So do our own tools that
 * work the page through the browser (typing a Test Data value, signing in
 * or out): one line for the tool, never its values or its inner calls.
 */
export function browserStepSaid(tool: string, args: Record<string, unknown>): string | undefined {
  switch (tool) {
    // The path only, its query dropped, then masked for the running runs'
    // secrets and key shapes, as a quoted value is: a path can carry a key.
    case 'browser_navigate': return `opened ${maskKeyShapes(maskActiveSecrets(pathOnly(argText(args, 'url'))))}`
    case 'browser_navigate_back': return 'went back a page'
    case 'browser_click': return `${args.doubleClick === true ? 'double-clicked' : 'clicked'} ${onWhat(args)}`
    case 'browser_hover': return `pointed at ${onWhat(args)}`
    case 'browser_type': return `typed ${quoted(args.text)} into ${onWhat(args)}${args.submit === true ? ' and pressed Enter' : ''}`
    case 'browser_select_option': {
      const values = Array.isArray(args.values) ? args.values.map(quoted).join(', ') : quoted(args.values)
      return `picked ${values} in ${onWhat(args)}`
    }
    case 'browser_fill_form': {
      const fields = Array.isArray(args.fields) ? args.fields as Array<Record<string, unknown>> : []
      const filled = fields.map(f => `${quoted(f.value)} into ${quoted(f.name ?? f.element ?? 'a field')}`)
      return filled.length ? `filled ${filled.join(', ')}` : 'filled a form'
    }
    case 'browser_press_key': return `pressed ${quoted(args.key)}`
    case 'browser_drag': return `dragged ${quoted(args.startElement ?? 'an element')} onto ${quoted(args.endElement ?? 'an element')}`
    case 'browser_file_upload': {
      // A file is named by its file name only: its folder is the server's.
      const names = Array.isArray(args.paths) ? args.paths.map(p => quoted(String(p).split(/[\\/]/).pop())) : []
      return names.length ? `chose the file ${names.join(', ')}` : 'closed the file picker'
    }
    case 'browser_handle_dialog': return args.accept === false ? 'dismissed a dialog' : `accepted a dialog${typeof args.promptText === 'string' ? ` with ${quoted(args.promptText)}` : ''}`
    case 'browser_wait_for': {
      if (argText(args, 'text')) return `waited for ${quoted(args.text)} to appear`
      if (argText(args, 'textGone')) return `waited for ${quoted(args.textGone)} to go away`
      return typeof args.time === 'number' ? `waited ${args.time} seconds` : 'waited'
    }
    case 'browser_verify_text_visible': return `checked that ${quoted(args.text)} is shown`
    case 'browser_verify_element_visible': return `checked that the ${oneLine(String(args.role ?? 'element'))} ${quoted(args.accessibleName)} is shown`
    case 'browser_verify_list_visible': {
      const items = Array.isArray(args.items) ? args.items.map(quoted).join(', ') : ''
      return `checked that ${onWhat(args)} lists ${items || 'its items'}`
    }
    case 'browser_verify_value': return `checked that ${onWhat(args)} holds ${quoted(args.value)}`
    // Its own code can change the page, such as the cleanup steps a test
    // writes, so it gets a line. The code itself stays out: it can be
    // long, and the agent's reason after it says what it was for.
    case 'browser_run_code_unsafe': return 'ran its own code on the page'
    // Our own tools that work the page through the browser. One line for
    // the whole tool, never for the browser calls inside it, and never the
    // value typed: a Test Data value or a sign-in can be secret.
    case 'fill_from_test_data': return `typed the Test Data value of ${quoted(args.column)} into ${quoted(args.selector)}`
    case 'fill_login_step': return `filled the sign-in form as ${quoted(args.role)}${typeof args.submit === 'string' && args.submit ? ' and sent it' : ''}`
    case 'sign_in_resolver': return `signed in as ${quoted(args.role)} with its sign-in helper`
    case 'logout': return 'signed out'
    default: return undefined
  }
}

/** Whether a browser step is a check, whose failure means it didn't hold. */
function isCheck(tool: string): boolean {
  return tool.startsWith('browser_verify_')
}

/**
 * The line for one browser step an agent took, as it finished, or
 * undefined for a step the log leaves out (`browserStepSaid`). The
 * agent's own reason for it (`intent`), when it gave one, follows. A
 * failed step, or a check that didn't hold, says so.
 */
export function agentStepParts(
  stage: RunLogStage, test: string | undefined, tool: string, args: Record<string, unknown>, failed: boolean,
): RunLogParts | undefined {
  const did = browserStepSaid(tool, args)
  if (!did) return undefined
  // The reason is free text: masked for key shapes, and a server path in
  // it cut to its file name, as error text is (`toFileNames`).
  const why = argText(args, 'intent')
  const outcome = isCheck(tool) ? (failed ? "it didn't hold" : 'it held') : failed ? 'it failed' : undefined
  return {
    stage, result: 'did', ...(test ? { test } : {}),
    said: [why ? `${did} — ${toFileNames(maskKeyShapes(maskActiveSecrets(oneLine(why))))}` : did, ...(outcome ? [outcome] : [])],
  }
}

/**
 * The line for what the AI wrote in one turn, as written, under the
 * stage's words: its explanation of what it is doing and why. Not its
 * hidden thinking, which is not words it wrote to anyone. The text goes
 * through `errorText`, so it is masked and cut like any quoted text.
 * Undefined for a turn with no text.
 */
export function agentSaidParts(stage: RunLogStage, test: string | undefined, text: string): RunLogParts | undefined {
  const shown = errorText(text, false)
  if (!shown) return undefined
  return { stage, result: 'said', ...(test ? { test } : {}), text: shown }
}

/* ── A test's steps as they end ─────────────────────────────────────── */

/**
 * The line for one step of a test, as it ends while the test runs: passed
 * or failed, how long it took, and a failed step's error under it. The step
 * is named by its plan step when its title matches one (`lineStepOf`). A
 * step the plan doesn't have, or of a test whose plan wasn't found, is named
 * by its own title, quoted, masked and cut, and marked as such. A test with
 * no test.step in its script gets no step lines, only its own line.
 */
export function testStepParts(
  stage: 'run' | 'repair',
  test: string,
  step: Pick<TestStepDone, 'title' | 'passed' | 'durationMs' | 'error'>,
  planSteps: readonly PlanStepWords[] | undefined,
): RunLogParts {
  // No plan steps given (undefined) means the test's plan wasn't found; an
  // empty list means it was, with no steps, so every step is not in it.
  const planned = planSteps && planSteps.length === 0 ? 'not-in-plan' : lineStepOf(step.title, planSteps)
  const ended = `${step.passed ? 'passed' : 'failed'} (${(step.durationMs / 1000).toFixed(1)}s)`
  const own = planned === 'no-plan' ? `step ${quoted(step.title)} (its plan wasn't found)` : `step ${quoted(step.title)} (not in the plan)`
  // The run's Playwright report keeps the whole error, so a cut says so.
  const text = step.passed ? undefined : errorText(step.error, true)
  return {
    stage, result: step.passed ? 'passed' : 'failed', test,
    ...(planned && typeof planned === 'object' ? { step: planned, said: [ended] } : { said: [own, ended] }),
    ...(text ? { text } : {}),
  }
}
