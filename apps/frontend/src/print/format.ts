/**
 * Shared formatters for the print layouts.
 *
 * Both formatters are pinned to `en-US` so the same snapshot re-renders
 * identically across environments — PDFs are stable / archivable
 * artifacts, and locale-default formatting would drift month names,
 * ordering, and separators.
 *
 * The zone is not pinned: it comes from the snapshot (`viewModel.timeZone`),
 * so a PDF a reader asks for prints the zone their screens use, and the
 * one emailed when a run finishes prints UTC. Pass `'UTC'` for a snapshot
 * that carries no zone. `fmtDateTime` names the zone after the time, so
 * a reader can always tell which one the PDF used.
 */

const REPORT_LOCALE = 'en-US' as const

export function fmtDate(iso: string, tz: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString(REPORT_LOCALE, {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

export function fmtDateTime(iso: string, tz: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(REPORT_LOCALE, {
    timeZone: tz,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  })
}

/** Run duration in ms → "1m 14s" / "47s" / "—". */
export function fmtDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  return `${minutes}m ${seconds}s`
}
