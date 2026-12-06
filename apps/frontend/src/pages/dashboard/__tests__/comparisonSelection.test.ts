/**
 * Tests for the URL <-> selection helpers behind the Compare screen:
 * `parseSelection`, `selectionToParams`, `toApiOptions`.
 * These carry the real logic — URL round-trip, validity rejection, and
 * the date-only -> full-day-ISO expansion — so they're tested directly.
 */
import { describe, it, expect } from 'vitest'
import {
  parseSelection,
  selectionToParams,
  toApiOptions,
} from '../VariantCompare'
import type { CompareSelection } from '../components/ComparisonControls'

describe('parseSelection', () => {
  it('parses a valid release selection', () => {
    const sp = new URLSearchParams({ axis: 'release', a: 'v2.2', b: 'v2.3' })
    expect(parseSelection(sp)).toEqual({ axis: 'release', a: 'v2.2', b: 'v2.3' })
  })

  it('returns null when a release value is missing', () => {
    expect(
      parseSelection(new URLSearchParams({ axis: 'release', a: 'v2.2' })),
    ).toBeNull()
  })

  it('returns null when the two releases are equal', () => {
    expect(
      parseSelection(new URLSearchParams({ axis: 'release', a: 'v1', b: 'v1' })),
    ).toBeNull()
  })

  it('parses a valid date selection', () => {
    const sp = new URLSearchParams({
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
    })
    expect(parseSelection(sp)).toEqual({
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
    })
  })

  it('returns null when a date has more than four year digits', () => {
    const sp = new URLSearchParams({
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '20266-02-28',
    })
    expect(parseSelection(sp)).toBeNull()
  })

  it('returns null when a date is not on the calendar', () => {
    const sp = new URLSearchParams({
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-02-31',
      bFrom: '2026-03-01',
      bTo: '2026-03-31',
    })
    expect(parseSelection(sp)).toBeNull()
  })

  it('returns null when a date window is reversed', () => {
    const sp = new URLSearchParams({
      axis: 'date',
      aFrom: '2026-01-31',
      aTo: '2026-01-01',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
    })
    expect(parseSelection(sp)).toBeNull()
  })

  it('returns null when a date bound is missing', () => {
    const sp = new URLSearchParams({
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
    })
    expect(parseSelection(sp)).toBeNull()
  })

  it('returns null for a missing or unknown axis', () => {
    expect(parseSelection(new URLSearchParams())).toBeNull()
    expect(parseSelection(new URLSearchParams({ axis: 'wat' }))).toBeNull()
  })

  it('carries the suite filter', () => {
    const sp = new URLSearchParams({
      axis: 'release',
      a: 'v1',
      b: 'v2',
      suite: 's-9',
    })
    expect(parseSelection(sp)).toEqual({
      axis: 'release',
      a: 'v1',
      b: 'v2',
      suiteId: 's-9',
    })
  })
})

describe('selectionToParams round-trip', () => {
  const cases: CompareSelection[] = [
    { axis: 'release', a: 'v2.2', b: 'v2.3' },
    { axis: 'release', a: 'v2.2', b: 'v2.3', suiteId: 'smoke' },
    {
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
    },
    {
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
      suiteId: 'smoke',
    },
  ]
  it.each(cases)('round-trips %o', (sel) => {
    expect(parseSelection(selectionToParams(sel))).toEqual(sel)
  })
})

describe('toApiOptions', () => {
  it('passes a release selection through unchanged', () => {
    const sel: CompareSelection = {
      axis: 'release',
      a: 'v1',
      b: 'v2',
      suiteId: 's',
    }
    expect(toApiOptions(sel)).toEqual(sel)
  })

  it('expands date-only windows to full-day ISO instants', () => {
    const sel: CompareSelection = {
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
    }
    expect(toApiOptions(sel)).toEqual({
      axis: 'date',
      aFrom: '2026-01-01T00:00:00.000Z',
      aTo: '2026-01-31T23:59:59.999Z',
      bFrom: '2026-02-01T00:00:00.000Z',
      bTo: '2026-02-28T23:59:59.999Z',
    })
  })

  it('carries the suite filter on the date axis', () => {
    const sel: CompareSelection = {
      axis: 'date',
      aFrom: '2026-01-01',
      aTo: '2026-01-31',
      bFrom: '2026-02-01',
      bTo: '2026-02-28',
      suiteId: 'smoke',
    }
    expect(toApiOptions(sel).suiteId).toBe('smoke')
  })
})
