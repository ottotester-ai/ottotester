/**
 * SummaryCards — rendering and per-tile threshold coverage. The
 * `pendingHint` field (cold-start rework) replaced an older
 * dashboard-level `coldStart` boolean that fronted every tile at
 * once. Tests below pin the per-tile contract: the Flaky tile
 * shows a "needs ≥5 runs" hint until the run window crosses the
 * statistical floor, the other tiles render their actual values
 * (and a pass-rate delta as soon as ≥2 runs are in window) from
 * the first run forward. The Flaky tile's number is the triage Flaky
 * tab's count, so the two can't disagree.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import { afterEach } from 'vitest'

import { SummaryCards } from '../SummaryCards'
import type { TrendsResponse, TriageResponse } from '@/types'

afterEach(() => {
  cleanup()
})

/** Build a `TrendsResponse` with N synthetic runs. Each run has the
 * same pass rate so the split-window delta is `0 / no change` —
 * keeps assertions about pass-rate display deterministic without
 * having to hand-author run records. */
function makeTrends(runCount: number, passRate = 0.92): TrendsResponse {
  return {
    runs: Array.from({ length: runCount }, (_, i) => ({
      runId: `r${i}`,
      createdAt: new Date(Date.now() - i * 60_000).toISOString(),
      passRate,
      totalTests: 10,
      passed: Math.round(passRate * 10),
      failed: Math.round((1 - passRate) * 10),
      skipped: 0,
    })),
    window: { from: '', to: '' },
  } as unknown as TrendsResponse
}

const TRIAGE_EMPTY: TriageResponse = {
  bucketMeta: { newFailures: { total: 0 }, flaky: { total: 0 } },
} as unknown as TriageResponse

/** Resolve the rendered Card element that contains the given label. */
function cardFor(label: string): HTMLElement {
  // The label sits inside the card; walk up to the nearest <div>
  // wrapping the whole tile (the outer Card render).
  const labelEl = screen.getByText(label)
  const card = labelEl.closest('.opacity-60, .text-card-foreground, [class*="rounded"]') as HTMLElement | null
  // Fall back to two-up if the closest match was the inner padding wrapper.
  return card ?? labelEl.parentElement!.parentElement!
}

describe('SummaryCards — first-run rendering (cold-start rework)', () => {
  it('renders the Pass rate value from the first run (no longer gated)', () => {
    render(
      <SummaryCards trends={makeTrends(1, 0.8)} triage={TRIAGE_EMPTY} />,
    )
    // Pass rate value visible, not the dash placeholder.
    const passCard = within(cardFor('Pass rate'))
    expect(passCard.getByText('80%')).toBeInTheDocument()
  })

  it('does NOT show a pass-rate delta on the first run (no prior window)', () => {
    render(
      <SummaryCards trends={makeTrends(1, 0.8)} triage={TRIAGE_EMPTY} />,
    )
    expect(screen.queryByText(/no change|▲|▼|pts/)).toBeNull()
  })

  it('shows a pass-rate delta from the second run forward', () => {
    // Two runs at the same pass rate → midpoint split, delta resolves
    // to "no change" — the load-bearing assertion is that the delta
    // LINE is rendered at all, not which direction it points.
    render(
      <SummaryCards trends={makeTrends(2)} triage={TRIAGE_EMPTY} />,
    )
    expect(screen.getByText('no change')).toBeInTheDocument()
  })

  it('renders the Runs count from the first run', () => {
    render(
      <SummaryCards trends={makeTrends(1)} triage={TRIAGE_EMPTY} />,
    )
    const runsCard = within(cardFor('Runs'))
    expect(runsCard.getByText('1')).toBeInTheDocument()
  })
})

describe('SummaryCards — Flaky tile statistical floor', () => {
  // Only the Flaky tile carries the ≥5-runs floor — flakiness needs
  // a meaningful window of repeated attempts. The other three tiles
  // are pure point measurements or a 2-run-derived delta and do not
  // gate on this constant.

  it.each([1, 2, 3, 4])(
    'flags the Flaky tile with "needs ≥5 runs" when runs=%i',
    (runCount) => {
      render(
        <SummaryCards
          trends={makeTrends(runCount)}
         
          triage={TRIAGE_EMPTY}
        />,
      )
      const flakyCard = within(cardFor('Flaky'))
      expect(flakyCard.getByText(/needs ≥5 runs/i)).toBeInTheDocument()
      // The numeric value still renders (it's just hint-annotated)
      // so the user sees motion as the count changes run-over-run.
      expect(flakyCard.getByText('0')).toBeInTheDocument()
    },
  )

  it('drops the "needs ≥5 runs" hint once the window crosses 5 runs', () => {
    render(
      <SummaryCards
        trends={makeTrends(5)}
       
        triage={TRIAGE_EMPTY}
      />,
    )
    expect(screen.queryByText(/needs ≥5 runs/i)).toBeNull()
  })

  it('does NOT apply the hint to the other three tiles even with 0 runs', () => {
    render(
      <SummaryCards
        trends={makeTrends(0)}
       
        triage={TRIAGE_EMPTY}
      />,
    )
    // The hint copy appears EXACTLY once — on the Flaky tile only.
    expect(screen.getAllByText(/needs ≥5 runs/i)).toHaveLength(1)
  })
})

describe('SummaryCards — Pass rate sparkline', () => {
  /** Trends with VARYING pass rates so the sparkline has real movement
   * (a flat series is intentionally suppressed). */
  function makeVariedTrends(rates: number[]): TrendsResponse {
    return {
      runs: rates.map((pr, i) => ({
        runId: `r${i}`,
        createdAt: new Date(Date.now() - i * 60_000).toISOString(),
        passRate: pr,
        totalTests: 10,
        passed: Math.round(pr * 10),
        failed: Math.round((1 - pr) * 10),
        skipped: 0,
      })),
      window: { from: '', to: '' },
    } as unknown as TrendsResponse
  }

  it('draws a pass-rate sparkline when ≥2 runs vary', () => {
    const { container } = render(
      <SummaryCards trends={makeVariedTrends([0.8, 0.9, 1.0])} triage={TRIAGE_EMPTY} />,
    )
    // Exactly one sparkline polyline — only the Pass rate tile has one
    // (Runs / Flaky / Newly failing carry no time series).
    expect(container.querySelectorAll('polyline')).toHaveLength(1)
  })

  it('draws no sparkline when the pass rate is flat (uniform data)', () => {
    // makeTrends pins every run to the same pass rate → no movement →
    // suppressed (avoids a meaningless flat horizontal line).
    const { container } = render(
      <SummaryCards trends={makeTrends(3)} triage={TRIAGE_EMPTY} />,
    )
    expect(container.querySelectorAll('polyline')).toHaveLength(0)
  })

  it('draws no sparkline with a single run', () => {
    const { container } = render(
      <SummaryCards trends={makeTrends(1)} triage={TRIAGE_EMPTY} />,
    )
    expect(container.querySelectorAll('polyline')).toHaveLength(0)
  })
})

describe('SummaryCards — extra tiles (coverage tiles inline)', () => {
  /** The grid container is the nearest ancestor carrying a grid-cols class. */
  function gridContainer(): HTMLElement {
    return screen.getByText('Pass rate').closest('[class*="grid-cols"]') as HTMLElement
  }

  it('renders one extra tile and widens the grid to 5 columns', () => {
    render(
      <SummaryCards
        trends={makeTrends(1)}
       
        triage={TRIAGE_EMPTY}
        extraTiles={[<div key="a" data-testid="extra-tile">Extra</div>]}
      />,
    )
    expect(screen.getByTestId('extra-tile')).toBeInTheDocument()
    expect(gridContainer().className).toMatch(/md:grid-cols-5/)
    expect(gridContainer().className).not.toMatch(/md:grid-cols-4/)
  })

  it('renders two extra tiles and widens the grid to 6 columns', () => {
    render(
      <SummaryCards
        trends={makeTrends(1)}
       
        triage={TRIAGE_EMPTY}
        extraTiles={[
          <div key="a" data-testid="extra-tile-1">Test coverage</div>,
          <div key="b" data-testid="extra-tile-2">Requirements</div>,
        ]}
      />,
    )
    expect(screen.getByTestId('extra-tile-1')).toBeInTheDocument()
    expect(screen.getByTestId('extra-tile-2')).toBeInTheDocument()
    expect(gridContainer().className).toMatch(/md:grid-cols-6/)
  })

  it('renders three extra tiles and widens the grid to 7 columns', () => {
    render(
      <SummaryCards
        trends={makeTrends(1)}
       
        triage={TRIAGE_EMPTY}
        extraTiles={[
          <div key="a" data-testid="t1">Test coverage</div>,
          <div key="b" data-testid="t2">Requirements</div>,
          <div key="c" data-testid="t3">Defects</div>,
        ]}
      />,
    )
    expect(screen.getByTestId('t3')).toBeInTheDocument()
    expect(gridContainer().className).toMatch(/md:grid-cols-7/)
  })

  it('places the extra tiles right after Pass rate, before Runs, in order', () => {
    render(
      <SummaryCards
        trends={makeTrends(1)}
       
        triage={TRIAGE_EMPTY}
        extraTiles={[
          <div key="a" data-testid="extra-tile-1">First</div>,
          <div key="b" data-testid="extra-tile-2">Second</div>,
        ]}
      />,
    )
    const passRate = screen.getByText('Pass rate')
    const first = screen.getByTestId('extra-tile-1')
    const second = screen.getByTestId('extra-tile-2')
    const runs = screen.getByText('Runs')
    // DOM order: Pass rate → first extra → second extra → Runs.
    expect(passRate.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(second.compareDocumentPosition(runs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('stays at 4 columns when no extra tiles are provided', () => {
    render(
      <SummaryCards trends={makeTrends(1)} triage={TRIAGE_EMPTY} />,
    )
    expect(gridContainer().className).toMatch(/md:grid-cols-4/)
    expect(gridContainer().className).not.toMatch(/md:grid-cols-5/)
  })
})

describe('SummaryCards — empty-window rendering', () => {
  it('shows placeholder values when there are no runs in the window', () => {
    render(
      <SummaryCards
        trends={makeTrends(0)}
       
        triage={TRIAGE_EMPTY}
      />,
    )
    // Pass rate is unknown without runs.
    expect(within(cardFor('Pass rate')).getByText('—')).toBeInTheDocument()
    // Runs count is the genuine zero.
    expect(within(cardFor('Runs')).getByText('0')).toBeInTheDocument()
  })

  it('shows "—" on count tiles until the underlying query lands', () => {
    // Distinct from "loaded but empty" — `undefined` from the query
    // hook means we don't know yet, render '—' rather than a
    // confident '0' that would misread as "no flaky / no regressions".
    render(
      <SummaryCards
        trends={makeTrends(1)}
        triage={undefined}
      />,
    )
    expect(within(cardFor('Flaky')).getByText('—')).toBeInTheDocument()
    expect(within(cardFor('Newly failing')).getByText('—')).toBeInTheDocument()
  })

  it('does NOT show the Flaky "needs ≥5 runs" hint while the triage list is in-flight', () => {
    // Regression guard: the pendingHint
    // contract says "a real number is shown but needs more runs"
    // — distinct from "data unknown" (rendered as '—'). When the
    // count hasn't resolved yet, the card shows '—' and the hint
    // must stay off the surface to avoid conflating the two states.
    // Once it lands and runs are still below the floor, the hint
    // appears alongside the real count.
    render(
      <SummaryCards
        trends={makeTrends(1)}
        triage={undefined}
      />,
    )
    const flakyCard = within(cardFor('Flaky'))
    expect(flakyCard.getByText('—')).toBeInTheDocument()
    expect(screen.queryByText(/needs ≥5 runs/i)).toBeNull()
  })
})

describe('SummaryCards — the Flaky tile is the Flaky tab\'s count', () => {
  const triage = (flaky: number, resolved = 0): TriageResponse => ({
    bucketMeta: { newFailures: { total: 0 }, flaky: { total: flaky, returned: Math.min(flaky, 2) }, resolved: { total: resolved } },
  }) as unknown as TriageResponse

  it('shows the triage Flaky bucket\'s whole total, not the rows the tab has paged in', () => {
    render(<SummaryCards trends={makeTrends(5)} triage={triage(7)} />)
    expect(within(cardFor('Flaky')).getByText('7')).toBeInTheDocument()
  })

  it('counts 0 for a test that failed once and has passed since, which triage files as Resolved', () => {
    render(<SummaryCards trends={makeTrends(5)} triage={triage(0, 1)} />)
    expect(within(cardFor('Flaky')).getByText('0')).toBeInTheDocument()
  })
})
