/**
 * The Tests page's read of OttoTester's reviews (`useTestsData`): a slower,
 * earlier read never overwrites the badges of the tests now shown.
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ badges: vi.fn() }))
vi.mock('@/hooks/useAppContext', () => ({ useAppContext: () => ({ selectedAppId: 'app-1', selectedVariantId: 'var-1' }) }))
vi.mock('@/lib/api', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@/lib/api')),
  testPlansAPI: { getTestCases: async () => [] },
  testScriptsAPI: { list: async () => [] },
  testSuitesAPI: { getByAppAndVariant: async () => [] },
  testReviewsAPI: { badges: api.badges },
}))
const { useTestsData } = await import('../useTestsData')

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe("the Tests page's read of the reviews", () => {
  it('drops an earlier read that answers after a later one', async () => {
    const first = deferred<Record<string, unknown>>()
    const second = deferred<Record<string, unknown>>()
    api.badges.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { result } = renderHook(() => useTestsData())
    await waitFor(() => expect(api.badges).toHaveBeenCalledTimes(1))
    await act(async () => { await result.current.reload() })
    expect(api.badges).toHaveBeenCalledTimes(2)
    await act(async () => { second.resolve({ newer: {} }) })
    await act(async () => { first.resolve({ older: {} }) })
    expect(result.current.reviewsByCaseId).toEqual({ newer: {} })
  })
})
