/**
 * Cost category for the admin model picker.
 *
 * The displayed cost is a **4-level category — Low / Medium / High / Premium —
 * never a dollar figure**, because model selection is heading to end users
 * (any plan) who see AI credits everywhere. Dollars survive only in the staff
 * rate card's editable input/output cells.
 *
 * The category is **derived by rank percentile** over the priced models, ranked
 * by a static blend (`input + 3×output`). It self-maintains (computed each read,
 * no stored per-model bucket) — deliberately NOT a hand-list (that recreated the
 * Otto-Curated "needs a PR" maintenance trap).
 *
 * **The bands are not even.** Low, Medium and High take a third of the catalog
 * each; Premium is the priciest TENTH. Even quartiles made the top band
 * meaningless: it ran from $31 to $1,950 per 1M blended, so a mid-priced model
 * and the most expensive model on the market wore the same label, and an
 * operator avoiding expensive models still faced a quarter of the catalog. At
 * the 90th percentile the cut lands on the flagship tier and nothing below it.
 *
 * Percentiles (RELATIVE), not fixed thresholds — the OPPOSITE of the Frontier
 * call in `curatedModels.ts`. A cost *category* is inherently relative ("cheap
 * relative to what's available") and needs no tuning as the market moves.
 * Frontier used fixed thresholds because "flagship" must be *stable*; a
 * relative cost hint should not be. Trade-off: a model's bucket can shift when
 * the catalog changes even if its own price didn't — fine for a coarse hint.
 *
 * Layer note: lives in `infrastructure/bi/` next to its only consumer — the
 * pricing GET route overlays `costCategory` onto each row, exactly like
 * `collections` (Slice 1.5). Not stored; no schema change.
 *
 * Wire contract: the category ids below travel on `ModelPricingRow.costCategory`
 * and are matched/ordered by the frontend (mirrored by hand — no shared
 * package, same as the facet keys).
 */

/** Ordered cheapest → priciest. Order is load-bearing (drives the band
 * assignment here and the sort/label on the frontend). `free` is not a
 * percentile band: it is a price of $0 for input AND output, set aside before
 * the others are ranked (the same rule as OttoCloud's catalog). */
export const COST_CATEGORIES = ['free', 'low', 'medium', 'high', 'premium'] as const
export type CostCategory = (typeof COST_CATEGORIES)[number]

/** The subset of a pricing row this derivation reads. `IModelPricing` (and the
 * admin GET's lean rows) satisfy it structurally. */
export interface CostCategoryInputRow {
  namePattern: string
  inputCentsPer1M: number
  outputCentsPer1M: number
  /** Discovery placeholder — a row with no real rate card yet. Excluded
   * from the ranking; such a model gets NO category (renders "—"). */
  _unpriced?: boolean
}

/**
 * Rank-percentile ceilings, exclusive: a model lands in the first band whose
 * ceiling its percentile falls under, and `premium` takes what is left.
 *
 * Named rather than inlined because the frontend's band counts must split the
 * catalog exactly as this does — a literal buried in a ternary is how the two
 * come to disagree by a row at a boundary.
 */
const LOW_CEILING = 0.30
const MEDIUM_CEILING = 0.60
const HIGH_CEILING = 0.90

/** Static blended cost for ranking, in cents/1M — `input + 3×output` (the 3:1
 * basis). No usage data: a coarse 4-band category needs none. */
function blendedCents(r: CostCategoryInputRow): number {
  return r.inputCentsPer1M + 3 * r.outputCentsPer1M
}

/** A model that costs nothing: $0 for input AND output. */
function isFree(r: CostCategoryInputRow): boolean {
  return r.inputCentsPer1M === 0 && r.outputCentsPer1M === 0
}

/**
 * The cost category of each **priced** model, by the percentile of its rank
 * among all priced models: cheapest third → Low, next third → Medium, next
 * third → High, priciest TENTH → Premium.
 *
 * Ranking by rank-percentile (`i / n`) — not value-percentile — so the buckets
 * hold a predictable SHARE of the catalog rather than a share of the price
 * range; ties are broken by namePattern for determinism (so two equal-cost
 * models at a boundary land deterministically, if in different buckets).
 *
 * **Premium needs at least 10 priced models to exist.** It requires some `i`
 * with `i / n >= 0.90` where `i <= n - 1`, which holds only for `n >= 10`. Below
 * that the band is legitimately empty rather than wrong — a "priciest tenth" of
 * nine models is not a thing, and inventing one would mislabel an ordinary model
 * as flagship. Callers must not assume every category is populated.
 *
 * **Free models are set aside first**: a priced model at $0 for input
 * and output is `free` and takes no part in the ranking. Ranked with the rest,
 * a run of $0 models filled the bottom of Low and pulled its cutoff down, so
 * which paid models counted as Low depended on how many free ones the catalog
 * held. A model at $0 for only one side (an embedding's output) is ranked as
 * usual, as OttoCloud does.
 *
 * `_unpriced` rows are absent from the map — the caller renders them as "—".
 * An unpriced row's rates are placeholders, so it is never `free` either.
 * Pure, O(n log n); recomputed on each pricing read so a rate change or a new
 * model reflects with no code change.
 */
export function deriveCostCategories(
  rows: readonly CostCategoryInputRow[],
): Map<string, CostCategory> {
  const out = new Map<string, CostCategory>()
  const priced = rows
    .filter((r) => r._unpriced !== true)
    .filter((r) => {
      if (!isFree(r)) return true
      out.set(r.namePattern, 'free')
      return false
    })
    .map((r) => ({ namePattern: r.namePattern, blend: blendedCents(r) }))
  priced.sort(
    (a, b) =>
      a.blend - b.blend ||
      (a.namePattern < b.namePattern ? -1 : a.namePattern > b.namePattern ? 1 : 0),
  )
  const n = priced.length
  priced.forEach((row, i) => {
    const p = i / n // rank percentile in [0, 1)
    const category: CostCategory =
      p < LOW_CEILING ? 'low' : p < MEDIUM_CEILING ? 'medium' : p < HIGH_CEILING ? 'high' : 'premium'
    out.set(row.namePattern, category)
  })
  return out
}
