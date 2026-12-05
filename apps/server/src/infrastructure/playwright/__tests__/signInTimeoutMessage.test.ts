/**
 * The sign-in-helper timeout message + the enrichment decision.
 *
 * Pure functions, so these cover the behavior directly: a helper timeout is
 * named, the line carries no secret, and an ordinary timeout is left alone.
 * The failure classification needs no test here — this path never touches
 * the failure categorizer.
 */
import { describe, it, expect } from 'vitest'
import {
  signInTimeoutMessage,
  enrichSignInTimeout,
  type SignInHelperRef,
} from '@server/infrastructure/playwright/signInTimeoutMessage.js'

const HELPERS: SignInHelperRef[] = [
  { file: 'tests/_fixtures/login-as-applicant.spec.ts', role: 'Applicant', name: 'Login.gov' },
  { file: 'tests/_fixtures/login-as-admin.spec.ts', role: 'Admin', name: 'Okta' },
]

describe('signInTimeoutMessage', () => {
  it('names the helper, the role, and the limit in seconds', () => {
    const msg = signInTimeoutMessage({ helper: 'Login.gov', role: 'Applicant', timeoutMs: 90_000 })
    expect(msg).toContain('Login.gov')
    expect(msg).toContain('Applicant login')
    expect(msg).toContain('90s')
    expect(msg).toMatch(/time limit/i)
  })

  it('omits the role clause when the role is unknown', () => {
    const msg = signInTimeoutMessage({ helper: 'A sign-in helper', timeoutMs: 90_000 })
    expect(msg).toContain('A sign-in helper')
    expect(msg).not.toContain('(') // no "(… login)" clause
  })

  it('strips a web address or callback parameter that rode in on the name or role', () => {
    const msg = signInTimeoutMessage({
      helper: 'Login https://evil.test/cb?code=SECRET',
      role: 'admin?token=abc',
      timeoutMs: 90_000,
    })
    expect(msg).not.toMatch(/https?:\/\//)
    expect(msg).not.toMatch(/code=|token=/)
    expect(msg).not.toContain('SECRET')
    expect(msg).toContain('Login') // the safe part of the name survives
  })
})

describe('enrichSignInTimeout', () => {
  it('a helper timeout is rewritten, naming helper + role + limit', () => {
    const msg = enrichSignInTimeout({
      file: 'C:\\runs\\abc\\tests\\_fixtures\\login-as-applicant.spec.ts',
      timedOut: true, helpers: HELPERS, timeoutMs: 90_000,
    })
    expect(msg).not.toBeNull()
    expect(msg).toContain('Login.gov')
    expect(msg).toContain('Applicant login')
    expect(msg).toContain('90s')
  })

  it('the message carries no web address and no callback parameter', () => {
    // Structural guarantee: the builder takes only { helper, role, timeoutMs },
    // never the error text, a URL, or a credential — so it cannot leak one.
    const msg = enrichSignInTimeout({
      file: '/runs/abc/tests/_fixtures/login-as-admin.spec.ts',
      timedOut: true, helpers: HELPERS, timeoutMs: 120_000,
    })!
    expect(msg).not.toMatch(/https?:\/\//) // no web address
    expect(msg).not.toMatch(/[?&][\w-]+=/) // no URL query / callback parameter
  })

  it('an ordinary (non-helper) timeout is left alone', () => {
    const msg = enrichSignInTimeout({
      file: '/runs/abc/tests/checkout.spec.ts',
      timedOut: true, helpers: HELPERS, timeoutMs: 30_000,
    })
    expect(msg).toBeNull()
  })

  it('a sign-in helper that did NOT time out is left alone', () => {
    const msg = enrichSignInTimeout({
      file: '/runs/abc/tests/_fixtures/login-as-applicant.spec.ts',
      timedOut: false, helpers: HELPERS, timeoutMs: 90_000,
    })
    expect(msg).toBeNull()
  })

  it('matches a Windows absolute path against a relative forward-slash plan file', () => {
    const msg = enrichSignInTimeout({
      file: 'C:\\Users\\ci\\runs\\r1\\tests\\_fixtures\\login-as-admin.spec.ts',
      timedOut: true, helpers: HELPERS, timeoutMs: 90_000,
    })
    expect(msg).toContain('Okta')
    expect(msg).toContain('Admin login')
  })

  it('leaves a timed-out fixture alone when no sign-in helper matches (e.g. a state fixture)', () => {
    // The orchestrator passes sign-in helpers ONLY (state fixtures filtered
    // out), so a state fixture's spec finds no match and keeps its generic
    // line rather than being mislabeled as a sign-in helper.
    const msg = enrichSignInTimeout({
      file: '/runs/abc/tests/_fixtures/set-state-cart.spec.ts',
      timedOut: true, helpers: HELPERS, timeoutMs: 90_000,
    })
    expect(msg).toBeNull()
  })
})
