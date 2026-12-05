/**
 * useOrgEntitlements — results always belong to the org asked about.
 *
 * The hook resets its results inside an effect, so on the first render
 * after the org changes they still describe the previous org. A caller
 * that acts on `loading === false` (the org settings redirect) would then
 * act on the wrong org's features. These pin that the hook reports
 * loading, with no features, until the current org's answer arrives.
 */
import { renderHook, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const getByOrgId = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return { ...actual, orgEntitlementsAPI: { ...actual.orgEntitlementsAPI, getByOrgId } }
})

const { useOrgEntitlements, invalidateOrgEntitlements } = await import('../useOrgEntitlements')

/** Answers for each org: org-a has no Run budgets, org-b has it. The
 * second org's answer is held back so the switch can be watched. */
let releaseB: () => void = () => {}
beforeEach(() => {
  invalidateOrgEntitlements('org-a')
  invalidateOrgEntitlements('org-b')
  getByOrgId.mockReset()
  getByOrgId.mockImplementation((orgId: string) =>
    orgId === 'org-a'
      ? Promise.resolve({ features: [] })
      : new Promise((resolve) => { releaseB = () => resolve({ features: ['runBudgets.configure'] }) }),
  )
})

describe('useOrgEntitlements', () => {
  it('reads as loading on first load, then gives the org\'s features', async () => {
    const { result } = renderHook(() => useOrgEntitlements('org-a'))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.hasFeature('runBudgets.configure')).toBe(false)
  })

  it('reads as loading with no features from the first render after the org changes', async () => {
    // Every render is recorded, because the test runner flushes the hook's
    // effect before control returns here. The render that matters is the
    // one before that effect runs.
    const renders: Array<{ orgId: string; loading: boolean; entitlements: unknown }> = []
    const { result, rerender } = renderHook(({ orgId }) => {
      const r = useOrgEntitlements(orgId)
      renders.push({ orgId, loading: r.loading, entitlements: r.entitlements })
      return r
    }, { initialProps: { orgId: 'org-a' } })
    await waitFor(() => expect(result.current.loading).toBe(false))

    rerender({ orgId: 'org-b' })
    const beforeAnswer = renders.filter(r => r.orgId === 'org-b')
    expect(beforeAnswer.length).toBeGreaterThan(0)
    // Not one render for org-b reported org-a's results as loaded.
    expect(beforeAnswer.every(r => r.loading && r.entitlements === null)).toBe(true)

    releaseB()
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.hasFeature('runBudgets.configure')).toBe(true)
  })

  it('reports no org\x27s results, and is not loading, once there is no org', async () => {
    getByOrgId.mockImplementation(async () => ({ features: ['runBudgets.configure'] }))
    const renders: Array<{ orgId?: string; loading: boolean; has: boolean }> = []
    const { result, rerender } = renderHook(({ orgId }: { orgId?: string }) => {
      const r = useOrgEntitlements(orgId)
      renders.push({ orgId, loading: r.loading, has: r.hasFeature('runBudgets.configure') })
      return r
    }, { initialProps: { orgId: 'org-a' as string | undefined } })
    await waitFor(() => expect(result.current.hasFeature('runBudgets.configure')).toBe(true))

    rerender({ orgId: undefined })
    const afterNoOrg = renders.filter(r => r.orgId === undefined)
    expect(afterNoOrg.length).toBeGreaterThan(0)
    expect(afterNoOrg.every(r => !r.has && !r.loading)).toBe(true)
    expect(result.current.entitlements).toBeNull()
  })
})
