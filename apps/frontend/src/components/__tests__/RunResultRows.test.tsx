/**
 * RunResultRows renders one row per test outcome, and nothing when there are
 * no results yet — so it is safe to drop onto the live-run card while a run is
 * still going. A test that ran in an own copy of a chain (ADR 0041)
 * shows one label per run under its line.
 */
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { RunResultRows, copyRunLabel } from '../RunResultRows'
import type { TestCopyOutcome, TestExecutionStatus, TestRun } from '@/types'

function result(over: Partial<TestRun['results'][number]>): TestRun['results'][number] {
  return {
    id: 'r1', runId: 'run-1', category: 'search', name: 'A test',
    status: 'passed', steps: [], duration: 5000, ...over,
  }
}

describe('RunResultRows', () => {
  it('renders a row per test with its name', () => {
    render(<RunResultRows results={[
      result({ id: 'r1', name: 'First test' }),
      result({ id: 'r2', name: 'Second test', status: 'failed' }),
    ]} />)
    expect(screen.getByText('First test')).toBeInTheDocument()
    expect(screen.getByText('Second test')).toBeInTheDocument()
  })

  it('renders nothing when there are no results', () => {
    const { container } = render(<RunResultRows results={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  // A data row's failure can be read without opening its report.
  it("shows a failed test's error under its line, the whole text on hover", () => {
    // As Playwright writes it, with a blank line after the first.
    const error = "Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('US-6285999-B1')\nExpected: visible"
    const { container } = render(<RunResultRows results={[
      result({ id: 'r1', name: 'Download A Patent PDF', status: 'passed' }),
      result({ id: 'r2', name: 'Download A Patent PDF [row 2]', status: 'failed', error }),
    ]} />)
    const shown = screen.getByText(/getByText\('US-6285999-B1'\)/)
    expect(shown).toHaveClass('line-clamp-2')
    // Blank lines skipped, so the two lines shown are the message and the locator.
    expect(shown.textContent!.split('\n').slice(0, 2)).toEqual(["Error: expect(locator).toBeVisible() failed", "Locator: getByText('US-6285999-B1')"])
    expect(container.querySelector('[title^="Error: expect"]')?.getAttribute('title')).toBe(error)
  })

  it('shows no error for a passed or skipped test, even one that carries a reason', () => {
    render(<RunResultRows results={[
      result({ id: 'r1', name: 'Download A Patent PDF', status: 'passed' }),
      result({ id: 'r2', name: 'Create an employee [row 2]', status: 'skipped', error: 'Prerequisite tests run only their first row for now.' }),
    ]} />)
    expect(screen.queryByText(/Prerequisite tests/)).not.toBeInTheDocument()
  })
})

const TERMINATE: Pick<TestCopyOutcome, 'copy' | 'copyFor'> = { copy: 'tc-terminate', copyFor: 'Terminate an employee' }

/** The labels under a row, in the order shown. */
function labels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('span[title]')].map(e => e.textContent ?? '')
}

describe('RunResultRows, a test that ran in own copies', () => {
  it('shows one label per run, shared first, then each copy', () => {
    const { container } = render(<RunResultRows results={[
      result({
        name: 'Add a new employee', status: 'failed',
        copies: [{ status: 'passed', duration: 41000 }, { ...TERMINATE, status: 'failed', duration: 9000 }],
      }),
    ]} />)
    expect(labels(container)).toEqual(['Shared: passed', 'For “Terminate an employee”: failed'])
  })

  it("names a test's own copy as its own", () => {
    const { container } = render(<RunResultRows results={[
      result({ name: 'Terminate an employee', copies: [{ ...TERMINATE, status: 'passed', duration: 52000 }] }),
    ]} />)
    expect(labels(container)).toEqual(['Its own copy: passed'])
  })

  it('leaves a test with no copies as it was', () => {
    const { container } = render(<RunResultRows results={[result({ name: 'Update a middle name' })]} />)
    expect(labels(container)).toEqual([])
    expect(container.querySelector('.border.rounded-lg')!.children).toHaveLength(1)
  })

  it("reads a skipped copy as didn't run, and keeps the row's saved status", () => {
    const { container } = render(<RunResultRows results={[
      result({
        name: 'Add a new employee', status: 'passed',
        copies: [{ status: 'passed', duration: 41000 }, { ...TERMINATE, status: 'skipped', duration: 0 }],
      }),
    ]} />)
    expect(labels(container)).toEqual(['Shared: passed', "For “Terminate an employee”: didn't run"])
    // The row's icon is the passed one the server saved, not a skip's clock.
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('text-success')
  })
})

describe('copyRunLabel', () => {
  const WORDS: Array<[TestExecutionStatus, string]> = [
    ['passed', 'passed'],
    ['failed', 'failed'],
    ['skipped', "didn't run"],
    ['timedOut', 'timed out'],
    ['interrupted', 'interrupted'],
  ]

  it.each(WORDS)('words a %s copy as "%s", from a saved or a live copy alike', (status, words) => {
    const saved: TestCopyOutcome = { ...TERMINATE, status, duration: 0 }
    // A live copy carries fields the server never saves. None changes the
    // label, so it reads the same after a reload.
    const live = { ...saved, order: 2, notStarted: true, steps: [{ id: 's', name: 'Step', status: 'failed' }] } as TestCopyOutcome
    expect(copyRunLabel(saved, 'Add a new employee')).toBe(`For “Terminate an employee”: ${words}`)
    expect(copyRunLabel(live, 'Add a new employee')).toBe(copyRunLabel(saved, 'Add a new employee'))
    expect(copyRunLabel({ status, duration: 0 }, 'Add a new employee')).toBe(`Shared: ${words}`)
  })
})
