/**
 * The words every run log line a tester reads starts with: a stage and a
 * result, from these fixed lists, then the test and plan step it names.
 *
 * The server writes them on each line (`runLogLines.ts`) and saves them
 * beside its text. The run log screen filters on them. Both read the lists
 * from here, so a word one side knows is never one the other doesn't.
 */

/** Where in a run a line comes from. */
export const RUN_LOG_STAGES = ['setup', 'plan', 'write', 'run', 'repair', 'review', 'finish'] as const
export type RunLogStage = typeof RUN_LOG_STAGES[number]

/** What happened. `failed` is a test's check that didn't hold; `error` is
 * something around the test that broke, such as a time limit. */
export const RUN_LOG_RESULTS = [
  'started', 'done', 'passed', 'failed', 'error', 'not-written', 'repaired', 'not-repaired',
  'retried', 'skipped', 'not-seen', 'refused', 'stopped', 'app-down', 'limit',
] as const
export type RunLogResult = typeof RUN_LOG_RESULTS[number]

/** The test a line links to: a written test, or a proposed test. A line's
 * step number is that test's own step. */
export interface RunLogTestRef {
  kind: 'test' | 'proposed'
  id: string
}

/** A line's words as data, saved on its log row. */
export interface RunLogWords {
  stage: RunLogStage
  result: RunLogResult
  /** The test the line is about, by its name. */
  test?: string
  /** The plan step's number, when the line names one. */
  stepNumber?: number
  /** The plan step's own words, as the line shows them. */
  stepWords?: string
  /** The test the line links to, when the line names one the run knows. */
  testRef?: RunLogTestRef
}

const STAGE_SET: ReadonlySet<string> = new Set(RUN_LOG_STAGES)
const RESULT_SET: ReadonlySet<string> = new Set(RUN_LOG_RESULTS)
const STEP_SAID = /^step (\d+)(?:: (.*))?$/

/**
 * The words of a line saved before lines carried them, read back from its
 * text: a stage and a result from the fixed lists, then `test: <name>` and
 * `step <N>: <words>` where the line has them. Undefined for any other
 * text. Only for those older rows: a new line hands its words over as data.
 * A test name holding " · " is cut there. Pure.
 */
export function runLogWordsOfOldLine(message: string): RunLogWords | undefined {
  const [stage, result, ...rest] = message.split(' · ')
  if (!stage || !result || !STAGE_SET.has(stage) || !RESULT_SET.has(result)) return undefined
  const words: RunLogWords = { stage: stage as RunLogStage, result: result as RunLogResult }
  let at = 0
  if (rest[at]?.startsWith('test: ')) words.test = rest[at++]!.slice('test: '.length)
  const step = rest[at] ? STEP_SAID.exec(rest[at]!) : null
  if (step) {
    words.stepNumber = Number(step[1])
    if (step[2]) words.stepWords = step[2]
  }
  return words
}
