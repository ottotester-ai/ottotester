/**
 * The "Needs N" and "Needed by N" pills in the tests list. Pinned: which
 * rows get which pill, that a sign-in step gets none although every test
 * needs it, and that the tooltip names the tests.
 */
import { render, screen, within } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { TestsSidebar } from '../TestsSidebar'
import { PREREQUISITE_CASES } from '../../__tests__/prerequisiteCases'

function renderSidebar() {
  return render(
    <MemoryRouter>
      <TestsSidebar
        cases={PREREQUISITE_CASES}
        suites={[] as never}
        scriptByCaseId={{}}
        selection={null}
        groupBy="none"
        sortBy="priority"
        onSelect={vi.fn()}
        onGroupByChange={vi.fn()}
        onSortChange={vi.fn()}
        onRenameSuite={vi.fn()}
        onDeleteSuite={vi.fn()}
      />
    </MemoryRouter>,
  )
}

/** The pill texts on one test's row, in order. */
function pillsOf(name: string): string[] {
  const row = screen.getByTitle(name).closest('[id^="test-row-"]')! as HTMLElement
  return within(row).queryAllByText(/^Needs \d+$|^Needed by \d+$/).map((el) => el.textContent ?? '')
}

describe('TestsSidebar — prerequisite pills', () => {
  it('shows each test what it needs and what needs it', () => {
    renderSidebar()
    expect(pillsOf('Create an employee')).toEqual(['Needed by 1'])
    expect(pillsOf('Make the employee active')).toEqual(['Needs 1', 'Needed by 2'])
    expect(pillsOf('Terminate an employee')).toEqual(['Needs 1'])
    expect(pillsOf('Apply for leave')).toEqual(['Needs 1'])
    expect(pillsOf('Search the employee list')).toEqual([])
  })

  it('gives a sign-in step no pill, though every test needs it', () => {
    renderSidebar()
    expect(pillsOf('Sign in as Admin')).toEqual([])
  })

  it('names the tests in the tooltip', () => {
    renderSidebar()
    const row = screen.getByTitle('Make the employee active').closest('[id^="test-row-"]')! as HTMLElement
    expect(within(row).getByText('Needs 1')).toHaveAttribute('title', 'Needs Create an employee to run first.')
    expect(within(row).getByText('Needed by 2')).toHaveAttribute('title', 'Needed by Terminate an employee and Apply for leave.')
  })
})
