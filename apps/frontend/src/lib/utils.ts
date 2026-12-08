import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** "A", "A and B", "A, B and C": a list of names as a sentence says it.
 * Shared with the server, which joins names in its block reasons. */
export { listInWords } from '@ottotester/shared-types'

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  return `${minutes}m ${remainingSeconds}s`
}

export function formatRelativeTime(date: Date, tz: string): string {
  const now = new Date()
  const diffMs = now.getTime() - new Date(date).getTime()
  // Support future timestamps too ("in 3d"). The legacy
  // helper bucketed every sub-minute |diff| as "just now"; we preserve
  // that for clock-skew tolerance (a few seconds in either direction
  // reads identically). For larger future diffs, mirror the past
  // bucketing with "in <N><unit>".
  const absSeconds = Math.floor(Math.abs(diffMs) / 1000)
  const absMinutes = Math.floor(absSeconds / 60)
  const absHours = Math.floor(absMinutes / 60)
  const absDays = Math.floor(absHours / 24)
  const future = diffMs < 0

  if (absSeconds < 60) return 'just now'
  const fmt = (n: number, unit: 'm' | 'h' | 'd') =>
    future ? `in ${n}${unit}` : `${n}${unit} ago`
  if (absMinutes < 60) return fmt(absMinutes, 'm')
  if (absHours < 24) return fmt(absHours, 'h')
  if (absDays < 7) return fmt(absDays, 'd')

  // Past a week, the calendar date in the viewer's zone. The browser's
  // zone would put an evening event on a different day here than on
  // every other screen for a viewer whose profile names another zone.
  return formatDate(date, tz)
}

/**
 * Date / time / date-time formatters that honor an explicit IANA
 * timezone. Pair with `useUserTimezone()` to render
 * timestamps in the signed-in user's profile timezone instead of the
 * browser's local one.
 *
 * Each helper:
 *   - Accepts the same input shapes the existing `new Date(...)`
 *     call sites pass (Date, ISO string, epoch millis).
 *   - Defaults to the browser's locale (matches the existing
 *     `.toLocale*String()` call sites — passing 'en-US' would visually
 *     change formatting for non-US users and that's not the bug we're
 *     fixing here).
 *   - Returns an em-dash for nullish input and the raw string form
 *     for unparseable input — same defensive pattern as the audit
 *     log's `formatTsSafe`.
 *
 * The `tz` parameter is required, not optional, by design: an
 * accidentally-omitted timezone would silently revert to browser-local
 * rendering — defeating the whole point of the migration. Callers
 * either pass `useUserTimezone()` (the common case) or an explicit
 * zone they want (e.g. `'UTC'` for "consistent across viewers"
 * surfaces like the analytics drill-down's time axis).
 */
export function formatDate(
  date: Date | string | number | null | undefined,
  tz: string,
): string {
  const d = toDateOrNull(date)
  if (d === null) return '—'
  if (Number.isNaN(d.getTime())) return String(date)
  return d.toLocaleDateString(undefined, { timeZone: tz })
}

export function formatTime(
  date: Date | string | number | null | undefined,
  tz: string,
): string {
  const d = toDateOrNull(date)
  if (d === null) return '—'
  if (Number.isNaN(d.getTime())) return String(date)
  return d.toLocaleTimeString(undefined, { timeZone: tz })
}

/**
 * Date + time together, in the operator's preferred IANA zone — the
 * tz-aware analogue of a bare `new Date(x).toLocaleString()` call.
 *
 * Frontend sweep — most of the migrated call sites previously
 * rendered both date and time via `toLocaleString()` (browser-local).
 * Composing `formatDate(d, tz) + ' ' + formatTime(d, tz)` at every call
 * site would read noisily; a single helper keeps the call shape
 * one-line and the intent ("show this stamp in the user's tz") obvious.
 *
 * Uses the locale's natural date-time concatenation (the same
 * `toLocaleString` engine, just with `timeZone` pinned). The returned
 * string is identical in shape to what the bare call produced — only
 * the zone changes.
 *
 * Convention reminder (see `formatDateTime` below):
 *   - Forensic surfaces (audit, scheduled run views, run-report
 *     headers, deploy timestamps) use `formatDateTime(d, 'absolute', tz)`,
 *     which names the zone so two readers in different zones can still
 *     line the times up.
 *   - Relative / live surfaces (run lists, activity log recency) use
 *     `formatRelativeTime` / `formatDateTime(d, 'relative', tz)`.
 *   - Everything else — operator-personalization layer where "what's
 *     my local time for this event?" is the right question — uses this
 *     helper (or `formatDate` / `formatTime` directly).
 *   - A value that is a calendar day rather than a moment (a billing
 *     period boundary stored as UTC midnight) passes `'UTC'`, so it
 *     names the day it means in every zone.
 */
export function formatLocalDateTime(
  date: Date | string | number | null | undefined,
  tz: string,
): string {
  const d = toDateOrNull(date)
  if (d === null) return '—'
  if (Number.isNaN(d.getTime())) return String(date)
  return d.toLocaleString(undefined, { timeZone: tz })
}

/**
 * Convention-driven timestamp formatter.
 *
 * Modes:
 *   - `'relative'` — "just now", "5m ago", "2h ago", "3d ago". Used
 *     for **recent / live** surfaces — run lists, activity log,
 *     dashboard recency. "When did this happen?" is the operator's
 *     question; the answer is friendlier in relative terms anchored
 *     to "now".
 *   - `'absolute'` — "2026-06-06 04:34 PST". Used for **forensic /
 *     scheduling / archival** surfaces — audit log, scheduled run
 *     views, run-report headers. The operator may be cross-referencing
 *     across timezones (support tickets, deploy schedules, audit reads).
 *     These surfaces were pinned to UTC so every reader saw the same
 *     string; they now show the reader's zone and name it, which keeps
 *     the stamp unambiguous without making one page mix two zones. A
 *     reader whose profile says UTC still sees "… UTC". 24-hour clock
 *     by design — a 12h preference setting is deferred.
 *   - `'short'` — "Jun 6 12:34" (year omitted for current-year dates).
 *     Used for **table cells with limited width** where precision
 *     matters less than fit. No zone name.
 *
 * Every mode takes the viewer's IANA zone, normally `useUserTimezone()`.
 * It is required for the same reason as on `formatDate`: a forgotten
 * zone would silently fall back to the browser's.
 *
 * Why a single helper rather than three exports: callers pick the mode
 * by intent, and the mode signature lets a reviewer trace "is this
 * call site choosing the right convention?" by reading the second arg
 * at the call site instead of cross-referencing imports.
 */
export type FormatDateTimeMode = 'relative' | 'absolute' | 'short'

export function formatDateTime(
  date: Date | string | number | null | undefined,
  mode: FormatDateTimeMode,
  tz: string,
): string {
  const d = toDateOrNull(date)
  if (d === null) return '—'
  if (Number.isNaN(d.getTime())) return String(date)

  if (mode === 'relative') return formatRelativeTime(d, tz)
  if (mode === 'absolute') return formatAbsolute(d, tz)
  return formatShort(d, tz)
}

/** "14:05 PST": a 24-hour clock time in `tz`, followed by the zone's
 * short name. Pairs with the `'absolute'` mode for sentences that say
 * the day in words ("today at 14:05 PST"). */
export function formatZonedTime(
  date: Date | string | number | null | undefined,
  tz: string,
): string {
  const d = toDateOrNull(date)
  if (d === null) return '—'
  if (Number.isNaN(d.getTime())) return String(date)
  const p = zonedParts(d, tz)
  return `${pad2(p.hour)}:${pad2(p.minute)} ${p.zone}`
}

/** The calendar day an instant falls on in `tz`, as "YYYY-MM-DD".
 * Two instants share a day in `tz` exactly when these match, which is
 * what "today" and "yesterday" have to mean for a viewer whose profile
 * zone differs from the browser's. Also the value a date input wants. */
export function calendarDateInZone(date: Date | string | number, tz: string): string {
  const p = zonedParts(date instanceof Date ? date : new Date(date), tz)
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}`
}

/** "2026-06-06 04:34 PST" — the instant's wall-clock fields in `tz`,
 * then the zone's short name. */
function formatAbsolute(d: Date, tz: string): string {
  const p = zonedParts(d, tz)
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)} ${p.zone}`
}

/** "Jun 6 12:34" (current year) or "Jun 6 2025 12:34" (other years),
 * in `tz`. "Current year" is the year in `tz` too, so an instant just
 * past New Year's in one zone isn't read as last year in another. */
function formatShort(d: Date, tz: string): string {
  const sameYear = zonedParts(d, tz).year === zonedParts(new Date(), tz).year
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: sameYear ? undefined : 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: tz,
  })
}

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** "PST", "UTC", or an offset like "GMT+1" for a zone US English
   * has no short name for. */
  zone: string
}

/** An instant's wall-clock fields in `tz`. Read by part type from
 * `formatToParts`, so the result doesn't depend on how a host orders or
 * punctuates a formatted string. `en-US` only picks the zone name's
 * language; the numbers are the same in every locale. `h23` keeps
 * midnight at "00", where some engines would print "24". */
function zonedParts(d: Date, tz: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(d)
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(p => p.type === type)?.value ?? ''
  return {
    year: Number(part('year')),
    month: Number(part('month')),
    day: Number(part('day')),
    hour: Number(part('hour')),
    minute: Number(part('minute')),
    zone: part('timeZoneName'),
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function toDateOrNull(
  date: Date | string | number | null | undefined,
): Date | null {
  if (date === null || date === undefined) return null
  // Empty string maps to nullish, not "Invalid Date" — matches the
  // defensive contract the audit log's original `formatTsSafe` carried.
  if (typeof date === 'string' && date.trim() === '') return null
  if (date instanceof Date) return date
  return new Date(date)
}

export function getEnvironmentColor(status: string): string {
  switch (status) {
    case 'production':
      return 'text-green-500'
    case 'staging':
      return 'text-yellow-500'
    case 'development':
      return 'text-blue-500'
    default:
      return 'text-purple-500'
  }
}

export function getEnvironmentBgColor(status: string): string {
  switch (status) {
    case 'production':
      return 'bg-green-500/10 text-green-600 dark:text-green-400'
    case 'staging':
      return 'bg-yellow-500/10 text-yellow-600 dark:text-yellow-400'
    case 'development':
      return 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
    default:
      return 'bg-purple-500/10 text-purple-600 dark:text-purple-400'
  }
}

export function getStatusColor(status: string): string {
  switch (status) {
    case 'passed':
      return 'text-success'
    case 'failed':
      return 'text-destructive'
    case 'running':
      return 'text-primary'
    case 'skipped':
      return 'text-muted-foreground'
    default:
      return 'text-muted-foreground'
  }
}

/** True for an http or https address, the only kinds drawn as a clickable
 * link. Server data is generally trusted, but this keeps a buggy producer
 * from putting a `javascript:` or `data:` address on the screen as a link.
 * One check for every screen that links to an address it was given. */
export function isWebAddress(href: string): boolean {
  try {
    const url = new URL(href, window.location.href)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

/** A ref that scrolls its element into view once it's on the page, as
 * little as needed. Where there's no layout to scroll (a test's page), it
 * does nothing. */
export function scrollIntoViewOnMount(el: HTMLElement | null): void {
  el?.scrollIntoView?.({ block: 'nearest' })
}
