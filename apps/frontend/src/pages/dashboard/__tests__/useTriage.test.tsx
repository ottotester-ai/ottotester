/**
 * useTriageBucket pagination test — verifies the cursor round-trip:
 * initial entries seed from the overview, "load more" calls
 * reportingAPI.getTriage with the cursor, response is appended,
 * meta updates.
 *
 * Why mock at `@/lib/api` rather than at `globalThis.fetch`: the
 * project's other frontend tests mock the API surface this way
 * (see pages/__tests__/Templates.test.tsx). Keeps the test focused
 * on the hook contract, not on URL parsing.
 */
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { TriageEntry, TriageBucketMeta, TriageResponse } from '@/types'

const getTriageMock = vi.fn()

vi.mock('@/lib/api', () => ({
  reportingAPI: {
    getTriage: (...args: unknown[]) => getTriageMock(...args),
  },
}))

const { useTriageBucket } = await import('../hooks/useTriage.js')

function mkEntry(name: string): TriageEntry {
  return {
    testCaseId: name,
    testName: name,
    status: 'failed',
    streakLength: 1,
    last12Outcomes: ['fail'],
    last12RunIds: [`${name}-run-1`],
  }
}

function mkMeta(total: number, returned: number, nextCursor?: string): TriageBucketMeta {
  return { total, returned, ...(nextCursor ? { nextCursor } : {}) }
}

// Captured via a ref-shaped object so the test can call loadMore()
// outside the render lifecycle. Storing during render is intentional
// — we want the latest result on every commit, including the
// re-render after the cursor exhausts.
const captured: { current: ReturnType<typeof useTriageBucket> | null } = { current: null }

function Harness({
  variantId,
  initial,
}: {
  variantId: string
  initial: { entries: TriageEntry[]; meta: TriageBucketMeta } | null
}) {
  const result = useTriageBucket(variantId, 'newFailures', initial)
  captured.current = result
  return (
    <div>
      <div data-testid="count">{result.entries.length}</div>
      <div data-testid="loading">{String(result.isLoading)}</div>
      <div data-testid="has-cursor">{String(!!result.meta.nextCursor)}</div>
    </div>
  )
}

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  getTriageMock.mockReset()
  captured.current = null
})

describe('useTriageBucket', () => {
  it('seeds entries from the initial overview snapshot', () => {
    const initial = {
      entries: [mkEntry('a'), mkEntry('b')],
      meta: mkMeta(5, 2, 'cursor-1'),
    }
    render(wrap(<Harness variantId="v-1" initial={initial} />))
    expect(screen.getByTestId('count').textContent).toBe('2')
    expect(screen.getByTestId('has-cursor').textContent).toBe('true')
  })

  it('loadMore() round-trips the cursor and appends the next page', async () => {
    const initial = {
      entries: [mkEntry('a'), mkEntry('b')],
      meta: mkMeta(5, 2, 'cursor-1'),
    }
    const nextResponse: TriageResponse = {
      variantId: 'v-1',
      windowMs: 86400000 * 30,
      runType: 'replay',
      runsConsidered: 50,
      latestRunId: 'r-latest',
      buckets: {
        newFailures: [mkEntry('c'), mkEntry('d'), mkEntry('e')],
        persistentFailures: [],
        flaky: [],
        skipped: [],
        resolved: [],
        all: [],
      },
      bucketMeta: {
        newFailures: mkMeta(5, 3),
        persistentFailures: mkMeta(0, 0),
        flaky: mkMeta(0, 0),
        skipped: mkMeta(0, 0),
        resolved: mkMeta(0, 0),
        all: mkMeta(0, 0),
      },
    }
    getTriageMock.mockResolvedValue(nextResponse)

    render(wrap(<Harness variantId="v-1" initial={initial} />))
    expect(screen.getByTestId('count').textContent).toBe('2')

    await act(async () => {
      await captured.current!.loadMore()
    })

    // Verify the cursor was passed through to the API call.
    expect(getTriageMock).toHaveBeenCalledTimes(1)
    const callArgs = getTriageMock.mock.calls[0]
    expect(callArgs?.[0]).toBe('v-1')
    expect(callArgs?.[1]).toMatchObject({
      bucket: 'newFailures',
      cursor: 'cursor-1',
    })

    // Entries appended, meta updated, cursor exhausted.
    expect(screen.getByTestId('count').textContent).toBe('5')
    expect(screen.getByTestId('has-cursor').textContent).toBe('false')
  })

  it('loadMore() is a no-op when there is no nextCursor', async () => {
    const initial = {
      entries: [mkEntry('a')],
      meta: mkMeta(1, 1),
    }
    render(wrap(<Harness variantId="v-1" initial={initial} />))
    await act(async () => {
      await captured.current!.loadMore()
    })
    expect(getTriageMock).not.toHaveBeenCalled()
  })
})
