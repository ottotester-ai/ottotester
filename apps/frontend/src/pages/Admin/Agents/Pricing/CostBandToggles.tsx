/**
 * The cost band toggles above the model catalog.
 *
 * Five buttons — Free / Low / Medium / High / Premium — that filter the table in
 * one click (Free was added later). Reaching the same thing through the filter builder takes four
 * interactions (open the field picker, choose Cost, choose a value, press Add
 * filter), and nothing on the screen suggested the bands existed even though
 * every row already showed one in its Cost column.
 *
 * **This component owns no filter state.** It is handed the current selection
 * and reports the next one; the page writes it into the same condition list the
 * chips and the filter builder use. That is deliberate — two sources of truth
 * for one filter is how a chip row comes to disagree with the table, and it
 * would make "Clear all" lie.
 *
 * Words, colors and the $ signs are imported from `CostCategoryPill` rather
 * than restated, so a toggle and the Cost column can never describe the same
 * band differently.
 */
import type { ModelPricingRow } from '@/lib/api'
import {
  COST_CATEGORY_ORDER,
  COST_CATEGORY_LABEL,
  COST_CATEGORY_STYLE,
  CostCategoryText,
} from '@/components/CostCategoryPill'
import { ToggleButton, ToggleButtonGroup } from '@/components/ui'

type CostCategory = NonNullable<ModelPricingRow['costCategory']>

export interface CostBandTogglesProps {
  /** Bands currently selected. Empty means no cost condition is active. */
  selected: readonly CostCategory[]
  /** How many models each band would show if it were clicked — see
   * `countBandsExcludingCost` in the page for why that is not a global count. */
  counts: Readonly<Record<CostCategory, number>>
  /** Hands back the full next selection rather than the band that changed, so
   * the caller never has to reproduce the toggle rule to interpret it. */
  onChange: (next: CostCategory[]) => void
}

export function CostBandToggles({ selected, counts, onChange }: CostBandTogglesProps) {
  /**
   * Every selection this component reports is rebuilt from the canonical
   * cheapest→priciest order, so the chip reads "Low or Medium" and never
   * "Medium or Low".
   *
   * Rebuilt on BOTH paths, including removal. Filtering the incoming array
   * would have preserved whatever order it arrived in, and it does not always
   * arrive sorted: the filter builder appends each value as its box is ticked
   * (`[...prev, value]`), so picking Medium before Low hands us
   * `['medium','low']`. Toggling a third band off would then have carried that
   * order straight back out.
   */
  const pick = (bands: readonly string[]) => onChange(COST_CATEGORY_ORDER.filter(b => bands.includes(b)))

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="cost-band-toggles">
      <span id="cost-band-label" className="text-sm">Cost</span>
      <ToggleButtonGroup
        selectionMode="multiple"
        aria-labelledby="cost-band-label"
        value={[...selected]}
        onChange={pick}
        className="flex flex-wrap items-center gap-2"
      >
      {COST_CATEGORY_ORDER.map(band => {
        const on = selected.includes(band)
        const count = counts[band] ?? 0
        // A band that would show nothing is not selectable. Left visible, and
        // grayed rather than removed, so the four-band scale stays legible —
        // a row that changes shape as you filter is harder to read than one
        // with a quiet entry in it.
        const empty = count === 0 && !on
        // "Free-cost models" reads oddly, so Free is just "free models".
        const models = band === 'free' ? 'free models' : `${COST_CATEGORY_LABEL[band].toLowerCase()}-cost models`
        return (
          <ToggleButton
            key={band}
            disabled={empty}
            value={band}
            title={empty ? `No ${models} match the other filters` : `Show only ${models}`}
            className={[
              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors',
              on
                ? `${COST_CATEGORY_STYLE[band]} border-transparent`
                : 'bg-background text-muted-foreground hover:bg-muted',
              empty ? 'opacity-40 cursor-not-allowed' : '',
            ].join(' ')}
          >
            <CostCategoryText category={band} />
            <span className="font-normal tabular-nums opacity-75">{count}</span>
          </ToggleButton>
        )
      })}
      </ToggleButtonGroup>
    </div>
  )
}
