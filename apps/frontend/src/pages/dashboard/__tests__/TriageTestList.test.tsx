/**
 * TriageTestList — name-filter tests.
 *
 * Covers the test-name search box behavior: filtering the loaded
 * rows, the "N of M match" summary, and the no-match empty state.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { TriageTestList } from '../components/TriageTestList'
import type { TriageEntry, TriageBucketKey, TriageBucketMeta } from '@/types'

function entry(testName: string): TriageEntry {
  return {
    testCaseId: `case-${testName}`,
    testName,
    status: 'failed',
    streakLength: 0,
    last12Outcomes: [],
    last12RunIds: [],
  }
}

function renderList(opts: {
  entries: TriageEntry[]
  nameFilter?: string
  meta?: TriageBucketMeta
}) {
  return render(
    <MemoryRouter>
      <TriageTestList
        entries={opts.entries}
        meta={
          opts.meta ?? {
            total: opts.entries.length,
            returned: opts.entries.length,
          }
        }
        bucket={'all' as TriageBucketKey}
        isLoading={false}
        error={null}
        onLoadMore={() => {}}
        buildTestHref={() => '/run/x'}
        buildRunHref={() => '/run/x'}
        nameFilter={opts.nameFilter}
      />
    </MemoryRouter>,
  )
}

describe('TriageTestList — name filter', () => {
  it('shows every row when no filter is set', () => {
    renderList({ entries: [entry('login flow'), entry('checkout flow')] })
    expect(screen.getByText('login flow')).toBeInTheDocument()
    expect(screen.getByText('checkout flow')).toBeInTheDocument()
  })

  it('narrows to rows whose name matches the filter (case-insensitive)', () => {
    renderList({
      entries: [entry('login flow'), entry('checkout flow')],
      nameFilter: 'CHECKOUT',
    })
    expect(screen.queryByText('login flow')).not.toBeInTheDocument()
    expect(screen.getByText('checkout flow')).toBeInTheDocument()
  })

  it('shows a "N of M match" summary while filtering', () => {
    renderList({
      entries: [
        entry('login flow'),
        entry('checkout flow'),
        entry('logout flow'),
      ],
      nameFilter: 'flow',
    })
    expect(
      screen.getByText('3 of 3 loaded tests match "flow"'),
    ).toBeInTheDocument()
  })

  it('shows the no-match notice when the filter excludes everything', () => {
    renderList({
      entries: [entry('login flow'), entry('checkout flow')],
      nameFilter: 'zzz-nonexistent',
    })
    // Default meta carries no nextCursor → "No tests match …".
    expect(screen.getByText(/no tests match/i)).toBeInTheDocument()
  })

  it('keeps "Load more" available when a filter excludes every loaded row', () => {
    renderList({
      entries: [entry('login flow'), entry('checkout flow')],
      nameFilter: 'zzz-nonexistent',
      meta: { total: 50, returned: 2, nextCursor: 'cursor-abc' },
    })
    expect(screen.getByText(/Load more to widen/i)).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Load more/i }),
    ).toBeInTheDocument()
  })
})
