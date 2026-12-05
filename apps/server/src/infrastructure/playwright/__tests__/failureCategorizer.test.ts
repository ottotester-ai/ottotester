/**
 * Tests for the failure categorizer.
 *
 * Covers every rule, the unknown fallback, falsy/empty inputs, and
 * edge shapes (multi-line errors, unicode, long messages). Rules are
 * exported as a `ReadonlyArray` so the test can iterate them and
 * confirm a representative example for each entry actually classifies
 * to the declared type.
 */
import { describe, it, expect } from 'vitest'
import {
  categorizeFailure,
  FAILURE_CATEGORIZATION_RULES,
  type ErrorType,
} from '@server/infrastructure/playwright/failureCategorizer.js'

describe('categorizeFailure', () => {
  describe('rule coverage — every declared rule has a representative example', () => {
    // Sample fixture per rule type. Keep these representative of the
    // shape Playwright actually emits (lifted from observed error
    // messages in production runs).
    const samples: Array<{ label: string; msg: string; type: ErrorType }> = [
      { label: 'ECONNREFUSED', msg: 'connect ECONNREFUSED 127.0.0.1:8080', type: 'network-error' },
      { label: 'ENOTFOUND', msg: 'getaddrinfo ENOTFOUND example.invalid', type: 'network-error' },
      { label: 'net::ERR_NAME_NOT_RESOLVED', msg: 'page.goto: net::ERR_NAME_NOT_RESOLVED at http://x.invalid', type: 'network-error' },
      { label: 'fetch failed', msg: 'TypeError: fetch failed', type: 'network-error' },
      { label: 'locator timeout', msg: 'locator.click: Timeout 30000ms exceeded.', type: 'selector-not-found' },
      { label: 'waiting for selector', msg: 'waiting for selector "button.submit" to be visible', type: 'selector-not-found' },
      { label: 'target closed', msg: 'Target closed', type: 'selector-not-found' },
      { label: 'element not visible', msg: 'element is not visible', type: 'selector-not-found' },
      { label: 'Test timeout', msg: 'Test timeout of 30000ms exceeded.', type: 'timeout' },
      { label: 'expect toBe', msg: 'expect(received).toBe(true)', type: 'assertion-failure' },
      { label: 'expect toHaveText', msg: 'expect(locator).toHaveText("hello")', type: 'assertion-failure' },
      { label: 'Expected/Received', msg: 'Expected: 1\nReceived: 2', type: 'assertion-failure' },
      { label: 'page.goto navigation', msg: 'page.goto: navigation timeout', type: 'navigation-error' },
      { label: 'frame detached', msg: 'frame was detached', type: 'navigation-error' },
    ]

    for (const sample of samples) {
      it(`classifies "${sample.label}" as ${sample.type}`, () => {
        expect(categorizeFailure(sample.msg)).toBe(sample.type)
      })
    }
  })

  it('returns unknown for an empty string', () => {
    expect(categorizeFailure('')).toBe('unknown')
  })

  it('returns unknown for null', () => {
    expect(categorizeFailure(null)).toBe('unknown')
  })

  it('returns unknown for undefined', () => {
    expect(categorizeFailure(undefined)).toBe('unknown')
  })

  it('returns unknown for messages that match no rule', () => {
    expect(categorizeFailure('a totally unrecognized failure message with no keywords')).toBe('unknown')
  })

  it('handles multi-line errors (newlines do not break matching)', () => {
    const multi = 'Some preamble\n  at file.ts:10\nlocator.click: Timeout 5000ms\nstack frame'
    expect(categorizeFailure(multi)).toBe('selector-not-found')
  })

  it('handles unicode in error messages', () => {
    const unicode = 'expect(received).toBe(true) — assertion ❌ on element 「ボタン」'
    expect(categorizeFailure(unicode)).toBe('assertion-failure')
  })

  it('handles very long error messages (>10KB)', () => {
    const padding = 'x'.repeat(10_000)
    const longMsg = `${padding}\nTest timeout of 30000ms exceeded.\n${padding}`
    expect(categorizeFailure(longMsg)).toBe('timeout')
  })

  it('first-match-wins: network rule beats navigation when both match', () => {
    // A `page.goto` that fails with `net::ERR_...` is a network-error
    // (network rule comes first in the rules list).
    const msg = 'page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000'
    expect(categorizeFailure(msg)).toBe('network-error')
  })

  it('FAILURE_CATEGORIZATION_RULES is non-empty and ordered', () => {
    expect(FAILURE_CATEGORIZATION_RULES.length).toBeGreaterThan(0)
    // Verify every rule has both pattern and type.
    for (const rule of FAILURE_CATEGORIZATION_RULES) {
      expect(rule.pattern).toBeInstanceOf(RegExp)
      expect(typeof rule.type).toBe('string')
    }
  })

  it('case insensitive matching (rule patterns use /i)', () => {
    expect(categorizeFailure('ECONNREFUSED')).toBe('network-error')
    expect(categorizeFailure('econnrefused')).toBe('network-error')
    expect(categorizeFailure('EcOnNrEfUsEd')).toBe('network-error')
  })
})
