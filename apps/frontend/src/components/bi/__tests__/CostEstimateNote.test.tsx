/**
 * The cost-estimate note: its two lines read exactly as agreed, and the
 * screens that show AI spend all render this one component (the Usage
 * and drill-down tests check their own mounts). Covers the summary-card
 * mount here, since `KpiStrip` has no test file of its own, and the
 * "By test" note that now defers to it.
 */
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  biAPI: {
    kpiSummary: () =>
      Promise.resolve({
        totalCostCents: 1248,
        runCount: 37,
        totalTokens: 4812233,
        totalPlaywrightRuntimeMs: 8_640_000,
        meanTqi: null,
      }),
    testCostReport: () => Promise.resolve({ rows: [], truncated: false, rowCap: 0 }),
    reportCsv: () => Promise.resolve(''),
  },
}))

const { CostEstimateNote } = await import('../CostEstimateNote')
const { KpiStrip } = await import('../KpiStrip')
const { TestCostTable } = await import('../qualityReport/TestCostTable')

const HEADLINE = 'Estimated. Check your model supplier for actual cost.'
const BODY =
  "These amounts are worked out from each AI supplier's published prices, or taken from the " +
  "supplier's own figure when it gives one. Your bill from the supplier, or from OttoCloud if " +
  'you buy AI from us, is the actual cost. The token counts behind them are our best estimate ' +
  'from what each supplier reports. Suppliers count and split up tokens differently, ' +
  "especially reused (cached) input and the model's thinking, so a count here can differ from " +
  "the supplier's own."

function withQueries(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

describe('CostEstimateNote', () => {
  it('reads exactly the agreed headline and line under it', () => {
    render(<CostEstimateNote />)
    expect(screen.getByText(HEADLINE)).toBeInTheDocument()
    expect(screen.getByText(BODY)).toBeInTheDocument()
  })
})

describe('KpiStrip', () => {
  it('shows the note once, after the four summary cards', async () => {
    const { container } = withQueries(<KpiStrip filter={{}} />)
    expect(await screen.findByText('$12.48')).toBeInTheDocument()
    expect(screen.getAllByText(HEADLINE)).toHaveLength(1)
    // After the card grid in document order, so it reads under the cards.
    const grid = container.querySelector('.grid')!
    const note = screen.getByText(HEADLINE)
    expect(grid.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('TestCostTable', () => {
  it('points at the drill-down and no longer repeats how costs are worked out', async () => {
    withQueries(<TestCostTable filter={{}} />)
    expect(
      await screen.findByText("A run's drill-down shows, per agent, which figures the supplier reported."),
    ).toBeInTheDocument()
    expect(screen.queryByText(/published rates/)).not.toBeInTheDocument()
  })
})
