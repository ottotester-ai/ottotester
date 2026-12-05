/**
 * patternMatcher — the zero-cost canned-hint layer.
 *
 * The pattern matcher emits hints into the corpus with no LLM in the
 * loop, so a bad canned hint propagates for free on every matching
 * failure. One rule used to recommend "increase timeout" — a
 * naive reaction that masks the real problem. These tests pin that NO
 * rule advises a timeout bump, and that the timing rules steer to the
 * right wait instead. (The rewritten hints DO mention "do not increase
 * the timeout" / "instead of increasing the timeout" — so the guard is
 * `advisesTimeoutBump`, which is redirect-aware, not a substring check.)
 */
import { describe, it, expect } from 'vitest'
import { matchPattern, getPatternRules } from '@server/domain/hints/patternMatcher.js'
import { advisesTimeoutBump } from '@server/domain/hints/hintSpec.js'

describe('patternMatcher — no timeout-bump advice', () => {
  it('NO built-in rule recommends increasing a timeout or adding a fixed wait', () => {
    for (const rule of getPatternRules()) {
      expect(advisesTimeoutBump(rule.hint), rule.hint).toBe(false)
    }
  })

  it('the "timeout waiting for selector" rule steers to a real wait, not a bigger timeout', () => {
    const hint = matchPattern('Timeout 10000ms exceeded waiting for selector ".foo"')
    expect(hint).not.toBeNull()
    expect(advisesTimeoutBump(hint!.text)).toBe(false)
    expect(hint!.text).toMatch(/visib|auto-wait|assert/i)
  })

  it('the "Timeout Nms exceeded" rule steers to a specific condition', () => {
    const hint = matchPattern('Timeout 30000ms exceeded')
    expect(hint).not.toBeNull()
    expect(advisesTimeoutBump(hint!.text)).toBe(false)
    expect(hint!.text).toMatch(/waitForResponse|waitForURL|toBeVisible|condition/i)
  })

  it('still matches and returns a hint for a non-timing error (sanity)', () => {
    const hint = matchPattern('locator resolved to 3 elements in strict mode')
    expect(hint).not.toBeNull()
    expect(hint!.category).toBe('selector')
  })
})
