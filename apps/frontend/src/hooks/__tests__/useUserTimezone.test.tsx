/**
 * useUserTimezone — resolution-order tests.
 *
 * Pins the four-way behavior:
 *   1. user.timezone set + valid → use it
 *   2. user.timezone unset → fall back to browser
 *   3. user.timezone invalid (typo, deprecated zone) → fall back to browser
 *   4. identity not ready (loading / unauthenticated) → fall back to browser
 */
import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUseIdentity = vi.fn()
vi.mock('@/hooks/useIdentity', () => ({
  useIdentity: () => mockUseIdentity(),
}))

const { useUserTimezone } = await import('../useUserTimezone')

const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone

beforeEach(() => {
  mockUseIdentity.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

function readyIdentity(timezone: string | undefined) {
  return {
    state: {
      status: 'ready' as const,
      identity: {
        user: { id: 'u1', email: 'u@x', name: 'U', timezone },
        orgs: [],
        needsOnboarding: false,
      },
    },
    refreshIdentity: vi.fn(),
  }
}

describe('useUserTimezone', () => {
  it('returns the user-preference timezone when set and valid', () => {
    mockUseIdentity.mockReturnValue(readyIdentity('Asia/Tokyo'))
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe('Asia/Tokyo')
  })

  it('falls back to the browser tz when user.timezone is undefined', () => {
    mockUseIdentity.mockReturnValue(readyIdentity(undefined))
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })

  it('falls back to the browser tz when user.timezone is empty/whitespace', () => {
    mockUseIdentity.mockReturnValue(readyIdentity('   '))
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })

  it('falls back to the browser tz when user.timezone is not a valid IANA string', () => {
    // 'UTC+5' is a common typo for legacy data — looks plausible
    // but the Intl constructor rejects it. Without the validity
    // guard, every consuming toLocale*String would throw RangeError.
    mockUseIdentity.mockReturnValue(readyIdentity('UTC+5'))
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })

  it('falls back to the browser tz when identity is in `loading` state', () => {
    mockUseIdentity.mockReturnValue({
      state: { status: 'loading' as const },
      refreshIdentity: vi.fn(),
    })
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })

  it('falls back to the browser tz when identity is `unauthenticated`', () => {
    mockUseIdentity.mockReturnValue({
      state: { status: 'unauthenticated' as const },
      refreshIdentity: vi.fn(),
    })
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })

  it('falls back to the browser tz when IdentityProvider is not mounted (useIdentity throws)', () => {
    // Mirror the production throw from `useIdentity()` when called
    // outside the provider — exercised by tests that mount components
    // directly, /auth/login screens, and error boundaries that catch
    // a higher-level crash. The hook must not propagate this.
    mockUseIdentity.mockImplementation(() => {
      throw new Error('useIdentity called outside IdentityProvider')
    })
    const { result } = renderHook(() => useUserTimezone())
    expect(result.current).toBe(browserTz)
  })
})
