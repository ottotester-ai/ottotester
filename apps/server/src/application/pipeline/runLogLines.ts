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
 * Nothing here quotes an error, a page, a value or the AI's own words. A
 * test's name and its plan step's words are the tester's own plan. The
 * other runners build their lines here, so the words stay the same
 * everywhere; Slice 1 adds the other stages' lines to this file.
 */
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'
import { planStepOfTitle, type PlanStepWords } from '@server/application/scriptProcessing/outputChecks.js'
import type { TestResult } from '@server/types/index.js'
import { RUN_LOG_RESULTS, RUN_LOG_STAGES, type RunLogResult, type RunLogStage, type RunLogWords } from '@ottotester/shared-types'
import { healthDestinationOf, type ResultScriptMaps } from './healthUpdater.js'

// The fixed lists, shared with the run log screen.
export { RUN_LOG_STAGES, RUN_LOG_RESULTS }
export type { RunLogStage, RunLogResult, RunLogWords }

/** A plan step as a line names it; one the plan doesn't have; or a step of
 * a test whose plan wasn't found. Never the script's own step title: a
 * script can hold any text, values among it. */
export type LineStep = { number: number; words: string } | 'not-in-plan' | 'no-plan'

/** Plan step words are cut to this many characters in a line. */
const STEP_WORDS_LIMIT = 120

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

function stepSaid(step: LineStep): string {
  if (step === 'not-in-plan') return 'a step not in the plan'
  if (step === 'no-plan') return "a step of this test (its plan wasn't found)"
  const words = oneLine(step.words)
  const cut = words.length > STEP_WORDS_LIMIT ? `${words.slice(0, STEP_WORDS_LIMIT - 1)}…` : words
  return cut ? `step ${step.number}: ${cut}` : `step ${step.number}`
}

/** What a run log line is built from. */
export type RunLogParts = {
  stage: RunLogStage
  result: RunLogResult
  test?: string
  step?: LineStep
  said?: readonly string[]
}

/** One run log line: the stage and result words, then the test, the step,
 * and what is said, joined by " · ". */
export function runLogLine(parts: RunLogParts): string {
  return [
    parts.stage,
    parts.result,
    ...(parts.test ? [`test: ${oneLine(parts.test)}`] : []),
    ...(parts.step ? [stepSaid(parts.step)] : []),
    ...(parts.said ?? []).map(oneLine).filter(Boolean),
  ].join(' · ')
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

/** The plan step a failing `test.step` title names: `not-in-plan` when no
 * single plan step has that title, `no-plan` when the test's plan isn't
 * known, or undefined when no step failed. */
export function lineStepOf(failedStep: string | undefined, planSteps: readonly PlanStepWords[] | undefined): LineStep | undefined {
  if (!failedStep?.trim()) return undefined
  if (!planSteps || planSteps.length === 0) return 'no-plan'
  return planStepOfTitle(planSteps, failedStep) ?? 'not-in-plan'
}

/** "step 4", or "the step" when the line names none. */
const stepRef = (step: LineStep | undefined): string =>
  step && typeof step === 'object' ? `step ${step.number}` : 'the step'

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
  result: { name: string; status: string; failedStep?: string; failureKind?: ErrorType },
  planSteps: readonly PlanStepWords[] | undefined,
): string | undefined {
  const parts = failedTestParts(stage, result, planSteps)
  return parts && runLogLine(parts)
}

/** What `failedTestLine` is built from, for `logRunLine`. */
export function failedTestParts(
  stage: 'run' | 'repair',
  result: { name: string; status: string; failedStep?: string; failureKind?: ErrorType },
  planSteps: readonly PlanStepWords[] | undefined,
): RunLogParts | undefined {
  if (result.status !== 'failed') return undefined
  const words = FAILURE_WORDS[result.failureKind ?? 'unknown']
  const step = lineStepOf(result.failedStep, planSteps)
  return { stage, result: words.result, test: result.name, step, said: [words.did, words.next(step)] }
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
  const to = healthDestinationOf(result, maps)
  if (!to) return undefined
  const test = to.by === 'testCase' ? tests.find(tc => tc._id === to.id) : tests.find(tc => tc.testScriptId === to.id)
  return test?.mcpSteps ?? undefined
}

/** The line for a test that failed in the run itself, with its own test's
 * plan (`planStepsForResult`), or undefined for one that passed. */
export function failedRunLine(
  result: Pick<TestResult, 'name' | 'status' | 'file' | 'failedStep' | 'failureKind'>,
  tests: readonly RunTestForLine[],
  maps: ResultScriptMaps,
): string | undefined {
  const parts = failedRunParts(result, tests, maps)
  return parts && runLogLine(parts)
}

/** What `failedRunLine` is built from, for `logRunLine`. */
export function failedRunParts(
  result: Pick<TestResult, 'name' | 'status' | 'file' | 'failedStep' | 'failureKind'>,
  tests: readonly RunTestForLine[],
  maps: ResultScriptMaps,
): RunLogParts | undefined {
  return failedTestParts('run', result, planStepsForResult(result, tests, maps))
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
