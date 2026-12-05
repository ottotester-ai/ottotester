/**
 * useCanAccessAdmin — gates the admin sidebar entry, the
 * superadmin-mode toggle visibility, and the admin route entry point
 * on the persisted `isSuperadmin` flag.
 *
 * Critical to pin because the *only* runtime defense between a
 * non-superadmin and the admin UI is this hook + the route-level
 * `requireSuperadmin` middleware. A bug returning `true` for normal
 * users would expose the admin sidebar entry to everyone.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'

const mockUseIdentity = vi.fn()

vi.mock('../useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { useCanAccessAdmin } = await import('../useCanAccessAdmin')

beforeEach(() => {
  mockUseIdentity.mockReset()
})

describe('useCanAccessAdmin', () => {
  it('returns true when identity is ready AND isSuperadmin === true', () => {
    mockUseIdentity.mockReturnValue({
      state: {
        status: 'ready',
        identity: {
          user: { id: 'u-1', email: 'sa@x.io', isSuperadmin: true },
          orgs: [],
          needsOnboarding: false,
        },
      },
    })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(true)
  })

  it('returns false when isSuperadmin is absent (legacy users before Wave 1 flag)', () => {
    mockUseIdentity.mockReturnValue({
      state: {
        status: 'ready',
        identity: {
          user: { id: 'u-2', email: 'normal@x.io' },
          orgs: [],
          needsOnboarding: false,
        },
      },
    })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })

  it('returns false when isSuperadmin === false (explicit)', () => {
    mockUseIdentity.mockReturnValue({
      state: {
        status: 'ready',
        identity: {
          user: { id: 'u-3', email: 'normal@x.io', isSuperadmin: false },
          orgs: [],
          needsOnboarding: false,
        },
      },
    })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })

  it('returns false while identity is loading (fail-closed during boot)', () => {
    mockUseIdentity.mockReturnValue({ state: { status: 'loading' } })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })

  it('returns false when identity load errored (fail-closed)', () => {
    mockUseIdentity.mockReturnValue({
      state: { status: 'error', message: 'network down' },
    })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })

  it('returns false when unauthenticated', () => {
    mockUseIdentity.mockReturnValue({ state: { status: 'unauthenticated' } })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })

  it('strict-equals true — only the boolean literal counts (truthy values do NOT)', () => {
    // Guards against a future refactor that accidentally stores
    // `'true'` (string) or `1` (number). Both should NOT grant admin
    // access — only the boolean true does.
    mockUseIdentity.mockReturnValue({
      state: {
        status: 'ready',
        identity: {
          user: { id: 'u-4', email: 'x@x.io', isSuperadmin: 'true' as unknown as boolean },
          orgs: [],
          needsOnboarding: false,
        },
      },
    })
    const { result } = renderHook(() => useCanAccessAdmin())
    expect(result.current).toBe(false)
  })
})
