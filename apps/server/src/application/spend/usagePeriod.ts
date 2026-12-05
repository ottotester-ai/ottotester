/**
 * Usage-period helpers for the billing subsystem.
 *
 * A *usage period* is a `YYYY-MM` calendar month — the key the
 * `OrgUsage` counter doc is bucketed by. Period-keyed accounting
 * means a new month resolves to a fresh `(orgId, period)` doc that
 * starts at zero, so rollover needs no reset job.
 *
 * The period is derived in **UTC**. Calendar-month boundaries are a
 * fixed, operator-meaningful unit; deriving them in UTC keeps the
 * boundary deterministic regardless of server timezone, and makes a
 * run's period agree across hosts. (A later change may re-anchor the
 * period to the real subscription billing cycle — until then, the
 * UTC calendar month is the unit.)
 */

/** Format a `Date` as its `YYYY-MM` usage period (UTC). */
export function periodForDate(date: Date): string {
  const year = date.getUTCFullYear()
  // getUTCMonth() is 0-based; +1 then zero-pad to two digits.
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

/** The usage period for "now" — the current UTC calendar month. */
export function currentPeriod(): string {
  return periodForDate(new Date())
}

/** Inclusive-start / exclusive-end UTC `Date` bounds for a `YYYY-MM`
 * period. Used by the recompute action to window `RunMetrics` to the
 * period: a run belongs to the period when its `completedAt` is in
 * `[start, end)`.
 *
 * Throws on a malformed period string — a recompute against a
 * garbage period is a caller bug, not something to silently treat as
 * an empty window. */
export function periodBounds(period: string): { start: Date; end: Date } {
  const match = /^(\d{4})-(\d{2})$/.exec(period)
  if (!match) {
    throw new Error(`Invalid usage period "${period}" — expected YYYY-MM`)
  }
  const year = Number(match[1])
  const month = Number(match[2]) // 1-based
  if (month < 1 || month > 12) {
    throw new Error(`Invalid usage period "${period}" — month out of range`)
  }
  // Date.UTC handles the December → next-January rollover when month
  // is 12 (passing monthIndex 12 yields January of year+1).
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0))
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0))
  return { start, end }
}

/** True when `period` is a syntactically valid `YYYY-MM` string with
 * an in-range month. A defensive guard for the recompute route's
 * path param. */
export function isValidPeriod(period: string): boolean {
  const match = /^(\d{4})-(\d{2})$/.exec(period)
  if (!match) return false
  const month = Number(match[2])
  return month >= 1 && month <= 12
}
