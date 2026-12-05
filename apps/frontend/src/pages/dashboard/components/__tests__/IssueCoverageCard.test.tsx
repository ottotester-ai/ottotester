/**
 * IssueCoverageCard: the Requirements covered and Defects covered tiles,
 * one component (dimension via props).
 *
 *   - Coverage pill + `{covered} of {total}` count.
 *   - The Requirements tile's second line, "N of M proposed tests scripted",
 *     shown with or without requirements.
 *   - The empty state pointing to Sources.
 *   - The tooltip naming every source.
 *   - Loading / error states, pill colors, the trend sparkline.
 */
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
import { describe, it, expect } from 'vitest'
import { IssueCoverageCard } from '../IssueCoverageCard'
import { DEFECTS_COVERAGE_TOOLTIP, DEFECTS_GAP_LABELS } from '@/lib/issueCoverage'
import type { IssueCoverageResult, IssueCoverageTrendPoint } from '@/types'

function makeCoverage(over: Partial<IssueCoverageResult> = {}): IssueCoverageResult {
  return {
    applicationId: over.applicationId ?? 'app-1',
    variantId: over.variantId ?? 'v-1',
    dimension: over.dimension ?? 'requirement',
    total: over.total ?? 10,
    coveredCount: over.coveredCount ?? 5,
    coveredPct: over.coveredPct ?? 50,
    byIssue: over.byIssue ?? [],
  }
}
const empty = () => makeCoverage({ total: 0, coveredCount: 0, coveredPct: 0 })
const renderIn = (ui: ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>)

describe('IssueCoverageCard', () => {
  it('renders the label, coverage pill, covered-of-total count, and the proposed tests line', () => {
    renderIn(
      <IssueCoverageCard coverage={makeCoverage()} isLoading={false} isError={false} ideas={{ scripted: 14, total: 30 }} />,
    )
    expect(screen.getByText('Requirements covered')).toBeInTheDocument()
    expect(screen.getByText('50%')).toBeInTheDocument()
    expect(screen.getByText('5 of 10')).toBeInTheDocument()
    expect(screen.getByText('14 of 30 proposed tests scripted')).toBeInTheDocument()
  })

  it('with no requirements, says so, links to Sources, and still shows the proposed tests line', () => {
    renderIn(
      <IssueCoverageCard
        coverage={empty()}
        isLoading={false}
        isError={false}
        sourcesHref="/w/ws/tests?sources=open"
        ideas={{ scripted: 9, total: 37 }}
      />,
    )
    expect(screen.getByText(/No requirements yet\./)).toBeInTheDocument()
    expect(screen.getByText(/or connect an issue tracker\./)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Mark a document as Requirements' })
    expect(link).toHaveAttribute('href', '/w/ws/tests?sources=open')
    expect(screen.getByText('9 of 37 proposed tests scripted')).toBeInTheDocument()
    expect(screen.queryByText('0%')).toBeNull()
  })

  it('says how many documents are waiting for their requirements to be confirmed, with a link to review them', () => {
    renderIn(
      <IssueCoverageCard
        coverage={{ ...empty(), documentsAwaitingReview: 2 }}
        isLoading={false}
        isError={false}
        sourcesHref="/w/ws/tests?sources=open"
      />,
    )
    expect(screen.getByText(/2 documents waiting for review\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/w/ws/tests?sources=open')
  })

  it('shows no waiting line when no document is waiting', () => {
    renderIn(<IssueCoverageCard coverage={makeCoverage()} isLoading={false} isError={false} />)
    expect(screen.queryByText(/waiting for review/)).toBeNull()
  })

  it('shows the proposed tests line even when the app has no proposed tests yet', () => {
    renderIn(
      <IssueCoverageCard coverage={empty()} isLoading={false} isError={false} ideas={{ scripted: 0, total: 0 }} />,
    )
    expect(screen.getByText('0 of 0 proposed tests scripted')).toBeInTheDocument()
  })

  it('the Defects tile has its own empty state and no proposed tests line', () => {
    renderIn(
      <IssueCoverageCard
        coverage={empty()}
        isLoading={false}
        isError={false}
        label="Defects covered"
        labels={DEFECTS_GAP_LABELS}
        tooltip={DEFECTS_COVERAGE_TOOLTIP}
        sourcesHref="/x"
      />,
    )
    expect(screen.getByText('Defects covered')).toBeInTheDocument()
    expect(screen.getByText(/No defects yet\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Mark a document as Defects' })).toBeInTheDocument()
    expect(screen.queryByText(/proposed tests scripted/)).toBeNull()
  })

  it('reveals the tooltip naming both sources and the second line', async () => {
    renderIn(<IssueCoverageCard coverage={makeCoverage()} isLoading={false} isError={false} />)
    await userEvent.hover(screen.getByRole('button', { name: /About Requirements covered/i }))
    const tip = await screen.findByRole('tooltip')
    expect(tip.textContent).toBe(
      "A requirement is something the app must do: a part of a document you marked as Requirements and confirmed, or a story from your issue tracker. It's covered when at least one of its proposed tests has a passing test. A requirement with no proposed tests yet counts as not covered. The second line counts every proposed test that has a script, including ones from reference guides.",
    )
  })

  it('renders loading and error states', () => {
    const { rerender } = renderIn(
      <IssueCoverageCard coverage={undefined} isLoading={true} isError={false} />,
    )
    expect(screen.getByText(/Loading/i)).toBeInTheDocument()
    rerender(<MemoryRouter><IssueCoverageCard coverage={undefined} isLoading={false} isError={true} /></MemoryRouter>)
    expect(screen.getByText(/Couldn't load/i)).toBeInTheDocument()
  })

  describe('the trend line', () => {
    const point = (runId: string, coveredPct: number): IssueCoverageTrendPoint => ({
      runId, capturedAt: '2026-06-01T00:00:00Z', dimension: 'requirement', total: 29, coveredCount: 0, coveredPct,
    })
    const ys = (el: Element | null) =>
      (el?.getAttribute('points') ?? '').split(' ').map(xy => Number(xy.split(',')[1]))

    it('ends with a Now point equal to the headline, after the unchanged run points', () => {
      const { container } = renderIn(
        <IssueCoverageCard
          coverage={makeCoverage({ coveredPct: 80 })}
          isLoading={false}
          isError={false}
          trendPoints={[point('r1', 34), point('r2', 62)]}
        />,
      )
      const [saved, step] = Array.from(container.querySelectorAll('polyline'))
      // The run points are drawn as they are, solid.
      expect(saved!.getAttribute('points')!.split(' ')).toHaveLength(2)
      expect(saved!.getAttribute('stroke-dasharray')).toBeNull()
      // A dashed step leads from the last run to Now, the highest value
      // here, so it sits at the top of the line (y = 2, the padding).
      expect(step!.getAttribute('stroke-dasharray')).toBe('3 3')
      expect(ys(step!)[0]).toBeCloseTo(ys(saved!)[1]!)
      expect(ys(step!)[1]).toBe(2)
      expect(screen.getByTestId('sparkline-live-dot')).toBeInTheDocument()
      expect(screen.getByText('Now')).toBeInTheDocument()
      expect(container.querySelector('[title]')?.getAttribute('title'))
        .toBe('Covered over 2 runs: 34% to 62%. Now: 80%')
      // The trend is recounted with today's settings, and says so.
      expect(screen.getByText("Counted using today's document settings.")).toBeInTheDocument()
    })

    it('puts Now below the last run when coverage has dropped since', () => {
      const { container } = renderIn(
        <IssueCoverageCard
          coverage={makeCoverage({ coveredPct: 20 })}
          isLoading={false}
          isError={false}
          trendPoints={[point('r1', 34), point('r2', 62)]}
        />,
      )
      const [, step] = Array.from(container.querySelectorAll('polyline'))
      // Now is the lowest value, so it sits at the bottom (y = 28 - 2).
      expect(ys(step!)[1]).toBe(26)
      expect(ys(step!)[1]).toBeGreaterThan(ys(step!)[0]!)
      const dot = screen.getByTestId('sparkline-live-dot')
      expect(dot.style.top).toBe('22px')
      expect(dot.style.left).toBe('calc(100% - 4px)')
    })

    it('draws a line from one saved run when its value differs from Now', () => {
      const { container } = renderIn(
        <IssueCoverageCard coverage={makeCoverage({ coveredPct: 64 })} isLoading={false} isError={false} trendPoints={[point('r1', 57)]} />,
      )
      const lines = container.querySelectorAll('polyline')
      expect(lines).toHaveLength(1)
      expect(lines[0]!.getAttribute('stroke-dasharray')).toBe('3 3')
      expect(container.querySelector('[title]')?.getAttribute('title')).toBe('Covered over 1 run: 57%. Now: 64%')
    })

    it('draws no line without a saved run', () => {
      const { container } = renderIn(
        <IssueCoverageCard coverage={makeCoverage()} isLoading={false} isError={false} trendPoints={[]} />,
      )
      expect(container.querySelectorAll('polyline')).toHaveLength(0)
      expect(screen.queryByText('Now')).toBeNull()
    })

    it('draws no line when every point, Now included, is the same', () => {
      const { container } = renderIn(
        <IssueCoverageCard
          coverage={makeCoverage({ coveredPct: 50 })}
          isLoading={false}
          isError={false}
          trendPoints={[point('r1', 50), point('r2', 50)]}
        />,
      )
      expect(container.querySelectorAll('polyline')).toHaveLength(0)
      expect(screen.queryByText("Counted using today's document settings.")).toBeNull()
    })
  })

  it('colors the pill by percent (green high, red low)', () => {
    const { rerender } = renderIn(
      <IssueCoverageCard coverage={makeCoverage({ coveredPct: 95 })} isLoading={false} isError={false} />,
    )
    expect(screen.getByText('95%').className).toMatch(/green/)
    rerender(
      <MemoryRouter>
        <IssueCoverageCard coverage={makeCoverage({ coveredPct: 20 })} isLoading={false} isError={false} />
      </MemoryRouter>,
    )
    expect(screen.getByText('20%').className).toMatch(/red/)
  })
})
