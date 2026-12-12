/**
 * What each plain filter on the run log keeps, from the words saved with
 * each line, for a sample Create Tests run: one test written, one that
 * couldn't be written, and one that fails and is repaired.
 */
import { describe, expect, it } from 'vitest'
import { RUN_LOG_RESULTS } from '@ottotester/shared-types'
import { RESULT_BADGE, RUN_LOG_FILTERS, testsNotCreated, type RunLogFilterId } from '../runLogFilters'
import type { TestLog } from '@/types'

type Line = Pick<TestLog, 'level' | 'words' | 'message'>
const w = (stage: string, result: string, test?: string): Line => ({
  level: 'info', message: `${stage} · ${result}`, words: { stage, result, ...(test ? { test } : {}) } as TestLog['words'],
})

const SAMPLE: Line[] = [
  w('setup', 'started'), w('setup', 'done'), w('plan', 'done'),
  w('write', 'done', 'Search books by title'),
  w('write', 'refused', 'Sort loans (signed in)'),
  w('write', 'not-seen', 'Sort loans (signed in)'),
  w('write', 'not-written', 'Sort loans (signed in)'),
  w('write', 'done'),
  w('run', 'passed', 'Search books by title'),
  w('run', 'failed', 'Filter loans by date'),
  w('run', 'done'),
  w('repair', 'retried', 'Filter loans by date'),
  w('repair', 'repaired', 'Filter loans by date'),
  w('finish', 'done'),
  { level: 'info', message: '✓ Search books by title (4.1s)' },
]

const kept = (id: RunLogFilterId, lines: Line[] = SAMPLE) => {
  const filter = RUN_LOG_FILTERS.find(f => f.id === id)!
  const notCreated = testsNotCreated(lines)
  return lines.filter(l => filter.keeps(l, notCreated)).map(l => l.message)
}

describe('the run log filters, on the sample run', () => {
  it('keep what the mockup shows for each', () => {
    expect(kept('all')).toHaveLength(15)
    expect(kept('problems')).toEqual(['write · refused', 'write · not-seen', 'write · not-written', 'run · failed'])
    expect(kept('not-created')).toEqual(['write · refused', 'write · not-seen', 'write · not-written'])
    expect(kept('not-seen')).toEqual(['write · not-seen'])
    expect(kept('failed')).toEqual(['run · failed'])
    expect(kept('repairs')).toEqual(['repair · retried', 'repair · repaired'])
    expect(kept('errors')).toEqual([])
  })

  it('count a line without words only under All lines', () => {
    for (const f of RUN_LOG_FILTERS.filter(f => f.id !== 'all')) expect(kept(f.id)).not.toContain('✓ Search books by title (4.1s)')
  })

  it('count an error-level line without words under Problems only and Errors too', () => {
    const lines: Line[] = [...SAMPLE, { level: 'error', message: 'Test run failed' }]
    expect(kept('problems', lines)).toContain('Test run failed')
    expect(kept('errors', lines)).toContain('Test run failed')
    expect(kept('failed', lines)).not.toContain('Test run failed')
  })

  it('count the app being unreachable, a stop, a limit and an error as Errors', () => {
    const lines = ['app-down', 'stopped', 'limit', 'error'].map(r => w('run', r))
    expect(kept('errors', lines)).toHaveLength(4)
    expect(kept('problems', lines)).toHaveLength(4)
  })
})

describe('RESULT_BADGE', () => {
  it('has a label for every result word', () => {
    for (const r of RUN_LOG_RESULTS) expect(RESULT_BADGE[r].label).toBeTruthy()
  })
})

describe('the Agent steps filter', () => {
  it("keeps what the agents did in the browser and what the AI wrote, and a failed step isn't a problem", () => {
    const failedStep: Line = { ...w('write', 'did', 'Sort loans (signed in)'), level: 'warn', message: 'write · did · failed step' }
    const lines = [...SAMPLE, w('plan', 'said'), w('plan', 'did'), failedStep, w('repair', 'did', 'Filter loans by date')]
    expect(kept('agent-steps', lines)).toEqual(['plan · said', 'plan · did', 'write · did · failed step', 'repair · did'])
    expect(kept('problems', lines)).not.toContain('write · did · failed step')
  })
})
