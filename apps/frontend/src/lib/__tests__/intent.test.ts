import { describe, it, expect } from 'vitest'
import { normalizeIntent } from '@/lib/intent'

describe('normalizeIntent', () => {
  it('passes the three current kinds through unchanged', () => {
    expect(normalizeIntent('happy-path')).toBe('happy-path')
    expect(normalizeIntent('negative')).toBe('negative')
    expect(normalizeIntent('edge-case')).toBe('edge-case')
  })

  it('folds the legacy validation/error-handling values into negative', () => {
    // They were sub-cases of negative and were removed as stored values;
    // a row written before the collapse should read as what it now is.
    expect(normalizeIntent('validation')).toBe('negative')
    expect(normalizeIntent('error-handling')).toBe('negative')
  })

  it('returns undefined for an absent or unrecognized value', () => {
    expect(normalizeIntent(undefined)).toBeUndefined()
    expect(normalizeIntent(null)).toBeUndefined()
    expect(normalizeIntent('')).toBeUndefined()
    expect(normalizeIntent('positive')).toBeUndefined()
  })
})
