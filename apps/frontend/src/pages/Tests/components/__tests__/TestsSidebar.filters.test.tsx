/**
 * The Tests-sidebar filter layout stays two-per-row.
 *
 * The four filters used to sit four-across in one flex row, which squeezed each
 * control until its selected label clipped to a fragment ("All St", "All Inte").
 * The fix is layout — two per row — so there is no logic to test, and jsdom has
 * no layout engine to measure pixels. What these tests CAN pin, so the specific
 * regression can't return unnoticed, is the layout decision itself: the four
 * filters live in a two-column grid (revert it to four-across and this fails),
 * and their labels are the full words (shorten one to dodge a clip and this
 * fails). Real pixel behavior still wants a glance in the browser at the
 * panel's 260px minimum.
 */
import { render } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { TestsSidebar } from '../TestsSidebar'
import { optionLabels, selectButtons, selectShowing } from '@/__tests__/chooseOption'

const CASES = [{ id: 'tc-1', name: 'Search patents', status: 'scripted', priority: 'P1', tags: [] }]

function renderSidebar() {
  return render(
    <MemoryRouter>
      <TestsSidebar
        cases={CASES as never}
        suites={[] as never}
        scriptByCaseId={{}}
        selection={null}
        groupBy="suite"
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

describe('TestsSidebar — filter layout', () => {
  it('keeps each filter’s full "show all" label', () => {
    renderSidebar()
    for (const label of ['All Status', 'All Intents', 'All Health', 'All Types']) {
      expect(selectButtons().some((b) => optionLabels(b).includes(label))).toBe(true)
    }
  })

  it('lays the four filters two-per-row, not four-across', () => {
    // The clipping came from four controls sharing one flex row. Pin that the
    // four filters sit in a two-column grid, so reverting to the old
    // four-across row (or dropping the grid) fails here rather than silently
    // re-clipping in the resizable sidebar.
    renderSidebar()
    const grid = selectShowing('All Status').closest('div.grid')
    expect(grid).not.toBeNull()
    expect(grid?.className).toContain('grid-cols-2')
    expect(selectButtons().filter((b) => grid?.contains(b))).toHaveLength(4)
  })
})
