/**
 * Custom chart tooltips show stored values as text, never as markup.
 *
 * ECharts renders a tooltip formatter's string return as HTML. The cost by
 * agent chart puts an agent name and a run's time into its tooltip, and the
 * pass rate vs cost scatter puts a run id into its tooltip. Each test here
 * feeds a value with markup in it, renders the formatter's output the way
 * a browser would, and checks that no element was created and the
 * characters still show.
 *
 * The chart library is stubbed to capture the option each chart builds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import type { CostByAgentPayload, EfficiencyChartsPayload } from '@/lib/api'

const costByAgentMock = vi.fn()
const efficiencyMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    costByAgent: (...args: unknown[]) => costByAgentMock(...args),
    efficiency: (...args: unknown[]) => efficiencyMock(...args),
  },
}))

vi.mock('../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

/** Every option a chart was rendered with, newest last. */
const options: Record<string, unknown>[] = []
vi.mock('echarts-for-react', () => ({
  default: (props: { option: Record<string, unknown> }) => {
    options.push(props.option)
    return null
  },
}))

const { CostByAgentChart } = await import('../CostByAgentChart.js')
const { EfficiencySection } = await import('../EfficiencySection.js')

const HOSTILE = '<img src=x onerror="alert(1)">'

function renderWithClient(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

/** Parse tooltip output the way the browser will, so the check is on what
 * gets built, not on how the string looks. */
function asDom(html: string): HTMLDivElement {
  const box = document.createElement('div')
  box.innerHTML = html
  return box
}

type Formatter = (params: unknown) => string
const tooltipFormatter = (o: Record<string, unknown>): Formatter =>
  (o.tooltip as { formatter: Formatter }).formatter

describe('cost by agent tooltip', () => {
  beforeEach(() => {
    options.length = 0
    costByAgentMock.mockReset()
  })

  it('shows an agent name and a run time with markup in them as text', async () => {
    // The date helpers hand back a time they can't read unchanged, so a
    // stored time with markup in it reaches the tooltip as written.
    const hostileTime = '<b onmouseover="alert(2)">noon</b>'
    const payload: CostByAgentPayload = {
      runs: [{ runId: 'run-1', completedAt: hostileTime, byAgent: { [HOSTILE]: 125 } }],
    }
    costByAgentMock.mockResolvedValue(payload)
    renderWithClient(<CostByAgentChart filter={{}} />)
    await waitFor(() => expect(options.length).toBeGreaterThan(0))

    const html = tooltipFormatter(options[options.length - 1])([
      { name: 'Nov 18', dataIndex: 0, seriesName: HOSTILE, value: 1.25 },
    ])
    const box = asDom(html)

    expect(box.querySelector('img')).toBeNull()
    expect(box.querySelector('b')).toBeNull()
    expect(box.textContent).toContain(HOSTILE)
    expect(box.textContent).toContain(hostileTime)
    // The chart's own number is not escaped or changed.
    expect(box.textContent).toContain('$1.25')
  })
})

describe('pass rate vs cost tooltip', () => {
  beforeEach(() => {
    options.length = 0
    efficiencyMock.mockReset()
  })

  it('shows a run id with markup in it as text', async () => {
    const payload: EfficiencyChartsPayload = {
      cacheHitRatio: [],
      wallClock: [],
      passRateVsCost: [{ runId: HOSTILE, passRate: 0.5, costCents: 250, testCount: 4 }],
    }
    efficiencyMock.mockResolvedValue(payload)
    renderWithClient(<EfficiencySection filter={{}} />)
    await waitFor(() => expect(options.length).toBeGreaterThan(0))

    // The scatter is the only chart with data, so it is the one rendered.
    const scatter = options[options.length - 1]
    const series = scatter.series as { data: unknown[] }[]
    const html = tooltipFormatter(scatter)({ data: series[0].data[0] })
    const box = asDom(html)

    expect(box.querySelector('img')).toBeNull()
    expect(box.textContent).toContain(`Run: ${HOSTILE}`)
    expect(box.textContent).toContain('Pass rate: 50%')
    expect(box.textContent).toContain('Cost: $2.50')
    expect(box.textContent).toContain('Tests: 4')
  })
})
