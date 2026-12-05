/**
 * Tests for the reuse-safe TOTP window store. One-time codes are
 * deterministic per 30s window and the IdP rejects a reused one, so two
 * sign-ins close in time must not mint the same code. `chooseFreshTotpWindow`
 * is the pure selection rule (also inlined in the emitted totp.ts helper);
 * the allocator, in the server's memory, gives each open window to one
 * sign-in only, and the sign-in references say which run may ask for which
 * account.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { TOTP } from 'otpauth'
import {
  applySignInRefs,
  chooseFreshTotpWindow,
  claimTotpCode,
  findSignInRef,
  InvalidTotpSecretError,
  releaseSignInRefs,
  signInRefFor,
  SIGN_IN_REFS_ENV,
  TOTP_STARTUP_WAIT_MS,
  TOTP_WINDOW_SECONDS,
  __resetTotpAllocator,
} from '@server/application/fixtures/runtime.js'

const W = TOTP_WINDOW_SECONDS

describe('chooseFreshTotpWindow', () => {
  it('uses the current window mid-window when nothing is spent', () => {
    // 10s into a window → 20s remaining (> dying tail), no prior spend.
    const nowSec = 100 * W + 10
    expect(chooseFreshTotpWindow(nowSec, -1)).toBe(100)
  })

  it('skips to the next window in the dying tail (avoids in-flight expiry)', () => {
    // 28s into a window → 2s remaining (<= 5s tail).
    const nowSec = 100 * W + 28
    expect(chooseFreshTotpWindow(nowSec, -1)).toBe(101)
  })

  it('skips a window already spent for this secret', () => {
    const nowSec = 100 * W + 10 // current window 100, healthy remaining
    expect(chooseFreshTotpWindow(nowSec, 100)).toBe(101)
  })

  it('skips PAST a record that ran several windows ahead', () => {
    const nowSec = 100 * W + 10
    expect(chooseFreshTotpWindow(nowSec, 103)).toBe(104)
  })

  it('takes the later of the dying-tail bump and the spent-window bump', () => {
    // dying tail would give 101, but the record is already at 105.
    const nowSec = 100 * W + 28
    expect(chooseFreshTotpWindow(nowSec, 105)).toBe(106)
  })
})

const SECRET = 'JBSWY3DPEHPK3PXP'
const at = (window: number, second: number) => (window * W + second) * 1000
const codeAt = (ms: number) => new TOTP({ secret: SECRET }).generate({ timestamp: ms })

describe('claimTotpCode', () => {
  beforeEach(() => {
    __resetTotpAllocator(0)
  })

  it('gives the current window to the first claim, and a usable code for it', () => {
    expect(claimTotpCode('ws-1', SECRET, at(100, 10))).toEqual({ code: codeAt(at(100, 10)) })
  })

  it('tells a second claim in the same window to wait for the next, and records nothing for it', () => {
    claimTotpCode('ws-1', SECRET, at(100, 10))
    expect(claimTotpCode('ws-1', SECRET, at(100, 12))).toEqual({ retryAfterMs: at(101, 0) - at(100, 12) })
    expect(claimTotpCode('ws-1', SECRET, at(100, 20))).toEqual({ retryAfterMs: at(101, 0) - at(100, 20) })
    // The busy answers took nothing: the next window is still free.
    expect(claimTotpCode('ws-1', SECRET, at(101, 1))).toEqual({ code: codeAt(at(101, 1)) })
  })

  it('never gives out a window about to end', () => {
    expect(claimTotpCode('ws-1', SECRET, at(100, 27))).toEqual({ retryAfterMs: at(101, 0) - at(100, 27) })
    expect('code' in claimTotpCode('ws-1', SECRET, at(101, 0))).toBe(true)
  })

  it('treats the same secret written differently as one account', () => {
    claimTotpCode('ws-1', SECRET, at(100, 10))
    expect('retryAfterMs' in claimTotpCode('ws-1', 'jbsw y3dp ehpk 3pxp', at(100, 11))).toBe(true)
  })

  it('keeps workspaces and accounts apart', () => {
    claimTotpCode('ws-1', SECRET, at(100, 10))
    expect('code' in claimTotpCode('ws-2', SECRET, at(100, 11))).toBe(true)
    expect('code' in claimTotpCode('ws-1', 'KRUGS4ZANFZSAYJA', at(100, 11))).toBe(true)
  })

  it('gives out no code for one window after a start, then works', () => {
    __resetTotpAllocator(at(100, 10) + TOTP_STARTUP_WAIT_MS)
    expect(claimTotpCode('ws-1', SECRET, at(100, 10))).toEqual({ retryAfterMs: TOTP_STARTUP_WAIT_MS })
    expect(claimTotpCode('ws-1', SECRET, at(101, 9))).toEqual({ retryAfterMs: 1000 })
    expect('code' in claimTotpCode('ws-1', SECRET, at(101, 10))).toBe(true)
  })

  it('refuses a secret that is not base32', () => {
    expect(() => claimTotpCode('ws-1', 'not a secret!', at(100, 10))).toThrow(InvalidTotpSecretError)
  })
})

describe('sign-in references', () => {
  beforeEach(() => {
    __resetTotpAllocator(0)
  })

  it('gives a run one opaque reference per account, which only that run can use', () => {
    const ref = signInRefFor('run-1', 'ws-1', SECRET)
    expect(ref).toMatch(/^[0-9a-f]{48}$/)
    expect(signInRefFor('run-1', 'ws-1', 'jbsw y3dp ehpk 3pxp')).toBe(ref)
    expect(signInRefFor('run-2', 'ws-1', SECRET)).not.toBe(ref)
    expect(findSignInRef('run-1', ref)).toEqual({ workspaceId: 'ws-1', secret: SECRET })
    expect(findSignInRef('run-2', ref)).toBeNull()
  })

  it('forgets a run\'s references once it is released', () => {
    const ref = signInRefFor('run-1', 'ws-1', SECRET)
    releaseSignInRefs('run-1')
    expect(findSignInRef('run-1', ref)).toBeNull()
  })

  it('maps each one-time-code secret setting to its reference, and holds no secret', () => {
    const env: Record<string, string> = {
      AUTH_ADMIN_USERNAME: 'casey',
      AUTH_ADMIN_TOTP_SECRET: SECRET,
      AUTH_VIEWER_TOTP_SECRET: 'not a secret!',
    }
    applySignInRefs(env, 'run-1', 'ws-1')
    const refs = JSON.parse(env[SIGN_IN_REFS_ENV]!)
    expect(Object.keys(refs)).toEqual(['AUTH_ADMIN_TOTP_SECRET'])
    expect(findSignInRef('run-1', refs.AUTH_ADMIN_TOTP_SECRET)).toEqual({ workspaceId: 'ws-1', secret: SECRET })
    expect(env[SIGN_IN_REFS_ENV]).not.toContain(SECRET)
  })
})
