/**
 * The Runs page's warning when a test's cleanup of what it created
 * couldn't be confirmed: one line under the run's numbers, and a note on
 * the test's row naming every record to check. Every other outcome shows
 * nothing, and the numbers and icons never change.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { RunSummaryStats } from '../RunSummaryStats'
import { RunResultRows } from '../RunResultRows'
import { checkRemovedNote, testsThatMayHaveLeftData } from '@/lib/cleanupWarning'
import type { TestResult } from '@/types'

const result = (name: string, cleanup?: TestResult['cleanup'], status: TestResult['status'] = 'passed'): TestResult =>
  ({ id: name, runId: 'r', category: 'crud' as never, name, status, steps: [], duration: 41_000, ...(cleanup ? { cleanup } : {}) })
const unconfirmed = (...records: string[]) => ({ expected: true, outcome: 'not-confirmed' as const, unconfirmed: records.map(record => ({ record, reason: 'error' as const })) })
const summary = { total: 5, passed: 4, failed: 1, skipped: 0 }

describe('the line under the run\'s numbers', () => {
  it('says how many tests may have left data, each counted once, with hover text', () => {
    render(<RunSummaryStats summary={summary} results={[
      result('Add a new employee', unconfirmed('Casey-1b534l', 'Casey-2c645m')),
      result('Add a leave type', { expected: true, outcome: 'cleaned-up' }),
    ]} />)
    const line = screen.getByText('1 test may have left data')
    expect(line.getAttribute('title')).toBe("OttoTester couldn't confirm it removed what this test made. The test's row names it.")
    // The numbers are unchanged.
    expect(screen.getByText('4')).toBeTruthy()
  })

  it('counts several tests', () => {
    render(<RunSummaryStats summary={summary} results={[result('A', unconfirmed('a')), result('B', unconfirmed('b')), result('C', unconfirmed('c'))]} />)
    expect(screen.getByText('3 tests may have left data').getAttribute('title')).toBe("OttoTester couldn't confirm it removed what these tests made. Each test's row names it.")
  })

  it('counts a test that stopped before it had a row, and names it and its records in the hover', () => {
    render(<RunSummaryStats summary={summary}
      results={[result('Add a new employee', unconfirmed('Casey-1b534l'))]}
      withoutResult={[{ test: 'Add a leave type', records: ['Leave-9', 'Leave-10'] }]} />)
    expect(screen.getByText('2 tests may have left data').getAttribute('title')).toBe(
      "OttoTester couldn't confirm it removed what these tests made. \"Add a leave type\" stopped before it reported, so check that Leave-9 and Leave-10 were removed. The other test's row names it.")
  })

  it('counts a test with a row once, even if it also stopped once before it reported', () => {
    expect(testsThatMayHaveLeftData(
      [result('Add a new employee', unconfirmed('Casey-1b534l'))],
      [{ test: 'Add a new employee', records: ['Casey-1b534l'] }],
    )).toBe(1)
    expect(testsThatMayHaveLeftData([result('Add a new employee')], [{ test: 'Add a new employee', records: ['Casey-1b534l'] }])).toBe(0)
  })

  it('shows nothing when every cleanup was confirmed, nothing to clean up, or already gone', () => {
    const { container } = render(<RunSummaryStats summary={summary} results={[
      result('A', { expected: true, outcome: 'cleaned-up' }),
      result('B', { expected: true }),
      result('C', { expected: true, outcome: 'already-gone' }),
      result('D'),
    ]} />)
    expect(container.textContent).not.toContain('may have left data')
  })
})

describe('the note on a test\'s row', () => {
  it('names the record to check, with hover text, and keeps the test\'s own line', () => {
    render(<RunResultRows results={[result('Add a new employee', unconfirmed('Casey-1b534l'))]} />)
    const note = screen.getByText('Check that Casey-1b534l was removed')
    expect(note.parentElement!.getAttribute('title')).toBe("OttoTester tried to remove Casey-1b534l but couldn't confirm it's gone. If it's still in the app, delete it by hand. This doesn't change the test's result.")
    expect(screen.getByText('Add a new employee')).toBeTruthy()
  })

  it('names every record inline, joined as a sentence', () => {
    expect(checkRemovedNote(['Casey-1b534l', 'Casey-2c645m'])).toBe('Check that Casey-1b534l and Casey-2c645m were removed')
    expect(checkRemovedNote(['Casey-1b534l', 'Casey-2c645m', 'Casey-3d756n'])).toBe('Check that Casey-1b534l, Casey-2c645m and Casey-3d756n were removed')
  })

  it('shows no note on a row whose cleanup was confirmed', () => {
    const { container } = render(<RunResultRows results={[result('Add a leave type', { expected: true, outcome: 'cleaned-up' })]} />)
    expect(container.textContent).not.toContain('Check that')
  })

  it('counts a record named twice once', () => {
    expect(testsThatMayHaveLeftData([result('A', unconfirmed('a', 'a'))])).toBe(1)
  })

  it('tells long names apart by their full name, and cuts only what it shows', () => {
    const long = 'Casey-' + 'x'.repeat(70)
    render(<RunResultRows results={[result('Add a new employee', unconfirmed(long, long + 'y'))]} />)
    const shown = long.slice(0, 60)
    expect(screen.getByText(`Check that ${shown} and ${shown} were removed`)).toBeTruthy()
  })
})
