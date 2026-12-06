/**
 * Tests for `compareBlocker`: the one place that decides whether a
 * Compare runs selection can be compared, and the first reason it
 * can't. Each case names the reason line a tester sees.
 */
import { describe, it, expect } from 'vitest'
import { compareBlocker, type CompareDraft } from '../compareBlocker'

const release = (relA: string, relB: string): CompareDraft => ({
  axis: 'release', relA, relB, aFrom: '', aTo: '', bFrom: '', bTo: '',
})

// The four dates from the report: the windows share 12/03, which is allowed.
const REPORTED = { aFrom: '2026-12-01', aTo: '2026-12-03', bFrom: '2026-12-03', bTo: '2026-12-04' }
const dates = (over: Partial<typeof REPORTED> = {}): CompareDraft => ({
  axis: 'date', relA: '', relB: '', ...REPORTED, ...over,
})

describe('compareBlocker, release', () => {
  it('names Baseline (A) when both are blank', () => {
    expect(compareBlocker(release('', ''))).toEqual({ tone: 'waiting', message: 'Pick a release for Baseline (A).' })
  })

  it('names Baseline (A) when only it is blank, counting spaces as blank', () => {
    expect(compareBlocker(release('  ', 'v2.3'))).toEqual({ tone: 'waiting', message: 'Pick a release for Baseline (A).' })
  })

  it('names Compare to (B) when only it is blank', () => {
    expect(compareBlocker(release('v2.2', ''))).toEqual({ tone: 'waiting', message: 'Pick a release for Compare to (B).' })
  })

  it('keeps the old line for two matching releases, ignoring spaces', () => {
    expect(compareBlocker(release('v2.2', ' v2.2 '))).toEqual({ tone: 'wrong', message: 'Pick two different releases.' })
  })

  it('accepts typed release names that are not in any list', () => {
    expect(compareBlocker(release('my-build-7', 'my-build-8'))).toBeNull()
  })
})

describe('compareBlocker, date range', () => {
  it('accepts the four dates from the report', () => {
    expect(compareBlocker(dates())).toBeNull()
  })

  it.each([
    ['aFrom', 'Baseline (A) needs a start date.'],
    ['aTo', 'Baseline (A) needs an end date.'],
    ['bFrom', 'Compare to (B) needs a start date.'],
    ['bTo', 'Compare to (B) needs an end date.'],
  ] as const)('names the empty %s box', (box, start) => {
    expect(compareBlocker(dates({ [box]: '' }))).toEqual({
      tone: 'waiting',
      message: `${start} Type every part, or pick it from the calendar.`,
    })
  })

  it('names the first empty box in reading order when several are empty', () => {
    expect(compareBlocker(dates({ aTo: '', bFrom: '' }))?.message).toMatch(/^Baseline \(A\) needs an end date/)
    expect(compareBlocker(dates({ bTo: '', bFrom: '' }))?.message).toMatch(/^Compare to \(B\) needs a start date/)
  })

  it('asks for a four-digit year, naming the box', () => {
    expect(compareBlocker(dates({ bTo: '20266-12-04' }))).toEqual({
      tone: 'wrong',
      message: 'Compare to (B) end date needs a four-digit year.',
    })
  })

  it.each(['2026-02-31', '2026-13-01', '2026-00-10', '2025-02-29'])('refuses %s, a day not on the calendar', bad => {
    expect(compareBlocker(dates({ aTo: bad }))).toEqual({
      tone: 'wrong',
      message: "Baseline (A) end date isn't on the calendar.",
    })
  })

  it('accepts a leap day', () => {
    expect(compareBlocker(dates({ aFrom: '2024-02-29', aTo: '2024-03-01' }))).toBeNull()
  })

  it('names an empty box before a five-digit year', () => {
    expect(compareBlocker(dates({ aFrom: '20266-12-01', bTo: '' }))?.message).toMatch(/^Compare to \(B\) needs an end date/)
  })

  it('names a reversed window on either side', () => {
    expect(compareBlocker(dates({ aFrom: '2026-12-05' }))).toEqual({ tone: 'wrong', message: 'Baseline (A) ends before it starts.' })
    expect(compareBlocker(dates({ bTo: '2026-12-02' }))).toEqual({ tone: 'wrong', message: 'Compare to (B) ends before it starts.' })
  })

  it('names Baseline (A) first when both windows are reversed', () => {
    expect(compareBlocker(dates({ aFrom: '2026-12-05', bTo: '2026-12-02' }))?.message).toBe('Baseline (A) ends before it starts.')
  })

  it('names a five-digit year before a reversed window', () => {
    expect(compareBlocker(dates({ aFrom: '2026-12-05', bTo: '20266-12-04' }))?.message).toBe(
      'Compare to (B) end date needs a four-digit year.',
    )
  })
})
