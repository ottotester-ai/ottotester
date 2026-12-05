/**
 * useSuperadminMode — React subscriber for the sessionStorage-backed
 * toggle. Pins that the hook re-renders when `setSuperadminMode` is
 * called from outside React (which is how `Header.handleSignOut`
 * clears it, via `clearSuperadminMode()`).
 *
 * Uses the real `superadminMode` module — testing the subscription
 * wiring end-to-end is the point. Storage reset between cases keeps
 * each test independent.
 */
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  clearSuperadminMode,
  setSuperadminMode,
} from '@/auth/superadminMode'
import { useSuperadminMode } from '../useSuperadminMode'

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  sessionStorage.clear()
})

describe('useSuperadminMode', () => {
  it('returns false on first render with empty storage', () => {
    const { result } = renderHook(() => useSuperadminMode())
    expect(result.current).toBe(false)
  })

  it('re-renders to true after setSuperadminMode(true)', () => {
    const { result } = renderHook(() => useSuperadminMode())
    expect(result.current).toBe(false)
    act(() => {
      setSuperadminMode(true)
    })
    expect(result.current).toBe(true)
  })

  it('re-renders to false after clearSuperadminMode()', () => {
    setSuperadminMode(true)
    const { result } = renderHook(() => useSuperadminMode())
    expect(result.current).toBe(true)
    act(() => {
      clearSuperadminMode()
    })
    expect(result.current).toBe(false)
  })

  it('multiple subscribers all see the same flip', () => {
    const a = renderHook(() => useSuperadminMode())
    const b = renderHook(() => useSuperadminMode())
    act(() => {
      setSuperadminMode(true)
    })
    expect(a.result.current).toBe(true)
    expect(b.result.current).toBe(true)
  })
})
