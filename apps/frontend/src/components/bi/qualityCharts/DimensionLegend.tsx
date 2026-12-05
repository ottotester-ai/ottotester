/**
 * On-screen meaning for audit dimensions. Three small
 * presentational pieces, all reading the single
 * `dimensionDefinitions` map so the copy, the validation/verification
 * tag, and the weight can't drift between surfaces:
 *
 *   - `DimensionLegend` — the compact list rendered under each quality
 *     radar (and on the per-run drill-down card). One row per
 *     dimension: label, a validation/verification tag, the weight, an
 *     optional score, and an info icon that reveals the plain-language
 *     description on hover.
 *   - `DimensionHeader` — a column header for the drill-down quality
 *     report tables: the label plus the same info icon.
 *   - `DimensionInfoIcon` / `VVBadge` — the shared atoms both reuse.
 *
 * The hover affordance is the existing `Tooltip` primitive (the same
 * one the chart-title `(i)` icons use), so keyboard focus + ARIA wiring
 * come for free. The radars are ECharts canvas, where a reliable
 * per-axis-label hover isn't available — hence the adjacent legend
 * rather than a tooltip on the axis text itself.
 */
import { Info } from 'lucide-react'
import { Tooltip } from '@/components/ui'
import { cn } from '@/lib/utils'
import { getDimensionDefinition, type DimensionDefinition } from './dimensionDefinitions'

/** Small validation/verification tag. Validation (is it testing the
 * right thing?) reads as the load-bearing premise, so it gets the
 * accent treatment; verification (is it built well?) is the neutral
 * majority. */
export function VVBadge({ kind }: { kind: DimensionDefinition['kind'] }) {
  const isValidation = kind === 'validation'
  return (
    <span
      className={cn(
        'inline-block rounded px-1 py-px text-[9px] font-semibold uppercase tracking-wide',
        isValidation ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground',
      )}
    >
      {isValidation ? 'Validation' : 'Verification'}
    </span>
  )
}

/** The hover content for one dimension: plain description + the
 * validation/verification framing + the weight, spelled out as "% of
 * the score" so the number is self-explaining. */
function dimensionTooltipContent(def: DimensionDefinition) {
  return (
    <div className="space-y-1">
      <div className="font-medium">{def.label}</div>
      <div>{def.plainDescription}</div>
      <div className="text-muted-foreground">
        {def.kind === 'validation' ? 'Validation' : 'Verification'} check · {def.weight}% of the score
      </div>
    </div>
  )
}

/** The `(i)` icon that reveals a dimension's meaning on hover. Renders
 * nothing for an unknown id (defensive — a dimension shown in the UI
 * but missing from the map just gets no icon rather than a crash). */
export function DimensionInfoIcon({ id, align = 'center' }: { id: string; align?: 'center' | 'start' | 'end' }) {
  const def = getDimensionDefinition(id)
  if (!def) return null
  return (
    <Tooltip content={dimensionTooltipContent(def)} triggerLabel={`What ${def.label} means`} align={align}>
      <Info aria-hidden="true" className="h-3 w-3 text-muted-foreground/70 cursor-help" />
    </Tooltip>
  )
}

/** A quality-report column header: the dimension's label plus the info
 * icon, whose tooltip carries the meaning and weight. The label comes
 * from the shared definitions, never from the caller: a shorter header
 * name would be a second name for the same dimension to keep plain. A
 * long label wraps. `align="end"` so the popover opens inward from a
 * header that may sit near the right edge of a wide table. */
export function DimensionHeader({ id }: { id: string }) {
  const def = getDimensionDefinition(id)
  return (
    <span className="inline-flex items-center gap-1">
      {def?.label ?? id}
      <DimensionInfoIcon id={id} align="end" />
    </span>
  )
}

interface DimensionLegendProps {
  /** Dimension ids to list, in display order. */
  dimensionIds: readonly string[]
  /** Optional per-dimension score (0–4), keyed by id. When provided,
   * each row shows the value (or "N/A" for null) — used by the per-run
   * drill-down card. Omitted on the cross-run radars, which have no
   * single value to show. */
  values?: Record<string, number | null | undefined>
  /** Optional dot color matching the card/radar accent. */
  accent?: string
  /** Which way the info popovers open. Default `end` (opens leftward) —
   * safe when the card sits at the right of its container. A card near
   * the LEFT edge of a clipped container (e.g. the leftmost card in the
   * run drill-down's right-side drawer) must pass `start` so the popover
   * opens rightward and isn't cut off on the left. The primitive has no
   * auto-flip, so the caller picks the safe side. */
  align?: 'start' | 'center' | 'end'
}

/** The dimension legend rendered under a radar. Each row makes the
 * label, validation/verification tag, and weight visible at a glance;
 * the plain-language description is one hover away on the info icon. */
export function DimensionLegend({ dimensionIds, values, accent, align = 'end' }: DimensionLegendProps) {
  const ids = dimensionIds.filter(id => getDimensionDefinition(id))
  if (ids.length === 0) return null
  return (
    <ul className="mt-2 space-y-1 text-xs">
      {ids.map(id => {
        const def = getDimensionDefinition(id)!
        const value = values?.[id]
        return (
          <li key={id} className="flex items-center gap-2">
            {accent && (
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: accent }}
              />
            )}
            <span className="truncate">{def.label}</span>
            <VVBadge kind={def.kind} />
            <span className="text-muted-foreground tabular-nums">{def.weight}%</span>
            {values && (
              <span className="ml-auto font-mono tabular-nums">
                {typeof value === 'number' ? value.toFixed(1) : 'N/A'}
              </span>
            )}
            <span className={cn('flex items-center', !values && 'ml-auto')}>
              <DimensionInfoIcon id={id} align={align} />
            </span>
          </li>
        )
      })}
    </ul>
  )
}
