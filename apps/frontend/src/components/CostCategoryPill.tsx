/**
 * Relative cost-category pill — Free / Low / Medium / High /
 * Premium, or "—" for an unpriced model. Shared by the Pricing table and the assignment
 * picker (both the selected-model chip AND each dropdown option) so the styling
 * matches everywhere.
 *
 * NEVER shows a dollar figure: the category is a relative cost signal, not a
 * price. It is drawn as $ signs, one for Low up to four for Premium, the scale
 * people know from elsewhere. The maintainer chose this on 2026-11-10 over the
 * earlier credits glyph (✦), which was picked so the label would not read as
 * "billed in dollars" on a credits product; the familiar scale won. The signs
 * show alone. The word is the hover text and what a screen reader reads (the
 * signs are `aria-hidden`).
 *
 * **Free has no $ at all**: it is a model at $0 for input and output, not a
 * step on the relative scale, so it shows the word, as on OttoCloud's catalog.
 */
import type { ModelPricingRow } from '@/lib/api'

type CostCategory = NonNullable<ModelPricingRow['costCategory']>

/** Cheapest → priciest. Load-bearing order — mirrors the server's
 * `COST_CATEGORIES` (no shared package) and drives the table sort. */
export const COST_CATEGORY_ORDER: readonly CostCategory[] = ['free', 'low', 'medium', 'high', 'premium']

/** Exported so an interactive control can wear the same words as the pill.
 * A control that restated them would drift the moment one side was
 * reworded, and the whole point of the category is that "Premium" means one
 * thing everywhere the operator sees it. */
export const COST_CATEGORY_LABEL: Record<CostCategory, string> = {
  free: 'Free',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  premium: 'Premium',
}

/** Exported alongside the labels, for the same reason. Selected state
 * on the cost toggles IS this pill's color — that is what tells the operator
 * the toggle and the column are talking about the same thing. */
export const COST_CATEGORY_STYLE: Record<CostCategory, string> = {
  free: 'bg-teal-100 text-teal-800',
  low: 'bg-green-100 text-green-800',
  medium: 'bg-amber-100 text-amber-800',
  high: 'bg-orange-100 text-orange-800',
  premium: 'bg-indigo-100 text-indigo-800',
}

/** How many $ signs each category shows. Free shows none. */
const SIGNS: Record<CostCategory, number> = { free: 0, low: 1, medium: 2, high: 3, premium: 4 }

/**
 * A category as the operator sees it: Free as its word, a paid level as its $
 * signs with the word kept for screen readers only. The one place that rule
 * lives, so the pill and the cost toggles can never show a band differently.
 */
export function CostCategoryText({ category }: { category: CostCategory }) {
  if (category === 'free') return <span>{COST_CATEGORY_LABEL[category]}</span>
  return (
    <>
      {/* Word in its own text node so the label is findable on its own. */}
      <span className="sr-only">{COST_CATEGORY_LABEL[category]}</span>
      <span aria-hidden="true" className="leading-none tracking-tight">{'$'.repeat(SIGNS[category])}</span>
    </>
  )
}

/** Sort index for a category; an absent (unpriced) category sorts LAST. */
export function costCategoryRank(category?: CostCategory): number {
  return category ? COST_CATEGORY_ORDER.indexOf(category) : COST_CATEGORY_ORDER.length
}

/**
 * @param category the model's cost category, or undefined (unpriced) → "—".
 */
export function CostCategoryPill({ category }: { category?: CostCategory }) {
  if (!category) return <span className="text-muted-foreground">—</span>
  return (
    <span
      title={category === 'free' ? 'Free: no charge for input or output' : `Relative cost — ${COST_CATEGORY_LABEL[category]}`}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${COST_CATEGORY_STYLE[category]}`}
    >
      <CostCategoryText category={category} />
    </span>
  )
}
