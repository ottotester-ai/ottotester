/**
 * `analyzerExtractionCap` — per-test analyzer hint emission cap.
 *
 * Two surfaces:
 *   - `resolveAnalyzerMaxHintsPerTest` reads `ANALYZER_MAX_HINTS_PER_TEST`
 *     at call time with default 3, falling back on unset / non-integer /
 *     out-of-range values. Same shape as the other hint resolvers
 *     (`resolveSemanticDedupThreshold`, `resolveAnalyzerContextHintCount`).
 *   - `trimCandidatesByTest` groups LLM-emitted candidates by
 *     `sourceTestName` and silently drops everything beyond the per-test
 *     cap, preserving within-group emit order (= analyzer's priority).
 *     One `'warn'` log per over-emitting test summarizes the drop count.
 *
 * Pure-function tests — no env juggling beyond the resolver suite, no
 * mocks needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  resolveAnalyzerMaxHintsPerTest,
  DEFAULT_ANALYZER_MAX_HINTS_PER_TEST,
  trimCandidatesByTest,
} from '@server/domain/hints/analyzerExtractionCap.js'

describe('resolveAnalyzerMaxHintsPerTest', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.ANALYZER_MAX_HINTS_PER_TEST
    delete process.env.ANALYZER_MAX_HINTS_PER_TEST
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.ANALYZER_MAX_HINTS_PER_TEST
    else process.env.ANALYZER_MAX_HINTS_PER_TEST = saved
  })

  it('returns the default (3) when the env var is unset', () => {
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
    expect(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST).toBe(3)
  })

  it('honors a valid integer override', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '5'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(5)
  })

  it('falls back to the default on zero (kill-switch-by-typo guard)', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '0'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
  })

  it('falls back to the default on negative values', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '-2'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
  })

  it('falls back to the default on non-integer values', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '3.5'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
  })

  it('falls back to the default on non-numeric strings', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = 'lots'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
  })

  it('falls back to the default on values above the sanity bound (20)', () => {
    // Per the issue spec ("Sanity cap at 20"), the resolver mirrors the
    // pattern from `HINT_SEMANTIC_DEDUP_THRESHOLD` — out-of-range goes
    // to the default rather than clamping, so operator misconfig stays
    // observable (the layer keeps its documented default).
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '100'
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(DEFAULT_ANALYZER_MAX_HINTS_PER_TEST)
  })

  it('respects whitespace trimming around the value', () => {
    process.env.ANALYZER_MAX_HINTS_PER_TEST = '  4  '
    expect(resolveAnalyzerMaxHintsPerTest()).toBe(4)
  })
})

interface TestCandidate {
  sourceTestName?: string
  pattern: string
}

function c(testName: string | undefined, pattern: string): TestCandidate {
  return testName === undefined ? { pattern } : { sourceTestName: testName, pattern }
}

describe('trimCandidatesByTest', () => {
  it('returns the input unchanged when no group exceeds the cap', () => {
    const input = [c('login', 'hint-a'), c('login', 'hint-b'), c('checkout', 'hint-c')]
    const out = trimCandidatesByTest(input, 3)
    expect(out).toEqual(input)
    // Always returns a new array (post-Copilot-review) — callers can
    // mutate the returned value without aliasing the input.
    expect(out).not.toBe(input)
  })

  it('trims a single over-emitting test down to the cap, preserving emit order', () => {
    const input = [
      c('login', 'hint-1'),
      c('login', 'hint-2'),
      c('login', 'hint-3'),
      c('login', 'hint-4'),
      c('login', 'hint-5'),
    ]
    const out = trimCandidatesByTest(input, 3)
    // First three (by emit order = priority) kept; remainder dropped.
    expect(out).toHaveLength(3)
    expect(out.map(x => x.pattern)).toEqual(['hint-1', 'hint-2', 'hint-3'])
  })

  it('trims each over-emitting test independently — three tests × 5 hints, cap 3 → 9 kept', () => {
    const make = (test: string) =>
      Array.from({ length: 5 }, (_, i) => c(test, `${test}-${i + 1}`))
    const input = [...make('login'), ...make('checkout'), ...make('search')]
    const out = trimCandidatesByTest(input, 3)
    expect(out).toHaveLength(9)
    // Each test contributes exactly 3 — first-by-emit-order.
    const byTest = (name: string) => out.filter(x => x.sourceTestName === name)
    expect(byTest('login').map(x => x.pattern)).toEqual(['login-1', 'login-2', 'login-3'])
    expect(byTest('checkout').map(x => x.pattern)).toEqual(['checkout-1', 'checkout-2', 'checkout-3'])
    expect(byTest('search').map(x => x.pattern)).toEqual(['search-1', 'search-2', 'search-3'])
  })

  it('does not warn when no group is trimmed', () => {
    const log = vi.fn()
    const input = [c('login', 'h-1'), c('login', 'h-2')]
    const out = trimCandidatesByTest(input, 3, log)
    expect(out).toEqual(input)
    expect(log).not.toHaveBeenCalled()
  })

  it('warns once per over-emitting test, naming the test and drop count', () => {
    const log = vi.fn()
    const input = [
      c('login', 'h-1'),
      c('login', 'h-2'),
      c('login', 'h-3'),
      c('login', 'h-4'),   // dropped
      c('login', 'h-5'),   // dropped
      c('checkout', 'h-6'),
      c('checkout', 'h-7'),
      c('checkout', 'h-8'),
      c('checkout', 'h-9'), // dropped
    ]
    trimCandidatesByTest(input, 3, log)
    const warns = log.mock.calls.filter(call => call[0] === 'debug')
    expect(warns).toHaveLength(2)
    const loginWarn = warns.find(call => String(call[1]).includes('login'))
    const checkoutWarn = warns.find(call => String(call[1]).includes('checkout'))
    expect(loginWarn).toBeDefined()
    expect(checkoutWarn).toBeDefined()
    expect(String(loginWarn?.[1])).toMatch(/2.*login/)
    expect(String(checkoutWarn?.[1])).toMatch(/1.*checkout/)
  })

  it('groups undefined source-test candidates together and trims them as one bucket', () => {
    // Without this, a flood of unattributed candidates would bypass the
    // cap entirely — they'd all be in distinct "missing key" groups.
    const input = [
      c(undefined, 'u-1'),
      c(undefined, 'u-2'),
      c(undefined, 'u-3'),
      c(undefined, 'u-4'),
      c(undefined, 'u-5'),
    ]
    const log = vi.fn()
    const out = trimCandidatesByTest(input, 2, log)
    expect(out).toHaveLength(2)
    expect(out.map(x => x.pattern)).toEqual(['u-1', 'u-2'])
    // Warn message labels the bucket so the operator can tell which
    // sourceTestName group over-emitted.
    const warns = log.mock.calls.filter(call => call[0] === 'debug')
    expect(warns).toHaveLength(1)
    expect(String(warns[0][1])).toMatch(/unattributed/i)
  })

  it('returns a fresh empty array on empty input', () => {
    const input: TestCandidate[] = []
    const out = trimCandidatesByTest(input, 3)
    expect(out).toEqual([])
    expect(out).not.toBe(input)
  })

  it('returns a fresh array on cap <= 0 (defensive)', () => {
    const input = [c('login', 'h-1'), c('login', 'h-2')]
    const out0 = trimCandidatesByTest(input, 0)
    const outNeg = trimCandidatesByTest(input, -1)
    expect(out0).toEqual(input)
    expect(outNeg).toEqual(input)
    expect(out0).not.toBe(input)
    expect(outNeg).not.toBe(input)
  })
})
