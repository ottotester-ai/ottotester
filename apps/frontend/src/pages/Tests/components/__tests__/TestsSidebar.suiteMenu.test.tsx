/**
 * Everything about a suite, in one place.
 *
 * Creating a suite was a button at the top right, renaming meant opening
 * the suite and knowing its name was editable, deleting meant opening it
 * and finding another control. Three places for one object.
 *
 * What is worth pinning is that the menu reaches all three AND that
 * clicking the row still opens the suite — a menu that stole the row's
 * click would trade one confusion for another.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { TestsSidebar } from '../TestsSidebar'

const SUITE = { id: 'suite-1', name: 'Smoke Suite', testCaseIds: ['tc-1'] }
const CASES = [
  { id: 'tc-1', name: 'Search patents', status: 'scripted', priority: 'P1', tags: [] },
]

const handlers = {
  onSelect: vi.fn(),
  onGroupByChange: vi.fn(),
  onSortChange: vi.fn(),
  onRenameSuite: vi.fn(),
  onDeleteSuite: vi.fn(),
}

beforeEach(() => Object.values(handlers).forEach(h => h.mockReset()))

function renderSidebar() {
  return render(
    <MemoryRouter><TestsSidebar
      cases={CASES as never}
      suites={[SUITE] as never}
      scriptByCaseId={{}}
      selection={null}
      groupBy="suite"
      sortBy="priority"
      {...handlers}
    /></MemoryRouter>,
  )
}

function openSuiteMenu() {
  fireEvent.click(screen.getByRole('button', { name: /More actions for Smoke Suite/i }))
}

describe('TestsSidebar — the per-suite menu', () => {
  it('names the suite it acts on', () => {
    renderSidebar()
    // Several of these on one screen; "More actions" repeated names none
    // of them to someone listening rather than looking.
    expect(screen.getByRole('button', { name: /More actions for Smoke Suite/i })).toBeInTheDocument()
  })

  it('offers renaming, opening and deleting from one menu', () => {
    renderSidebar()
    openSuiteMenu()
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Edit tests' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /Delete suite/ })).toBeInTheDocument()
  })

  it('asks the page to rename, rather than renaming in two places', () => {
    renderSidebar()
    openSuiteMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    // The name is already editable in the suite's own pane; this opens it
    // there instead of adding a second way to do the same thing.
    expect(handlers.onRenameSuite).toHaveBeenCalledWith('suite-1')
  })

  it('leaves deleting to the page, which also clears the selection', () => {
    renderSidebar()
    openSuiteMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete suite/ }))
    expect(handlers.onDeleteSuite).toHaveBeenCalledWith(expect.objectContaining({ id: 'suite-1' }))
  })

  it('still opens the suite when the row itself is clicked', () => {
    renderSidebar()
    fireEvent.click(screen.getByRole('button', { name: 'Smoke Suite' }))
    // The menu adds ways in; it must not take the obvious one away.
    expect(handlers.onSelect).toHaveBeenCalledWith({ kind: 'suite', id: 'suite-1' })
  })
})
