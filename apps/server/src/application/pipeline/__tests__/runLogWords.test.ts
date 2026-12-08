/**
 * A run log line's words as data: `runLogWordsFor` gives the words of the
 * line `runLogLine` builds from the same parts, `logRunLine` hands both to
 * the log, and each builder's parts build the same line it always did.
 * `runLogWordsOfOldLine` reads them back only from rows saved before.
 */
import { describe, it, expect, vi } from 'vitest'
import { RUN_LOG_RESULTS, RUN_LOG_STAGES, runLogWordsOfOldLine } from '@ottotester/shared-types'
import {
  failedTestLine, failedTestParts, logRunLine, notRepairedLine, notRepairedParts, repairedLine, repairedParts,
  runLogLine, runLogWordsFor, type RunLogParts,
  sentBackLine, sentBackParts, writeStoppedLine, writeStoppedParts, stillNotCompilingLine, stillNotCompilingParts,
  refusedNotWrittenLine, refusedNotWrittenParts, notSeenLine, notSeenParts, notWrittenLine, notWrittenParts,
  skippedNotWrittenLine, skippedNotWrittenParts, writeDoneLine, writeDoneParts,
} from '../runLogLines.js'

const failing = { name: 'Filter loans by date', status: 'failed', failedStep: 'Open the loans page', failureKind: 'navigation-error' as const }
const plan = [{ perform: 'Open the loans page' }]

describe('runLogWordsFor', () => {
  it('gives the stage, result, test and plan step of the line', () => {
    expect(runLogWordsFor({ stage: 'write', result: 'not-seen', test: 'Sort loans (signed in)', step: { number: 3, words: 'page 2 keeps the sort' }, said: ['x'] }))
      .toEqual({ stage: 'write', result: 'not-seen', test: 'Sort loans (signed in)', stepNumber: 3, stepWords: 'page 2 keeps the sort' })
  })

  it('gives no step for a step not in the plan, or a test whose plan was not found', () => {
    for (const step of ['not-in-plan', 'no-plan'] as const) {
      expect(runLogWordsFor({ stage: 'run', result: 'failed', test: 'T', step })).toEqual({ stage: 'run', result: 'failed', test: 'T' })
    }
  })

  it('gives only the stage and result for a line about no test', () => {
    expect(runLogWordsFor({ stage: 'repair', result: 'done', said: ['changed 1 of 2'] })).toEqual({ stage: 'repair', result: 'done' })
  })

  it('cuts long step words as the line does', () => {
    const words = runLogWordsFor({ stage: 'run', result: 'failed', step: { number: 1, words: 'x'.repeat(300) } })
    expect(words.stepWords).toHaveLength(120)
    expect(runLogLine({ stage: 'run', result: 'failed', step: { number: 1, words: 'x'.repeat(300) } })).toContain(words.stepWords)
  })
})

describe('logRunLine', () => {
  it('logs the line with its words after the other arguments', () => {
    const log = vi.fn()
    const parts: RunLogParts = { stage: 'repair', result: 'retried', test: 'B', said: ['changed a check'] }
    logRunLine(log, 'info', parts)
    expect(log).toHaveBeenCalledWith('info', runLogLine(parts), undefined, undefined, undefined, runLogWordsFor(parts))
  })

  it('still logs the line through a log function that takes only two arguments', () => {
    const lines: string[] = []
    logRunLine((_level, message) => { lines.push(message) }, 'warn', { stage: 'run', result: 'failed', test: 'T' })
    expect(lines).toEqual(['run · failed · test: T'])
  })
})

describe("each builder's parts", () => {
  it('build the same line the builder does', () => {
    expect(runLogLine(failedTestParts('run', failing, plan)!)).toBe(failedTestLine('run', failing, plan))
    expect(failedTestParts('run', { ...failing, status: 'passed' }, plan)).toBeUndefined()
    expect(runLogLine(repairedParts('D'))).toBe(repairedLine('D'))
    const notRepaired = { test: 'B', failedStep: 'Open the loans page', failureKind: 'timeout' as const, planSteps: plan, tries: ['changed a wait'] }
    expect(runLogLine(notRepairedParts(notRepaired))).toBe(notRepairedLine(notRepaired))

  })

  it('build the same write lines the builders do', () => {
    const step = { number: 3, words: 'page 2 keeps the sort' }
    const t = 'Sort loans (signed in)'
    const pairs: Array<[string, RunLogParts]> = [
      [sentBackLine(t, { check: 'types', errors: 2 }, 'repair'), sentBackParts(t, { check: 'types', errors: 2 }, 'repair')],
      [writeStoppedLine(t, 'same-checks'), writeStoppedParts(t, 'same-checks')],
      [stillNotCompilingLine(t, 3, 1), stillNotCompilingParts(t, 3, 1)],
      [refusedNotWrittenLine(t, undefined), refusedNotWrittenParts(t, undefined)],
      [notSeenLine(t, step), notSeenParts(t, step)],
      [notWrittenLine(t, 'proposed', step), notWrittenParts(t, 'proposed', step)],
      [skippedNotWrittenLine(t, 'sign-in'), skippedNotWrittenParts(t, 'sign-in')],
      [writeDoneLine(2, 3, 1), writeDoneParts(2, 3, 1)],
    ]
    for (const [line, parts] of pairs) expect(runLogLine(parts)).toBe(line)
    expect(runLogWordsFor(notSeenParts(t, step))).toEqual({ stage: 'write', result: 'not-seen', test: t, stepNumber: 3, stepWords: 'page 2 keeps the sort' })
  })
})

describe('runLogWordsOfOldLine', () => {
  it('reads back the words a saved line starts with', () => {
    expect(runLogWordsOfOldLine(failedTestLine('run', failing, plan)!))
      .toEqual({ stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 1, stepWords: 'Open the loans page' })
    expect(runLogWordsOfOldLine('repair · done · changed 1 of 2 failing tests')).toEqual({ stage: 'repair', result: 'done' })
  })

  it('reads every stage and result in the lists', () => {
    for (const stage of RUN_LOG_STAGES) for (const result of RUN_LOG_RESULTS) {
      expect(runLogWordsOfOldLine(`${stage} · ${result}`)).toEqual({ stage, result })
    }
  })

  it('reads nothing from a line that only looks like one', () => {
    expect(runLogWordsOfOldLine('✗ Filter loans by date (8.2s)')).toBeUndefined()
    expect(runLogWordsOfOldLine('writing · done · test: T')).toBeUndefined()
    expect(runLogWordsOfOldLine('write · finished · test: T')).toBeUndefined()
    expect(runLogWordsOfOldLine('The AI said: run · failed')).toBeUndefined()
  })
})

describe("a line's link to its test", () => {
  it('is saved with the words and never changes the text', async () => {
    const { withTestRef, writtenTestRef } = await import('../runLogLines.js')
    const parts: RunLogParts = { stage: 'run', result: 'failed', test: 'T', step: { number: 2, words: 'Open it' } }
    const linked = withTestRef(parts, writtenTestRef('tc-1'))
    expect(runLogLine(linked)).toBe(runLogLine(parts))
    expect(runLogWordsFor(linked).testRef).toEqual({ kind: 'test', id: 'tc-1' })
    expect(withTestRef(parts, writtenTestRef(undefined))).toBe(parts)
    expect(withTestRef(undefined, writtenTestRef('tc-1'))).toBeUndefined()
  })
})
