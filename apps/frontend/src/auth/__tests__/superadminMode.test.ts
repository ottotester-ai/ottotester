/**
 * superadminMode module — sessionStorage-backed toggle owned by
 * `auth/superadminMode.ts`. Pins the per-session escalation contract:
 * default OFF, persists across reads within a session,
 * notifies subscribers on change, and survives a sessionStorage
 * exception by returning OFF rather than crashing.
 *
 * Resets storage + listeners between cases — the module's listener
 * set is module-private and otherwise leaks between cases in the
 * same file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearSuperadminMode,
  getSuperadminMode,
  setSuperadminMode,
  subscribeSuperadminMode,
  SUPERADMIN_HEADER,
  SUPERADMIN_HEADER_ON,
} from '../superadminMode'

beforeEach(() => {
  sessionStorage.clear()
})

afterEach(() => {
  sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('superadminMode — read + write', () => {
  it('defaults OFF when sessionStorage is empty', () => {
    expect(getSuperadminMode()).toBe(false)
  })

  it('round-trips ON via setSuperadminMode(true)', () => {
    setSuperadminMode(true)
    expect(getSuperadminMode()).toBe(true)
    // Wire-format value matches the header the backend accepts.
    expect(sessionStorage.getItem('ottotester.superadminMode')).toBe('on')
  })

  it('round-trips OFF via setSuperadminMode(false)', () => {
    setSuperadminMode(true)
    setSuperadminMode(false)
    expect(getSuperadminMode()).toBe(false)
    // Removed from storage (not just blanked) — cleaner state.
    expect(sessionStorage.getItem('ottotester.superadminMode')).toBeNull()
  })

  it('clearSuperadminMode is equivalent to setSuperadminMode(false)', () => {
    setSuperadminMode(true)
    clearSuperadminMode()
    expect(getSuperadminMode()).toBe(false)
  })
})

describe('superadminMode — subscribers', () => {
  it('notifies subscribers on every setSuperadminMode call', () => {
    const listener = vi.fn()
    subscribeSuperadminMode(listener)
    setSuperadminMode(true)
    setSuperadminMode(false)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('does not notify after unsubscribe', () => {
    const listener = vi.fn()
    const unsub = subscribeSuperadminMode(listener)
    unsub()
    setSuperadminMode(true)
    expect(listener).not.toHaveBeenCalled()
  })

  it('clearSuperadminMode fires the listener too (parity with set)', () => {
    setSuperadminMode(true)
    const listener = vi.fn()
    subscribeSuperadminMode(listener)
    clearSuperadminMode()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('superadminMode — storage exceptions', () => {
  it('returns OFF rather than throwing when sessionStorage.getItem throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('quota exceeded / disabled')
    })
    expect(getSuperadminMode()).toBe(false)
  })

  it('does not throw when sessionStorage.setItem throws — degrades silently', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    expect(() => setSuperadminMode(true)).not.toThrow()
  })
})

describe('superadminMode — wire-format constants', () => {
  it('exports header name + value the backend matches against', () => {
    // These must stay aligned with isSuperadminEscalation() in
    // apps/server/src/infrastructure/auth/middleware.ts. A rename on
    // one side without the other silently breaks escalation.
    expect(SUPERADMIN_HEADER).toBe('x-superadmin-mode')
    expect(SUPERADMIN_HEADER_ON).toBe('on')
  })
})
