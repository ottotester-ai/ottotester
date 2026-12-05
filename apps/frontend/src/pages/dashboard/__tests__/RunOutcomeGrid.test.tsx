/**
 * RunOutcomeGrid rendering tests — covers the grid-of-dots
 * acceptance criteria: cells render, are clickable into run-detail,
 * the selected cell has the outline class.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { RunOutcomeGrid } from '../components/RunOutcomeGrid'
import type { TrendsRunEntry } from '@/types'

function mkRun(overrides: Partial<TrendsRunEntry> & { runId: string }): TrendsRunEntry {
  return {
    createdAt: '2026-05-01T00:00:00.000Z',
    tags: {},
    runType: 'replay',
    totalTests: 10,
    passed: 10,
    failed: 0,
    skipped: 0,
    flaky: 0,
    durationMs: 60_000,
    passRate: 1,
    ...overrides,
  }
}

function mkRuns(n: number): TrendsRunEntry[] {
  return Array.from({ length: n }, (_, i) => mkRun({ runId: `run-${i}` }))
}

describe('RunOutcomeGrid', () => {
  it('renders one cell per run for a 30-run dataset', () => {
    const runs = mkRuns(30)
    render(
      <MemoryRouter>
        <RunOutcomeGrid runs={runs} buildRunHref={(id) => `/r/${id}`} />
      </MemoryRouter>,
    )
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(30)
  })

  it('renders cells for 100 and 182 runs (large windows)', () => {
    for (const n of [100, 182]) {
      const { unmount } = render(
        <MemoryRouter>
          <RunOutcomeGrid runs={mkRuns(n)} buildRunHref={(id) => `/r/${id}`} />
        </MemoryRouter>,
      )
      expect(screen.getAllByRole('listitem')).toHaveLength(n)
      unmount()
    }
  })

  it('each cell links to the run-detail href returned by buildRunHref', () => {
    const runs = [
      mkRun({ runId: 'r-a' }),
      mkRun({ runId: 'r-b' }),
    ]
    render(
      <MemoryRouter>
        <RunOutcomeGrid
          runs={runs}
          buildRunHref={(id) => `/workspaces/ws/variants/v/runs/${id}`}
        />
      </MemoryRouter>,
    )
    const links = screen.getAllByRole('listitem') as HTMLAnchorElement[]
    expect(links[0]?.getAttribute('href')).toContain('/runs/r-b') // oldest-first; r-b was index 1 (older)
    expect(links[1]?.getAttribute('href')).toContain('/runs/r-a')
  })

  it('marks the selected cell with data-selected', () => {
    const runs = [
      mkRun({ runId: 'r-a' }),
      mkRun({ runId: 'r-b' }),
    ]
    render(
      <MemoryRouter>
        <RunOutcomeGrid
          runs={runs}
          selectedRunId="r-a"
          buildRunHref={(id) => `/r/${id}`}
        />
      </MemoryRouter>,
    )
    const selected = document.querySelector('[data-run-id="r-a"]')
    expect(selected).not.toBeNull()
    expect(selected?.getAttribute('data-selected')).toBe('true')
    // Ring outline applied
    expect(selected?.className).toContain('ring-2')
  })

  it('renders empty state when runs[] is empty', () => {
    render(
      <MemoryRouter>
        <RunOutcomeGrid runs={[]} buildRunHref={() => '/'} />
      </MemoryRouter>,
    )
    expect(screen.getByText(/no runs in this window/i)).toBeInTheDocument()
  })

  it('colors a failing run with the destructive class', () => {
    const runs = [mkRun({ runId: 'r-fail', failed: 3, passed: 7 })]
    render(
      <MemoryRouter>
        <RunOutcomeGrid runs={runs} buildRunHref={(id) => `/r/${id}`} />
      </MemoryRouter>,
    )
    const cell = document.querySelector('[data-run-id="r-fail"]')
    expect(cell?.className).toContain('bg-destructive')
  })
})
