/**
 * The run log's plain filters, and how a line's result word reads on its
 * badge. Each filter keeps lines by the stage and result words the server
 * saved with them (`RunLogWords`), never by reading a line's text.
 *
 * A line without words shows under "All lines". The one exception is a
 * line at the error level: it also shows under "Problems only" and
 * "Errors", so a serious line the server hasn't given words yet still
 * shows up there.
 */
import type { RunLogResult } from '@ottotester/shared-types'
import type { TestLog } from '@/types'

export type RunLogFilterId = 'all' | 'problems' | 'not-created' | 'not-seen' | 'failed' | 'repairs' | 'errors' | 'agent-steps'

type Line = Pick<TestLog, 'level' | 'words'>

/** Results that mean something didn't go fine. */
const PROBLEM_RESULTS: ReadonlySet<RunLogResult> = new Set<RunLogResult>([
  'refused', 'not-seen', 'not-written', 'failed', 'not-repaired', 'error', 'stopped', 'app-down', 'limit', 'skipped',
])

/** Results that stopped OttoTester or the app. */
const ERROR_RESULTS: ReadonlySet<RunLogResult> = new Set<RunLogResult>(['error', 'stopped', 'limit', 'app-down'])

/** An error-level line the server gave no words. */
const bareError = (line: Line): boolean => !line.words && line.level === 'error'

export interface RunLogFilter {
  id: RunLogFilterId
  label: string
  /** What the log says when no line is kept. */
  empty: string
  /** Whether the filter keeps a line. `notCreated` holds the tests that
   * ended not written in this run. */
  keeps: (line: Line, notCreated: ReadonlySet<string>) => boolean
}

export const RUN_LOG_FILTERS: readonly RunLogFilter[] = [
  { id: 'all', label: 'All lines', empty: 'No log entries.', keeps: () => true },
  {
    id: 'problems', label: 'Problems only', empty: 'Nothing went wrong in this run.',
    keeps: line => bareError(line) || (!!line.words && PROBLEM_RESULTS.has(line.words.result)),
  },
  {
    id: 'not-created', label: 'Tests not created', empty: 'Every planned test was created.',
    keeps: (line, notCreated) => line.words?.stage === 'write' && !!line.words.test && notCreated.has(line.words.test),
  },
  {
    id: 'not-seen', label: "Steps OttoTester couldn't check", empty: 'OttoTester saw every step working.',
    keeps: line => line.words?.result === 'not-seen',
  },
  {
    id: 'failed', label: 'Failed tests', empty: 'No test failed in this run.',
    keeps: line => line.words?.stage === 'run' && line.words.result === 'failed',
  },
  {
    id: 'repairs', label: 'Repairs', empty: 'Nothing needed a repair in this run.',
    keeps: line => line.words?.stage === 'repair',
  },
  {
    id: 'errors', label: 'Errors', empty: 'No errors in this run.',
    keeps: line => bareError(line) || (!!line.words && ERROR_RESULTS.has(line.words.result)),
  },
  {
    // What the agents did in the browser and what the AI wrote, step by
    // step. A step that failed isn't a problem of the run: an agent tries
    // things while it explores.
    id: 'agent-steps', label: 'Agent steps', empty: 'No agent worked in the browser in this run.',
    keeps: line => line.words?.result === 'did' || line.words?.result === 'said',
  },
]

/** The tests a run's lines say ended not written. */
export function testsNotCreated(lines: readonly Line[]): Set<string> {
  const names = new Set<string>()
  for (const line of lines) {
    if (line.words?.result === 'not-written' && line.words.test) names.add(line.words.test)
  }
  return names
}

export type BadgeTone = 'statusOk' | 'statusWarn' | 'statusBad' | 'statusOff'

/** How each result reads on a line's badge. */
export const RESULT_BADGE: Readonly<Record<RunLogResult, { label: string; tone: BadgeTone }>> = {
  started: { label: 'Started', tone: 'statusOff' },
  done: { label: 'Done', tone: 'statusOk' },
  passed: { label: 'Passed', tone: 'statusOk' },
  failed: { label: 'Failed', tone: 'statusBad' },
  error: { label: 'Error', tone: 'statusBad' },
  'not-written': { label: 'Not created', tone: 'statusBad' },
  repaired: { label: 'Repaired', tone: 'statusOk' },
  'not-repaired': { label: 'Not repaired', tone: 'statusBad' },
  retried: { label: 'Repair tried', tone: 'statusWarn' },
  skipped: { label: 'Skipped', tone: 'statusWarn' },
  'not-seen': { label: "Couldn't check", tone: 'statusBad' },
  refused: { label: 'Sent back', tone: 'statusWarn' },
  stopped: { label: 'Stopped', tone: 'statusBad' },
  'app-down': { label: "App couldn't be reached", tone: 'statusBad' },
  limit: { label: 'Limit reached', tone: 'statusBad' },
  did: { label: 'Step', tone: 'statusOff' },
  said: { label: 'AI said', tone: 'statusOff' },
}
