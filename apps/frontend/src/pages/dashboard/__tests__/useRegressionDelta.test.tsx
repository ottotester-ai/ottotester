/**
 * useRegressionDelta — verifies the 400 (discovery run) response
 * surfaces as a typed `{ notApplicable: true }` value
 * instead of throwing. This is the load-bearing behavior that
 * lets RunDetail render a graceful panel for discovery runs.
 */
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  RegressionDeltaResponse,
  RegressionDeltaNotApplicable,
} from '@/types'

const getRegressionDeltaMock = vi.fn()

vi.mock('@/lib/api', () => ({
  reportingAPI: {
    getRegressionDelta: (...args: unknown[]) => getRegressionDeltaMock(...args),
  },
}))

const { useRegressionDelta, isRegressionDeltaNotApplicable } = await import(
  '../hooks/useRegressionDelta.js'
)

function Harness({ runId }: { runId: string }) {
  const { data, isLoading, error } = useRegressionDelta(runId)
  if (isLoading) return <div data-testid="status">loading</div>
  if (error) return <div data-testid="status">error: {String(error)}</div>
  if (!data) return <div data-testid="status">no-data</div>
  if (isRegressionDeltaNotApplicable(data)) {
    return (
      <div data-testid="status">not-applicable: {data.runType}</div>
    )
  }
  return <div data-testid="status">ok: {data.newlyFailing.length}</div>
}

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  getRegressionDeltaMock.mockReset()
})

describe('useRegressionDelta', () => {
  it('surfaces the notApplicable response for discovery runs', async () => {
    const notApplicable: RegressionDeltaNotApplicable = {
      notApplicable: true,
      runType: 'discovery',
    }
    getRegressionDeltaMock.mockResolvedValue(notApplicable)
    render(wrap(<Harness runId="r-discovery" />))
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toContain('not-applicable')
    })
    expect(screen.getByTestId('status').textContent).toBe('not-applicable: discovery')
  })

  it('returns a normal payload for replay runs', async () => {
    const ok: RegressionDeltaResponse = {
      runId: 'r-replay',
      runType: 'replay',
      priorRunId: 'r-prev',
      newlyFailing: [
        { testName: 'a', currentStatus: 'failed', priorStatus: 'passed' },
        { testName: 'b', currentStatus: 'failed', priorStatus: 'passed' },
      ],
      newlyPassing: [],
      persistentlyFailing: [],
      flipped: [],
    }
    getRegressionDeltaMock.mockResolvedValue(ok)
    render(wrap(<Harness runId="r-replay" />))
    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ok: 2')
    })
  })
})
