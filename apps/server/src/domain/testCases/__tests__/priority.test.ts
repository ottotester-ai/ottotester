/**
 * Unit tests for the shared `inferPriority`.
 *
 * Pure, table-driven — the table IS the spec for the P0–P3 mapping. This helper
 * was extracted from dispatcher.ts so candidate tests can reuse it; these tests
 * lock the behavior (including the verbatim dispatcher behavior for a defined
 * intent, plus the widened `undefined` case).
 */
import { describe, it, expect } from 'vitest'
import { inferPriority } from '@server/domain/testCases/priority.js'
import type { TestIntent } from '@server/db/models/TestPlan.js'

describe('inferPriority', () => {
  it('is pure + deterministic — same inputs, same output', () => {
    expect(inferPriority('Login flow', 'happy-path')).toBe(inferPriority('Login flow', 'happy-path'))
  })

  describe('happy-path → P0 when the name names a core flow', () => {
    for (const word of ['login', 'signup', 'register', 'checkout', 'submit', 'basic', 'main']) {
      it(`"${word}" → P0`, () => {
        expect(inferPriority(`The ${word} journey`, 'happy-path')).toBe('P0')
      })
    }
    it('is case-insensitive on the name', () => {
      expect(inferPriority('LOGIN as admin', 'happy-path')).toBe('P0')
    })
  })

  it('happy-path without a core-flow keyword → P1', () => {
    expect(inferPriority('Browse the catalog', 'happy-path')).toBe('P1')
  })

  // One assertion per non-happy-path intent value (three kinds).
  // Combined with the happy-path cases above, the closed enum is fully
  // covered. `validation` and `error-handling` folded into `negative`.
  const intentTable: Array<[TestIntent, string]> = [
    ['negative', 'P1'],
    ['edge-case', 'P2'],
  ]
  for (const [intent, expected] of intentTable) {
    it(`intent "${intent}" (non-core name) → ${expected}`, () => {
      expect(inferPriority('Some scenario', intent)).toBe(expected)
    })
  }

  it('folds legacy validation/error-handling into the negative band → P1', () => {
    // Pre-collapse rows may still carry these; the priority backfill
    // re-runs this over them, so they must price as negative, not P3.
    expect(inferPriority('Some scenario', 'validation')).toBe('P1')
    expect(inferPriority('Some scenario', 'error-handling')).toBe('P1')
  })

  it('absent/unknown intent falls through to P3', () => {
    expect(inferPriority('Some scenario', undefined)).toBe('P3')
  })

  it('a core-flow keyword does NOT raise priority for non-happy-path intents', () => {
    // The P0 keyword bump only applies to happy-path — a negative "login" test
    // is still P1, an edge-case "checkout" still P2.
    expect(inferPriority('Login with wrong password', 'negative')).toBe('P1')
    expect(inferPriority('Checkout with 999 items', 'edge-case')).toBe('P2')
  })
})
