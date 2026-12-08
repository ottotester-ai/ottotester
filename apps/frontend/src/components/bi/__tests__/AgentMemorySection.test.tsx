/**
 * The dead-hints panel's empty message on the Agent Memory analytics tab.
 *
 * An empty dead-hints list has three causes, and only one of them means
 * "every hint surfaced at least twice": no hint-shown rows in the window,
 * rows that found no notes, or notes that were all shown twice or more.
 * The chart library is stubbed; the test is about which message shows.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AgentMemoryChartsPayload, AgentMemoryHintRow } from '@/lib/api'

const agentMemoryMock = vi.fn()

vi.mock('@/lib/api', () => ({
  biAPI: {
    agentMemory: (...args: unknown[]) => agentMemoryMock(...args),
  },
}))

vi.mock('../scope', () => ({
  useAnalyticsScopeKey: () => 'test-scope',
}))

vi.mock('echarts-for-react', () => ({ default: () => null }))

const { AgentMemorySection } = await import('../AgentMemorySection.js')

function hint(over: Partial<AgentMemoryHintRow> = {}): AgentMemoryHintRow {
  return {
    hintId: 'hint-1',
    summary: '[locator] Search box: use the role, not the placeholder',
    category: 'locator',
    shownCount: 4,
    shownRunCount: 2,
    meanTqiWhenShown: null,
    meanTqiBaseline: null,
    passRateWhenShown: null,
    passRateBaseline: null,
    ...over,
  }
}

function payload(over: Partial<AgentMemoryChartsPayload> = {}): AgentMemoryChartsPayload {
  return { retrievalCount: 0, retrievalRunCount: 0, hints: [], baselineKind: 'none', ...over }
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <AgentMemorySection filter={{}} />
    </QueryClientProvider>,
  )
}

const ALL_SHOWN_TWICE = 'No dead hints — every hint surfaced at least twice.'

describe('AgentMemorySection dead-hints empty message', () => {
  beforeEach(() => agentMemoryMock.mockReset())

  it('says there is no data when the window has no hint-shown rows', async () => {
    agentMemoryMock.mockResolvedValue(payload())
    renderSection()

    // All three panels say it: the frequency chart, the dead-hints list and
    // the effectiveness table.
    expect(await screen.findAllByText('No hint retrievals in this window.')).toHaveLength(3)
    expect(screen.queryByText(ALL_SHOWN_TWICE)).toBeNull()
  })

  it('says no notes were found when rows exist but none held a note', async () => {
    agentMemoryMock.mockResolvedValue(payload({ retrievalCount: 3, retrievalRunCount: 1 }))
    renderSection()

    expect(
      await screen.findByText('Agents looked for hints in this window but none were found.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(ALL_SHOWN_TWICE)).toBeNull()
  })

  it('keeps the all-shown-twice message when every note was shown twice or more', async () => {
    agentMemoryMock.mockResolvedValue(payload({
      retrievalCount: 4,
      retrievalRunCount: 2,
      hints: [hint(), hint({ hintId: 'hint-2', shownCount: 2 })],
      baselineKind: 'heuristic',
    }))
    renderSection()

    expect(await screen.findByText(ALL_SHOWN_TWICE)).toBeInTheDocument()
  })
})

describe('AgentMemorySection effectiveness table sort', () => {
  beforeEach(() => agentMemoryMock.mockReset())

  it('sorts from the keyboard: Enter on a column head reorders the rows and sets aria-sort', async () => {
    agentMemoryMock.mockResolvedValue(payload({
      retrievalCount: 4,
      retrievalRunCount: 2,
      hints: [
        hint({ hintId: 'a', summary: 'alpha', shownCount: 9, meanTqiWhenShown: 10 }),
        hint({ hintId: 'b', summary: 'bravo', shownCount: 5, meanTqiWhenShown: 90 }),
        hint({ hintId: 'c', summary: 'charlie', shownCount: 7, meanTqiWhenShown: 50 }),
      ],
      baselineKind: 'heuristic',
    }))
    const user = userEvent.setup()
    renderSection()

    const table = await screen.findByRole('grid', { name: 'Per-hint effectiveness' })
    const order = () =>
      within(table).getAllByRole('row').slice(1).map(r => r.querySelector('td')?.textContent)
    // Shown, most first, to begin with.
    expect(order()).toEqual(['alpha', 'charlie', 'bravo'])

    const head = within(table).getByRole('columnheader', { name: /^Mean TQI shown/ })
    expect(head).toHaveAttribute('aria-sort', 'none')
    act(() => head.focus())
    await user.keyboard('{Enter}')

    await waitFor(() => expect(order()).toEqual(['bravo', 'charlie', 'alpha']))
    expect(within(table).getByRole('columnheader', { name: /^Mean TQI shown/ })).toHaveAttribute('aria-sort', 'descending')
    expect(within(table).getByRole('columnheader', { name: 'Mean TQI shown ▼' })).toBeInTheDocument()
    expect(within(table).getByRole('columnheader', { name: /^Shown/ })).toHaveAttribute('aria-sort', 'none')
  })
})
