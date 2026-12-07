/**
 * Shared presentational pieces for the Plan / Test quality detail
 * reports. The two reports are ~90% identical, so the badge,
 * the 0-4 dimension cell, the scope breadcrumb, the evidence list and
 * the model / score-band facets all live here and both report
 * wrappers consume them.
 *
 * Score bands: the backend stamps each row with its `band` (the
 * single source of the 85/70/50 cut points). This module only maps a
 * band to a color — presentation, no thresholds.
 */
import { Fragment } from 'react'
import { Select } from '@/components/ui'
import type { ScoreBand, ReportScope } from '@/lib/api'
import { formatDuration } from '@/lib/utils'

const BAND_CLASSES: Record<ScoreBand, string> = {
  excellent: 'bg-green-100 text-green-700',
  good: 'bg-lime-100 text-lime-700',
  fair: 'bg-amber-100 text-amber-700',
  poor: 'bg-red-100 text-red-700',
}

const BAND_LABEL: Record<ScoreBand, string> = {
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  poor: 'Poor',
}

/** Composite-score badge — colored pill carrying the 0-100 score and
 * its band label. Used for both TQI and PQI. */
export function ScoreBadge({ score, band }: { score: number; band: ScoreBand }) {
  return (
    <span
      className={`inline-flex items-baseline gap-1 rounded-full px-2 py-0.5 text-xs font-bold ${BAND_CLASSES[band]}`}
    >
      {score}
      <span className="text-[9px] font-semibold uppercase tracking-wide">{BAND_LABEL[band]}</span>
    </span>
  )
}

/** A single 0-4 rubric score, colored by value. `null` renders as a
 * muted "N/A" (a zero-test plan row, or a dimension genuinely absent). */
export function DimensionCell({ value }: { value: number | null }) {
  if (value === null || value === undefined) {
    return (
      <span className="inline-flex h-5 w-8 items-center justify-center rounded bg-muted text-[10px] font-semibold text-muted-foreground">
        N/A
      </span>
    )
  }
  const cls =
    value >= 4
      ? 'bg-green-100 text-green-700'
      : value === 3
        ? 'bg-lime-100 text-lime-700'
        : value === 2
          ? 'bg-amber-100 text-amber-700'
          : 'bg-red-100 text-red-700'
  return (
    <span
      className={`inline-flex h-5 w-8 items-center justify-center rounded text-xs font-bold tabular-nums ${cls}`}
    >
      {value}
    </span>
  )
}

/** Org › Workspace › Application › Variant breadcrumb. Null names
 * (deleted entities) render as a dash. */
export function ScopeBreadcrumb({ scope }: { scope: ReportScope }) {
  const parts = [scope.orgName, scope.workspaceName, scope.applicationName, scope.variantName].map(
    p => p ?? '—',
  )
  return <span className="text-xs text-muted-foreground">{parts.join(' › ')}</span>
}

/** Thousands-separated integer, or a dash when absent. */
export function formatCount(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : n.toLocaleString()
}

/** How long an artifact took to produce, or a dash when it was never
 * measured. Reuses the app-wide `formatDuration` so a time in a
 * report reads the same as a time anywhere else; the only thing added
 * here is the not-measured dash, matching `formatCount` above.
 *
 * A dash, never "0ms": a row predating duration capture has no value, and
 * showing zero would read as instantaneous. */
export function formatArtifactDuration(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? '—' : formatDuration(ms)
}

/** A derived efficiency figure (quality-per-$ / per-1M-tokens), or a
 * dash when it could not be computed (unpriced model, no tokens). */
export function formatEfficiency(n: number | null | undefined): string {
  return n === null || n === undefined
    ? '—'
    : n.toLocaleString(undefined, { maximumFractionDigits: 1 })
}

/** A cost in cents → "$0.0123", or a dash when there is none.
 *
 * Once said "estimated", which stopped being true when costs began
 * taking the seller's own figure. Whether a given number was billed or
 * worked out is a separate answer, rendered by {@link CostSourceNote}. */
export function formatCostCents(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? '—' : `$${(cents / 100).toFixed(4)}`
}

/** Where a cost figure came from.
 *
 * Four states, and the fourth is silence. `undefined` means the row was
 * written before we recorded this, which is NOT the same as `estimated`:
 * a backfill would have to invent an answer, so nothing is shown instead.
 *
 * Deliberately quiet. It reuses the treatment the cost table already uses
 * for its "÷ N" divisor hint — same size, same color, same position under
 * the number — because this qualifies a figure rather than competing with
 * it. The `title` carries the fuller sentence for anyone who wants it. */
export function CostSourceNote({
  source,
}: {
  source?: 'reported' | 'estimated' | 'mixed'
}) {
  if (!source) return null
  const { label, title } =
    source === 'reported'
      ? { label: 'as billed', title: 'The figure the AI supplier charged us.' }
      : source === 'estimated'
        ? { label: 'estimated', title: "Worked out from the supplier's published rates." }
        : {
            label: 'part billed',
            title: 'Some models billed us directly; the rest was worked out from published rates.',
          }
  return (
    <div className="text-[10px] text-muted-foreground" title={title}>
      {label}
    </div>
  )
}

/** A labeled evidence section — one heading over a list of
 * label/value pairs. Both reports render their evidence as one or
 * more of these inside the expanded row. */
export function EvidenceSection({
  heading,
  note,
  items,
}: {
  heading: string
  /** One line between the heading and the items, such as why a pass has
   * no scores. */
  note?: string
  items: ReadonlyArray<{ label: string; value: string }>
}) {
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {heading}
      </h4>
      {note && <p className="mb-1.5 text-xs text-muted-foreground">{note}</p>}
      {items.length > 0 && (
        <dl className="grid grid-cols-[170px_1fr] gap-x-3 gap-y-1">
          {items.map((it, i) => (
            <Fragment key={i}>
              <dt className="text-xs text-muted-foreground">{it.label}</dt>
              <dd className="text-xs whitespace-pre-wrap break-words">{it.value || '—'}</dd>
            </Fragment>
          ))}
        </dl>
      )}
    </div>
  )
}

/** Score-band facet — a client-side filter on the loaded rows.
 *
 * Model filtering is NOT here: the single Model control lives in the top
 * FilterBar and is applied server-side (the report is fetched already
 * narrowed to the selected model), so a second per-table Model dropdown
 * was removed. Score band stays client-side because the row
 * already carries its band. */
export function ReportFacets({
  band,
  onBandChange,
}: {
  band: string
  onBandChange: (next: string) => void
}) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground">Score band</label>
        <Select
          aria-label="Score band"
          value={band}
          onChange={v => onBandChange(v)}
          options={[
            { value: '', label: 'All scores' },
            { value: 'excellent', label: 'Excellent (85–100)' },
            { value: 'good', label: 'Good (70–84)' },
            { value: 'fair', label: 'Fair (50–69)' },
            { value: 'poor', label: 'Poor (0–49)' },
          ]}
        />
      </div>
    </div>
  )
}
