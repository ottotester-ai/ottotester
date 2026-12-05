/**
 * lib/utils — formatter tests.
 *
 * The first version added `formatDate` / `formatTime` / `formatDateTime`
 * with an explicit IANA-tz parameter. A later change reshaped
 * `formatDateTime` into a **mode-driven** helper, and another gave every mode
 * the viewer's zone:
 *
 *   formatDateTime(value, 'relative' | 'absolute' | 'short', tz)
 *
 * Tests below pin:
 *   - mode-routing — each mode produces output in the right family
 *   - `'absolute'` is in the given zone and names it
 *   - boundary behavior — just-now, hour boundary, day boundary,
 *     future dates
 *   - defensive contract — em-dash for nullish, raw string for
 *     unparseable
 *
 * The tz-aware `formatDate` / `formatTime` tests at the bottom are
 * unchanged from the first timezone-aware version.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  calendarDateInZone,
  formatDate,
  formatDateTime,
  formatDuration,
  formatLocalDateTime,
  formatRelativeTime,
  formatTime,
  formatZonedTime,
  listInWords,
} from '../utils'

// 2026-05-27T17:34:12.000Z — an unambiguous instant we can format
// from multiple timezones to verify the tz parameter takes effect.
const INSTANT = new Date('2026-05-27T17:34:12.000Z')

describe('listInWords', () => {
  it('joins names the way a sentence would', () => {
    expect(listInWords([])).toBe('')
    expect(listInWords(['A'])).toBe('A')
    expect(listInWords(['A', 'B'])).toBe('A and B')
    expect(listInWords(['A', 'B', 'C'])).toBe('A, B and C')
  })
})

describe('formatDuration', () => {
  it('renders sub-second values as ms', () => {
    expect(formatDuration(450)).toBe('450ms')
  })
  it('renders sub-minute values as seconds', () => {
    expect(formatDuration(5_000)).toBe('5s')
  })
  it('renders longer values as `Xm Ys`', () => {
    expect(formatDuration(125_000)).toBe('2m 5s')
  })
})

describe('formatDateTime (mode-driven)', () => {
  describe('nullish input', () => {
    for (const v of [null, undefined]) {
      it(`returns em-dash for ${String(v)}`, () => {
        expect(formatDateTime(v, 'relative', 'UTC')).toBe('—')
        expect(formatDateTime(v, 'absolute', 'UTC')).toBe('—')
        expect(formatDateTime(v, 'short', 'UTC')).toBe('—')
      })
    }
    it('returns em-dash for an empty / whitespace-only string', () => {
      expect(formatDateTime('', 'absolute', 'UTC')).toBe('—')
      expect(formatDateTime('   ', 'absolute', 'UTC')).toBe('—')
    })
  })

  describe('unparseable input', () => {
    it('returns the raw string for an unparseable date string', () => {
      expect(formatDateTime('not-a-date', 'relative', 'UTC')).toBe('not-a-date')
      expect(formatDateTime('not-a-date', 'absolute', 'UTC')).toBe('not-a-date')
      expect(formatDateTime('not-a-date', 'short', 'UTC')).toBe('not-a-date')
    })
  })

  describe('mode: absolute', () => {
    it('renders the UTC instant, named, for a viewer whose zone is UTC', () => {
      // 17:34 UTC on 2026-05-27. The output is deterministic — no
      // locale or tz wobble across hosts.
      expect(formatDateTime(INSTANT, 'absolute', 'UTC')).toBe('2026-05-27 17:34 UTC')
    })

    it("renders the viewer's wall clock and names the zone", () => {
      expect(formatDateTime(INSTANT, 'absolute', 'America/Los_Angeles')).toBe('2026-05-27 10:34 PDT')
      // Zones US English has no short name for show the offset instead.
      expect(formatDateTime(INSTANT, 'absolute', 'Europe/Berlin')).toBe('2026-05-27 19:34 GMT+2')
      expect(formatDateTime(INSTANT, 'absolute', 'Asia/Kolkata')).toBe('2026-05-27 23:04 GMT+5:30')
    })

    it('rolls the date with the zone, and keeps midnight at 00', () => {
      // 03:00 UTC on May 28 is 20:00 the evening before in Los Angeles.
      expect(formatDateTime('2026-05-28T03:00:00.000Z', 'absolute', 'America/Los_Angeles')).toBe('2026-05-27 20:00 PDT')
      // 07:00 UTC is midnight in Los Angeles: "00", never "24".
      expect(formatDateTime('2026-05-28T07:00:00.000Z', 'absolute', 'America/Los_Angeles')).toBe('2026-05-28 00:00 PDT')
    })

    it('accepts a Date, ISO string, or epoch ms identically', () => {
      const asDate = formatDateTime(INSTANT, 'absolute', 'UTC')
      const asString = formatDateTime(INSTANT.toISOString(), 'absolute', 'UTC')
      const asMs = formatDateTime(INSTANT.getTime(), 'absolute', 'UTC')
      expect(asString).toBe(asDate)
      expect(asMs).toBe(asDate)
    })

    it('pads single-digit month / day / hour / minute to two characters', () => {
      // 2026-01-02T03:04:05Z — every field is single-digit, exercising
      // the zero-pad on each. Asserts the format invariant.
      const earlyInstant = new Date('2026-01-02T03:04:05.000Z')
      expect(formatDateTime(earlyInstant, 'absolute', 'UTC')).toBe('2026-01-02 03:04 UTC')
    })

    it('renders dates near the day boundary in the given zone, not in browser local', () => {
      // 23:59 UTC on 2026-05-27 — different calendar day in other zones,
      // but a UTC viewer must see 2026-05-27.
      const lateInstant = new Date('2026-05-27T23:59:00.000Z')
      expect(formatDateTime(lateInstant, 'absolute', 'UTC')).toBe('2026-05-27 23:59 UTC')
    })
  })

  describe('mode: relative', () => {
    // Pin "now" so the boundary cases are deterministic. Using
    // 2026-05-27T17:34:12 UTC as the anchor lets us reuse INSTANT
    // semantics — d - now = 0.
    const NOW = new Date('2026-05-27T17:34:12.000Z')

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(NOW)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('renders "just now" for an instant under a minute ago', () => {
      const t = new Date(NOW.getTime() - 30 * 1000)
      expect(formatDateTime(t, 'relative', 'UTC')).toBe('just now')
    })

    it('crosses the minute boundary at exactly 60s', () => {
      const t = new Date(NOW.getTime() - 60 * 1000)
      expect(formatDateTime(t, 'relative', 'UTC')).toBe('1m ago')
    })

    it('crosses the hour boundary at exactly 60m', () => {
      const t = new Date(NOW.getTime() - 60 * 60 * 1000)
      expect(formatDateTime(t, 'relative', 'UTC')).toBe('1h ago')
    })

    it('crosses the day boundary at exactly 24h', () => {
      const t = new Date(NOW.getTime() - 24 * 60 * 60 * 1000)
      expect(formatDateTime(t, 'relative', 'UTC')).toBe('1d ago')
    })

    it('falls back to a localized date string after 7 days', () => {
      const t = new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000)
      const out = formatDateTime(t, 'relative', 'UTC')
      // The exact format is locale-dependent; we just check it's NOT
      // the "Nd ago" shape (which we explicitly outgrew at >7d).
      expect(out).not.toMatch(/^\d+d ago$/)
    })

    it("names the date in the viewer's zone once it falls back", () => {
      // 03:00 UTC on May 10 is still May 9 in Los Angeles.
      const t = new Date('2026-05-10T03:00:00.000Z')
      expect(formatRelativeTime(t, 'America/Los_Angeles')).toBe(formatDate(t, 'America/Los_Angeles'))
      expect(formatRelativeTime(t, 'America/Los_Angeles')).toBe(formatDate('2026-05-09T12:00:00.000Z', 'UTC'))
      expect(formatRelativeTime(t, 'UTC')).toBe(formatDate('2026-05-10T12:00:00.000Z', 'UTC'))
    })

    it('reads sub-minute future diffs as "just now" (clock-skew tolerance)', () => {
      const t = new Date(NOW.getTime() + 5 * 1000)
      expect(formatDateTime(t, 'relative', 'UTC')).toBe('just now')
    })

    it('renders future timestamps in the "in Nm/Nh/Nd" shape', () => {
      // The design lists "in 3 days" as a relative example —
      // matching past-tense bucketing across all three units.
      expect(formatDateTime(new Date(NOW.getTime() + 5 * 60 * 1000), 'relative', 'UTC')).toBe('in 5m')
      expect(formatDateTime(new Date(NOW.getTime() + 2 * 60 * 60 * 1000), 'relative', 'UTC')).toBe('in 2h')
      expect(formatDateTime(new Date(NOW.getTime() + 3 * 24 * 60 * 60 * 1000), 'relative', 'UTC')).toBe('in 3d')
    })

    it('formatRelativeTime export still works for legacy callers', () => {
      // Keep the public API on the underlying helper — some surfaces
      // import it directly (Results.tsx run list, RunDetail header
      // subtitle). The mode-driven entrypoint delegates to it.
      const t = new Date(NOW.getTime() - 5 * 60 * 1000)
      expect(formatRelativeTime(t, 'UTC')).toBe('5m ago')
    })
  })

  describe('mode: short', () => {
    // 'short' is locale-dependent (uses the browser locale for month
    // name + ordering), so we assert on shape rather than exact text.
    it('produces a compact stamp with month / day / time', () => {
      const out = formatDateTime(INSTANT, 'short', 'UTC')
      // Should contain the minute portion of the time.
      expect(out).toContain(':')
      // No "UTC" suffix — that's the absoluteUTC mode.
      expect(out).not.toContain('UTC')
    })

    it('omits the year for current-year dates', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-05-27T00:00:00.000Z'))
      try {
        const sameYear = new Date('2026-03-15T12:00:00.000Z')
        const out = formatDateTime(sameYear, 'short', 'UTC')
        // Current-year dates should NOT include the 4-digit year.
        expect(out).not.toMatch(/2026/)
      } finally {
        vi.useRealTimers()
      }
    })

    it('includes the year for prior-year dates', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-05-27T00:00:00.000Z'))
      try {
        const priorYear = new Date('2025-03-15T12:00:00.000Z')
        const out = formatDateTime(priorYear, 'short', 'UTC')
        expect(out).toMatch(/2025/)
      } finally {
        vi.useRealTimers()
      }
    })

    it("decides the year and the time in the viewer's zone", () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-05-27T00:00:00.000Z'))
      try {
        // 03:00 UTC on Jan 1, 2026 is still Dec 31, 2025 in Los Angeles,
        // so there it is last year and the year shows.
        const newYear = new Date('2026-01-01T03:00:00.000Z')
        expect(formatDateTime(newYear, 'short', 'UTC')).not.toMatch(/2025|2026/)
        expect(formatDateTime(newYear, 'short', 'America/Los_Angeles')).toMatch(/2025/)
        expect(formatDateTime(newYear, 'short', 'America/Los_Angeles')).toContain('19:00')
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('formatZonedTime', () => {
  it('writes a 24-hour time in the zone, then its name', () => {
    expect(formatZonedTime(INSTANT, 'UTC')).toBe('17:34 UTC')
    expect(formatZonedTime(INSTANT, 'America/Los_Angeles')).toBe('10:34 PDT')
  })

  it('returns an em-dash for nullish input and the raw string when unparseable', () => {
    expect(formatZonedTime(null, 'UTC')).toBe('—')
    expect(formatZonedTime('not-a-date', 'UTC')).toBe('not-a-date')
  })
})

describe('calendarDateInZone', () => {
  it('names the day an instant falls on in the zone', () => {
    // 01:00 UTC on Nov 12 is 17:00 on Nov 11 in Los Angeles.
    const t = new Date('2026-11-12T01:00:00.000Z')
    expect(calendarDateInZone(t, 'UTC')).toBe('2026-11-12')
    expect(calendarDateInZone(t, 'America/Los_Angeles')).toBe('2026-11-11')
    expect(calendarDateInZone(t.toISOString(), 'Asia/Tokyo')).toBe('2026-11-12')
  })
})

describe('formatDate / formatTime (tz-aware, unchanged)', () => {
  describe('nullish input', () => {
    for (const v of [null, undefined]) {
      it(`returns em-dash for ${String(v)}`, () => {
        expect(formatDate(v, 'UTC')).toBe('—')
        expect(formatTime(v, 'UTC')).toBe('—')
      })
    }
  })

  describe('unparseable input', () => {
    it('returns the raw string for an unparseable date string', () => {
      expect(formatDate('not-a-date', 'UTC')).toBe('not-a-date')
      expect(formatTime('not-a-date', 'UTC')).toBe('not-a-date')
    })
  })

  describe('honors the tz parameter', () => {
    it('formatTime in UTC vs Asia/Tokyo renders different hours for the same instant', () => {
      // 17:34 UTC = 02:34 the next day in Tokyo (UTC+9). We don't pin
      // hour digits (en-US would show "5:34 PM" not "17:34") — just
      // assert the tz parameter actually changes output. Minutes
      // ("34") are locale-invariant so both renderings contain it,
      // confirming both produced a valid time string.
      const utc = formatTime(INSTANT, 'UTC')
      const tokyo = formatTime(INSTANT, 'Asia/Tokyo')
      expect(utc).not.toBe(tokyo)
      expect(utc).toContain('34')
      expect(tokyo).toContain('34')
    })

    it('formatDate in UTC vs Pacific/Auckland can roll to a different calendar day', () => {
      // 17:34 UTC on 2026-05-27 = 05:34 the NEXT DAY in Auckland (UTC+12)
      const utc = formatDate(INSTANT, 'UTC')
      const auckland = formatDate(INSTANT, 'Pacific/Auckland')
      // Date strings differ — the wall-clock day has advanced in NZ.
      expect(utc).not.toBe(auckland)
    })
  })
})

describe('formatLocalDateTime (tz-aware date + time)', () => {
  describe('nullish input', () => {
    for (const v of [null, undefined]) {
      it(`returns em-dash for ${String(v)}`, () => {
        expect(formatLocalDateTime(v, 'UTC')).toBe('—')
      })
    }
  })

  it('returns em-dash for empty / whitespace-only string', () => {
    expect(formatLocalDateTime('', 'UTC')).toBe('—')
    expect(formatLocalDateTime('   ', 'UTC')).toBe('—')
  })

  it('falls back to the raw string for unparseable input', () => {
    // Defensive parity with formatDate / formatTime / formatDateTime —
    // never throw, never surface "Invalid Date" to the operator.
    expect(formatLocalDateTime('not-a-date', 'UTC')).toBe('not-a-date')
  })

  it('honors the supplied IANA timezone — same instant, different zones, different strings', () => {
    // 17:34 UTC on 2026-05-27 = 02:34 NEXT DAY in Tokyo (UTC+9).
    // We don't pin the locale-dependent format; just assert tz actually
    // changes the output, which is the whole contract.
    const utc = formatLocalDateTime(INSTANT, 'UTC')
    const tokyo = formatLocalDateTime(INSTANT, 'Asia/Tokyo')
    expect(utc).not.toBe(tokyo)
  })

  it('accepts the same input shapes as formatDate / formatTime', () => {
    // Date / ISO string / epoch millis → all parse identically.
    const asDate = formatLocalDateTime(INSTANT, 'UTC')
    const asString = formatLocalDateTime(INSTANT.toISOString(), 'UTC')
    const asMs = formatLocalDateTime(INSTANT.getTime(), 'UTC')
    expect(asDate).toBe(asString)
    expect(asString).toBe(asMs)
  })
})
