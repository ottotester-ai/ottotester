/**
 * composite formula unit tests.
 *
 * Pin the exact edge cases the runner relies on:
 *   - all inputs present + non-zero cost → computed value
 *   - zero cost → undefined (would be Infinity)
 *   - zero testCount → 0 (no value regardless of audit)
 *   - any undefined input → undefined
 */
import { describe, expect, it } from 'vitest'
import { composite } from '../../src/study/composite.js'

describe('composite', () => {
  it('computes audit_score × pass_rate × test_count / cost_cents', () => {
    expect(composite({ auditScore: 0.8, passRate: 1.0, testCount: 4, costCents: 100 }))
      .toBeCloseTo((0.8 * 1.0 * 4) / 100, 6)
  })

  it('returns 0 when testCount is 0 (regardless of audit)', () => {
    expect(composite({ auditScore: 0.9, passRate: 1.0, testCount: 0, costCents: 50 })).toBe(0)
  })

  it('returns undefined when cost is 0 (would be Infinity)', () => {
    expect(composite({ auditScore: 0.9, passRate: 1.0, testCount: 3, costCents: 0 })).toBeUndefined()
  })

  it.each([
    ['auditScore', { passRate: 1, testCount: 3, costCents: 50 }],
    ['passRate', { auditScore: 0.8, testCount: 3, costCents: 50 }],
    ['testCount', { auditScore: 0.8, passRate: 1, costCents: 50 }],
    ['costCents', { auditScore: 0.8, passRate: 1, testCount: 3 }],
  ])('returns undefined when %s is missing', (_label, inputs) => {
    expect(composite(inputs as never)).toBeUndefined()
  })

  it('handles partial pass-rate', () => {
    // 2 of 3 passed, audit 0.7, cost 10c → composite = 0.7 × 0.667 × 3 / 10 = 0.14
    const result = composite({ auditScore: 0.7, passRate: 2 / 3, testCount: 3, costCents: 10 })
    expect(result).toBeCloseTo(0.14, 2)
  })
})
