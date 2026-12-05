/**
 * cronResolver tests.
 *
 * Two concerns pinned here:
 *   1. Basic next-fire math — sanity that the wrapper around `cron`'s
 *      `CronTime.getNextDateFrom` works as advertised.
 *   2. DST correctness — one spring-forward and one fall-back day in
 *      America/New_York. The exact next-fire after the discontinuity
 *      depends on Luxon's IANA tables; the test pins that the result
 *      is consistent with "the same hour shows up at the right
 *      UTC instant on the new side of the transition" so we know
 *      we haven't disabled timezone handling.
 *
 *   3. Error mapping — bad cron → `InvalidCronError`; bad timezone →
 *      `InvalidTimezoneError`.
 */
import { describe, it, expect } from 'vitest'
import {
  resolveNextRunAt,
  validateCron,
  InvalidCronError,
  InvalidTimezoneError,
} from '../cronResolver.js'

describe('resolveNextRunAt — basic math', () => {
  it('returns the next on-the-hour for `0 * * * *`', () => {
    // 2026-06-09 11:23:00 UTC → next on-the-hour is 12:00:00 UTC.
    const from = new Date('2026-06-09T11:23:00.000Z')
    const next = resolveNextRunAt('0 * * * *', 'UTC', from)
    expect(next.toISOString()).toBe('2026-06-09T12:00:00.000Z')
  })

  it('returns the next every-6h fire for `0 */6 * * *`', () => {
    // From 11:23:00 UTC the next is 12:00:00 UTC (next multiple of 6).
    const from = new Date('2026-06-09T11:23:00.000Z')
    const next = resolveNextRunAt('0 */6 * * *', 'UTC', from)
    expect(next.toISOString()).toBe('2026-06-09T12:00:00.000Z')
  })

  it('handles "daily at 02:00 America/New_York" — produces a UTC instant', () => {
    // In summer (EDT, UTC-4), 02:00 EDT = 06:00 UTC.
    // The cron expression `0 2 * * *` interpreted in
    // America/New_York fires at 02:00 EDT every day. Starting from
    // 2026-06-09T10:00:00 UTC (= 06:00 EDT), the next 02:00 EDT is
    // 2026-06-10 02:00 EDT = 2026-06-10T06:00:00 UTC.
    const from = new Date('2026-06-09T10:00:00.000Z')
    const next = resolveNextRunAt('0 2 * * *', 'America/New_York', from)
    expect(next.toISOString()).toBe('2026-06-10T06:00:00.000Z')
  })
})

describe('resolveNextRunAt — DST', () => {
  it('handles a US spring-forward day (March 8 2026)', () => {
    // Spring-forward in America/New_York 2026: 02:00 EST jumps to
    // 03:00 EDT on Sunday March 8, 2026. A cron of "daily at 02:00"
    // never lands at 02:00 EST that day — the hour doesn't exist.
    // The next fire from any moment shortly before the jump should
    // still produce a sensible later UTC instant (Luxon advances to
    // the next valid local 02:00). We pin "the returned UTC instant
    // is strictly after `from`" — the cron lib's exact behavior for
    // a skipped hour is its own concern; what we care about is that
    // the resolver does NOT return a stale or back-in-time instant.
    const from = new Date('2026-03-08T06:00:00.000Z') // 01:00 EST
    const next = resolveNextRunAt('0 2 * * *', 'America/New_York', from)
    expect(next.getTime()).toBeGreaterThan(from.getTime())
    // The next fire MUST be in the spring-forward day or later — the
    // resolver doesn't skip past the discontinuity.
    expect(next.getTime()).toBeLessThan(new Date('2026-03-10T00:00:00.000Z').getTime())
  })

  it('handles a US fall-back day (November 1 2026)', () => {
    // Fall-back in America/New_York 2026: on Sunday November 1, when
    // the clock reaches 02:00 EDT (06:00 UTC) it goes back to 01:00
    // EST, so 01:00 to 01:59 happens twice. The clock never reads
    // 02:00 EDT. The day's only 02:00 is 02:00 EST, 07:00 UTC, and
    // "daily at 02:00" fires then, not during the repeated hour.
    const from = new Date('2026-11-01T04:00:00.000Z') // 00:00 EDT
    const next = resolveNextRunAt('0 2 * * *', 'America/New_York', from)
    expect(next.toISOString()).toBe('2026-11-01T07:00:00.000Z')
  })

  it('after the fall-back, next "daily at 02:00" lands at 02:00 EST', () => {
    // Once EDT ends, "daily at 02:00" interpreted in
    // America/New_York means 02:00 EST. From that day's run at
    // 02:00 EST (07:00 UTC), the next fire is 2026-11-02 02:00 EST =
    // 2026-11-02T07:00:00Z.
    const from = new Date('2026-11-01T07:00:00.000Z') // 02:00 EST
    const next = resolveNextRunAt('0 2 * * *', 'America/New_York', from)
    expect(next.toISOString()).toBe('2026-11-02T07:00:00.000Z')
  })

  it('advances cadence monotonically across multiple ticks (no back-in-time)', () => {
    // Compute three consecutive `nextRunAt`s with the runner's
    // pattern (`from = previousCompletedAt`) and assert strict
    // monotonicity. The math is dominated by the "every hour" cron
    // here — the DST property pins that even crossing a transition
    // the cadence advances.
    let cursor = new Date('2026-03-08T05:00:00.000Z')
    const fires: Date[] = []
    for (let i = 0; i < 5; i++) {
      cursor = resolveNextRunAt('0 * * * *', 'America/New_York', cursor)
      fires.push(cursor)
    }
    for (let i = 1; i < fires.length; i++) {
      expect(fires[i].getTime()).toBeGreaterThan(fires[i - 1].getTime())
    }
  })
})

describe('resolveNextRunAt — error mapping', () => {
  it('throws InvalidCronError on a malformed cron string', () => {
    expect(() =>
      resolveNextRunAt('not-a-cron', 'UTC', new Date()),
    ).toThrow(InvalidCronError)
  })

  it('throws InvalidTimezoneError on an unrecognized IANA zone', () => {
    expect(() =>
      resolveNextRunAt('0 * * * *', 'Not/A_Real_Zone', new Date()),
    ).toThrow(InvalidTimezoneError)
  })
})

describe('validateCron', () => {
  it('accepts a valid 5-field expression', () => {
    expect(validateCron('0 */6 * * *')).toEqual({ valid: true })
  })

  it('rejects a malformed expression with an error message', () => {
    const result = validateCron('not-a-cron')
    expect(result.valid).toBe(false)
    expect(result.error).toBeTruthy()
  })
})
