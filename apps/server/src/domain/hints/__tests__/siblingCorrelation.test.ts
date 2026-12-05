/**
 * Sibling-failure correlation — pure-function unit tests.
 *
 * Covers:
 *   - Unique focal failure (no fingerprint match) → `undefined`.
 *   - Shared fingerprint with ≥1 other → `count`, `samples`, optional
 *     `dominantDirectory`.
 *   - Fingerprint normalization: timeouts and selector lengths
 *     normalize to the same fingerprint via the shared `deduplicator`
 *     module — siblings should match even when error text varies in
 *     numeric / selector specifics.
 *   - Dominant-directory threshold: ≥50% of siblings in same dir →
 *     reported; <50% → not.
 *   - Sample cap: at most 3 samples even when sibling count is higher.
 *   - Kill switch: `ANALYZER_SIBLINGS_ENABLED=false` short-circuits
 *     to `undefined` for every focal.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  computeSiblings,
  resolveSiblingsEnabled,
} from '@server/domain/hints/siblingCorrelation.js'
import type { FailureItem } from '@server/domain/hints/runtimeTracker.js'

function fail(error: string, overrides: Partial<FailureItem> = {}): FailureItem {
  return { phase: 'execution', error, ...overrides }
}

describe('computeSiblings', () => {
  it('returns undefined for a focal with no fingerprint matches in the batch', () => {
    const focal = fail('Error A', { testName: 'test-a' })
    const others = [
      fail('Error B', { testName: 'test-b' }),
      fail('Completely different error', { testName: 'test-c' }),
    ]
    const result = computeSiblings(focal, [focal, ...others])
    expect(result).toBeUndefined()
  })

  it('returns undefined when batch contains only the focal itself', () => {
    const focal = fail('Solo error', { testName: 'test-solo' })
    const result = computeSiblings(focal, [focal])
    expect(result).toBeUndefined()
  })

  it('returns count + samples when focal has fingerprint matches', () => {
    // Use identical error text + a normalized-away numeric variation
    // so the fingerprint matches across siblings without depending on
    // selector-length normalization.
    const focal = fail('Timeout 30000ms exceeded waiting for locator', {
      testName: 'test-focal',
      file: 'tests/search/focal.spec.ts',
    })
    const siblings = [
      fail('Timeout 5000ms exceeded waiting for locator', {
        testName: 'sibling-1',
        file: 'tests/search/s1.spec.ts',
      }),
      fail('Timeout 10000ms exceeded waiting for locator', {
        testName: 'sibling-2',
        file: 'tests/search/s2.spec.ts',
      }),
    ]
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    expect(result!.count).toBe(2)
    expect(result!.samples).toEqual(['sibling-1', 'sibling-2'])
  })

  it('caps samples at 3 even when sibling count is higher', () => {
    const focal = fail('Element ambiguous', { testName: 'focal' })
    const siblings = Array.from({ length: 7 }, (_, i) =>
      fail('Element ambiguous', { testName: `sibling-${i + 1}` }),
    )
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    expect(result!.count).toBe(7)
    expect(result!.samples).toHaveLength(3)
    expect(result!.samples).toEqual(['sibling-1', 'sibling-2', 'sibling-3'])
  })

  it('reports dominantDirectory when ≥50% of siblings share a directory', () => {
    const focal = fail('Element not found', {
      testName: 'focal',
      file: 'tests/search/focal.spec.ts',
    })
    const siblings = [
      fail('Element not found', { testName: 's1', file: 'tests/search/s1.spec.ts' }),
      fail('Element not found', { testName: 's2', file: 'tests/search/s2.spec.ts' }),
      fail('Element not found', { testName: 's3', file: 'tests/other/s3.spec.ts' }),
    ]
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    // 2 of 3 siblings live in tests/search → 66% → dominant.
    expect(result!.dominantDirectory).toBe('tests/search')
  })

  it('omits dominantDirectory when no directory clears 50%', () => {
    const focal = fail('Element not found', {
      testName: 'focal',
      file: 'tests/search/focal.spec.ts',
    })
    const siblings = [
      fail('Element not found', { testName: 's1', file: 'tests/search/s1.spec.ts' }),
      fail('Element not found', { testName: 's2', file: 'tests/admin/s2.spec.ts' }),
      fail('Element not found', { testName: 's3', file: 'tests/reports/s3.spec.ts' }),
      fail('Element not found', { testName: 's4', file: 'tests/billing/s4.spec.ts' }),
    ]
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    // Each directory has 1 sibling → 25% each → none clears 50%.
    expect(result!.dominantDirectory).toBeUndefined()
  })

  it('omits dominantDirectory when no sibling carries a file field', () => {
    const focal = fail('Same error', { testName: 'focal' })
    const siblings = [
      fail('Same error', { testName: 's1' }),
      fail('Same error', { testName: 's2' }),
    ]
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    expect(result!.count).toBe(2)
    expect(result!.dominantDirectory).toBeUndefined()
  })

  it('excludes siblings without testName from samples but counts them in total', () => {
    const focal = fail('Same error', { testName: 'focal' })
    const siblings = [
      fail('Same error', { testName: 's1' }),
      fail('Same error'), // no testName
      fail('Same error', { testName: 's2' }),
    ]
    const result = computeSiblings(focal, [focal, ...siblings])
    expect(result).toBeDefined()
    expect(result!.count).toBe(3)
    expect(result!.samples).toEqual(['s1', 's2'])
  })

  it('matches by normalized fingerprint, not exact string', () => {
    // Two errors that differ only in normalized-away numeric specifics
    // (timeout ms, "N elements" count) should be siblings. The
    // selector-text difference is unimportant — the SHARED structural
    // pattern is what the fingerprint is meant to capture.
    const focal = fail(
      'Timeout 30000ms exceeded; locator resolved to 27 elements',
      { testName: 'focal' },
    )
    const sibling = fail(
      'Timeout 5000ms exceeded; locator resolved to 14 elements',
      { testName: 'sibling' },
    )
    const result = computeSiblings(focal, [focal, sibling])
    expect(result).toBeDefined()
    expect(result!.count).toBe(1)
  })
})

describe('resolveSiblingsEnabled', () => {
  let saved: string | undefined
  beforeEach(() => {
    saved = process.env.ANALYZER_SIBLINGS_ENABLED
    delete process.env.ANALYZER_SIBLINGS_ENABLED
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.ANALYZER_SIBLINGS_ENABLED
    else process.env.ANALYZER_SIBLINGS_ENABLED = saved
  })

  it('defaults to true when unset', () => {
    expect(resolveSiblingsEnabled()).toBe(true)
  })

  it('defaults to true when empty string', () => {
    process.env.ANALYZER_SIBLINGS_ENABLED = ''
    expect(resolveSiblingsEnabled()).toBe(true)
  })

  it.each(['1', 'true', 'TRUE', 'yes', 'on'])('treats %s as enabled', v => {
    process.env.ANALYZER_SIBLINGS_ENABLED = v
    expect(resolveSiblingsEnabled()).toBe(true)
  })

  it.each(['0', 'false', 'FALSE', 'no', 'off', 'garbage'])('treats %s as disabled', v => {
    process.env.ANALYZER_SIBLINGS_ENABLED = v
    expect(resolveSiblingsEnabled()).toBe(false)
  })

  it('returns undefined from computeSiblings when kill switch is off', () => {
    process.env.ANALYZER_SIBLINGS_ENABLED = 'false'
    const focal = fail('Same error', { testName: 'focal' })
    const sibling = fail('Same error', { testName: 'sibling' })
    expect(computeSiblings(focal, [focal, sibling])).toBeUndefined()
  })
})
