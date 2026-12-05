/**
 * Tests for the fixture-heal lockout-signal pattern. The pattern guards
 * the user's IdP account from heal-loop amplification — false negatives
 * (missing a real lockout) are dangerous; false positives (aborting on
 * an unrelated failure) are merely conservative. Tune accordingly.
 */
import { describe, it, expect } from 'vitest'
import { matchLockoutSignal, DEFAULT_FIXTURE_LOCKOUT_PATTERN } from '@server/application/pipeline/lockoutDetect.js'

describe('matchLockoutSignal — true positives', () => {
  // Realistic IdP lockout phrasing. Each should match.
  const lockoutPhrases = [
    'You have made too many failed sign-in attempts. Please try again later.',
    'Too many incorrect login attempts.',
    'Too many sign in attempts',
    'too many tries',
    'Too many unsuccessful sign-in attempts',
    'Your account has been temporarily locked',
    'This account is temporarily disabled.',
    'Account locked due to suspicious activity.',
    'The account has been disabled.',
    'Your account is suspended.',
    'Temporarily unavailable — please try again later',
  ]

  for (const phrase of lockoutPhrases) {
    it(`matches: "${phrase}"`, () => {
      expect(matchLockoutSignal(phrase)).toBe(true)
    })
  }
})

describe('matchLockoutSignal — true negatives (no false positives on common test failures)', () => {
  // Strings that contain "lockout-adjacent" terms but aren't lockouts.
  // These are common in Playwright failure messages and should NOT
  // trigger the abort.
  const benignFailures = [
    "TimeoutError: locator.click: Timeout 5000ms exceeded.",
    "Error: element handle is no longer attached to the DOM",
    "Locator resolved to 0 elements",
    "Expected: 'Welcome'\nReceived: 'Sign in'",
    "Test timeout of 30000ms exceeded.",
    "ECONNRESET: socket hang up",
    "page.goto: net::ERR_NAME_NOT_RESOLVED",
    "expect(page).toHaveURL: timeout 5000ms",
    "Error: locked element cannot be modified", // contains "locked" but not as lockout
  ]

  for (const failure of benignFailures) {
    it(`does not match: "${failure.slice(0, 50)}..."`, () => {
      expect(matchLockoutSignal(failure)).toBe(false)
    })
  }
})

describe('matchLockoutSignal — edge cases', () => {
  it('empty string returns false', () => {
    expect(matchLockoutSignal('')).toBe(false)
  })

  it('case-insensitive', () => {
    expect(matchLockoutSignal('TOO MANY ATTEMPTS')).toBe(true)
    expect(matchLockoutSignal('Account Locked')).toBe(true)
  })

  it('matches inside larger error text', () => {
    const wrapped = `
      TimeoutError: locator.fill: Timeout 5000ms exceeded.
      =========================== logs ===========================
      waiting for locator('input#code')
      ============================================================
      Page text: Your account has been temporarily locked due to too many failed attempts.
      Please contact support.
    `
    expect(matchLockoutSignal(wrapped)).toBe(true)
  })

  it('custom domPattern overrides default', () => {
    const customSignal = 'CUSTOM_LOCKOUT_TOKEN'
    expect(matchLockoutSignal(customSignal, { domPattern: 'custom_lockout_token' })).toBe(true)
    // Default would not match this token
    expect(matchLockoutSignal(customSignal)).toBe(false)
  })

  it('invalid custom pattern falls back to default', () => {
    const lockoutText = 'Too many failed attempts'
    expect(matchLockoutSignal(lockoutText, { domPattern: '[invalid(regex' })).toBe(true)
  })
})

describe('DEFAULT_FIXTURE_LOCKOUT_PATTERN — exposed for inspection', () => {
  it('is a RegExp with i flag', () => {
    expect(DEFAULT_FIXTURE_LOCKOUT_PATTERN).toBeInstanceOf(RegExp)
    expect(DEFAULT_FIXTURE_LOCKOUT_PATTERN.flags).toContain('i')
  })
})
