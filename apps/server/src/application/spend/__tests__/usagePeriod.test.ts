/**
 * Tests for the usage-period helpers.
 *
 * Periods are `YYYY-MM` calendar months derived in UTC. The tests
 * pin: UTC-correct month derivation, zero-padding, the half-open
 * `[start, end)` bounds, December → next-January rollover, and
 * malformed-input rejection.
 */
import { describe, it, expect } from 'vitest'
import {
  periodForDate,
  currentPeriod,
  periodBounds,
  isValidPeriod,
} from '../usagePeriod.js'

describe('periodForDate', () => {
  it('derives YYYY-MM in UTC', () => {
    expect(periodForDate(new Date('2026-05-22T12:00:00Z'))).toBe('2026-05')
  })

  it('zero-pads single-digit months', () => {
    expect(periodForDate(new Date('2026-01-01T00:00:00Z'))).toBe('2026-01')
    expect(periodForDate(new Date('2026-09-30T23:59:59Z'))).toBe('2026-09')
  })

  it('uses the UTC month, not the local one', () => {
    // 2026-06-01T00:30:00Z is still May 31 in US timezones. The
    // period must follow UTC so a run is bucketed identically
    // regardless of where the server runs.
    expect(periodForDate(new Date('2026-06-01T00:30:00Z'))).toBe('2026-06')
  })

  it('handles a December date', () => {
    expect(periodForDate(new Date('2026-12-15T00:00:00Z'))).toBe('2026-12')
  })
})

describe('currentPeriod', () => {
  it('returns a well-formed YYYY-MM string', () => {
    expect(currentPeriod()).toMatch(/^\d{4}-\d{2}$/)
  })
})

describe('periodBounds', () => {
  it('returns inclusive-start / exclusive-end UTC bounds', () => {
    const { start, end } = periodBounds('2026-05')
    expect(start.toISOString()).toBe('2026-05-01T00:00:00.000Z')
    expect(end.toISOString()).toBe('2026-06-01T00:00:00.000Z')
  })

  it('rolls December over into the next January', () => {
    const { start, end } = periodBounds('2026-12')
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })

  it('throws on a malformed period string', () => {
    expect(() => periodBounds('2026-5')).toThrow(/Invalid usage period/)
    expect(() => periodBounds('not-a-period')).toThrow(/Invalid usage period/)
    expect(() => periodBounds('2026-13')).toThrow(/month out of range/)
    expect(() => periodBounds('2026-00')).toThrow(/month out of range/)
  })
})

describe('isValidPeriod', () => {
  it('accepts well-formed in-range periods', () => {
    expect(isValidPeriod('2026-01')).toBe(true)
    expect(isValidPeriod('2026-12')).toBe(true)
  })

  it('rejects malformed or out-of-range periods', () => {
    expect(isValidPeriod('2026-13')).toBe(false)
    expect(isValidPeriod('2026-00')).toBe(false)
    expect(isValidPeriod('2026-5')).toBe(false)
    expect(isValidPeriod('26-05')).toBe(false)
    expect(isValidPeriod('garbage')).toBe(false)
    expect(isValidPeriod('')).toBe(false)
  })
})
