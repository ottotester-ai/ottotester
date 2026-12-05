/**
 * Editorial + derived model collections for the admin model picker.
 *
 * Two collections, two very different maintenance models:
 *
 *   - **Otto Curated** — a hand-picked shortlist ("the ~12 we recommend").
 *     A recommendation is a human judgment no metadata can supply, so this
 *     stays a code-owned constant, changed only by editing this file in a PR.
 *     There is deliberately NO per-customer curation UI (decided with the
 *     maintainer — "yes and common").
 *
 *   - **Frontier** — DERIVED from each model's own LiteLLM metadata (see
 *     `deriveFrontierSet`), so it self-maintains as providers ship new
 *     flagships, with no PR. LiteLLM has no "flagship/tier" field, but it
 *     does carry the objective signals the rule needs.
 *
 * Layer note: lives in `infrastructure/bi/` next to its only consumer — the
 * pricing GET route decorates each row's `collections`. Not in
 * `infrastructure/llm/`, because the catalog it overlays is a BI concern.
 *
 * Wire contract: the collection ids below travel on
 * `ModelPricingRow.collections` and are matched by the frontend facet bar
 * (`agentModelSpec.ts` mirrors these literals by hand — no shared package).
 */
import { prefixResellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'
import { modelKeyOf } from '@server/infrastructure/llm/modelSpec.js'

/** Editorial collection ids. String literals (not an enum) because they
 * cross the wire and are matched as data on the frontend. */
export const OTTO_CURATED = 'otto-curated'
export const FRONTIER = 'frontier'

/**
 * Otto Curated — a cross-provider shortlist of vetted workhorses an operator
 * can pick from without scanning ~600 rows. The picker opens on it by
 * default. The namePatterns are EXACT keys from the live `modelPricing`
 * catalog; a stale entry is harmless (contributes nothing). When adding a
 * model, copy its exact `provider:model` from the Pricing page.
 */
const CURATED_MODELS: readonly string[] = [
  // Anthropic
  'anthropic:claude-opus-4-7',
  'anthropic:claude-sonnet-4-7',
  'anthropic:claude-haiku-4-5',
  'anthropic:claude-opus-4-5',
  // OpenAI
  'openai:gpt-5',
  'openai:gpt-5-mini',
  'openai:gpt-5.4-mini',
  'openai:gpt-4.1-mini',
  // Google
  'google:gemini-3-pro-preview',
  'google:gemini-3-flash-preview',
  'google:gemini-2.5-pro',
  'google:gemini-2.5-flash',
]

const CURATED_SET = new Set(CURATED_MODELS)

// ── Frontier: derived, not hand-listed ────────────────────────────────────
//
// The rule, per provider — a model is Frontier when it:
//   1. reasons AND sees images (`reasoning` + `imageInput`);
//   2. is not retired (no past `deprecationDate`);
//   3. is CURRENT-GENERATION — context window >= FRONTIER_MIN_CONTEXT. This
//      is the load-bearing signal: price ALONE misfires, because an old model
//      (o1: 200k ctx, ~$26/M) can outprice the current flagship (gpt-5.6:
//      ~1M ctx, ~$11/M), so a price ranking would pick o1 and DROP gpt-5.x.
//      Context window tracks generation where price can't;
//   4. is a FLAGSHIP within that generation — blended cost in the top price
//      band (>= FRONTIER_PRICE_FRACTION of the provider's priciest eligible
//      model), which drops the cheap same-gen variants;
//   5. is not an efficiency-tier model (flash/lite/mini/nano) — the fast/cheap
//      line, which some providers (Google) price close enough to their
//      flagship that the price band alone wouldn't exclude it;
//   6. is a canonical row — not an alias that duplicates a real one: a dated
//      snapshot (`…-20260416`), a rolling alias (`…-latest`), or a tooling
//      variant (`…-customtools`); nor an OpenRouter passthrough (which would
//      duplicate the direct-provider row).
//
// Thresholds settled with the maintainer against live LiteLLM data: a 500k
// context floor cleanly splits current-gen (~1M) from prior-gen (200–272k);
// a 0.5 price fraction keeps the flagship tier without the mid-priced models.

/** The subset of a pricing row `deriveFrontierSet` reads. `IModelPricing`
 * (and the admin GET's lean rows) satisfy it structurally. */
export interface FrontierInputRow {
  namePattern: string
  reasoning?: boolean
  imageInput?: boolean
  deprecationDate?: string
  maxInputTokens?: number
  inputCentsPer1M: number
  outputCentsPer1M: number
}

const FRONTIER_MIN_CONTEXT = 500_000
const FRONTIER_PRICE_FRACTION = 0.5

/** Blended per-1M cost using the 3:1 input:output mix (matching the
 * effective-cost fallback) — a usage-independent ranking cost. */
function blendedCentsPer1M(r: FrontierInputRow): number {
  return (3 * r.inputCentsPer1M + r.outputCentsPer1M) / 4
}

/** Provider prefix of a `provider:model` namePattern. */
function providerOf(namePattern: string): string {
  const i = namePattern.indexOf(':')
  return i < 0 ? namePattern : namePattern.slice(0, i)
}

/** Already retired: a deprecation date at or before now. A FUTURE date means
 * "still current, retires later" — kept. */
function isRetired(deprecationDate: string | undefined, nowMs: number): boolean {
  if (!deprecationDate) return false
  const t = Date.parse(deprecationDate)
  return Number.isFinite(t) && t <= nowMs
}

/** A non-canonical alias that near-duplicates a real row — a dated snapshot
 * (`…-20260416` / `…-2026-03-05`), a rolling alias (`…-latest`), or a tooling
 * variant (`…-customtools`). Collapsed so the Frontier facet shows the one
 * canonical row per model, not its aliases. */
function isAliasRow(namePattern: string): boolean {
  return /-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|customtools)$/.test(namePattern)
}

/** An efficiency-tier variant (flash / lite / mini / nano) — the fast/cheap
 * line, never a flagship. */
function isEfficiencyTier(namePattern: string): boolean {
  return /(?:^|[-:/])(?:flash|lite|mini|nano)(?:[-.]|$)/i.test(namePattern)
}

/**
 * The derived Frontier set — namePatterns of the current flagship models per
 * provider (see the rule above). Pure and O(rows); the pricing route
 * recomputes it on each read, so a new flagship (or a price change) reflects
 * with no code change once the sync populates the model's metadata.
 *
 * `nowMs` is injectable for deterministic tests.
 */
/** Whether a spec prefix belongs to a supplier that resells other makers'
 * models. An unrecognized prefix is not one; its rows are its own. */
const isReseller = prefixResellsOtherMakers

export function deriveFrontierSet(
  rows: readonly FrontierInputRow[],
  nowMs: number = Date.now(),
): Set<string> {
  const byProvider = new Map<string, Array<{ namePattern: string; cost: number }>>()
  for (const r of rows) {
    if (r.reasoning !== true || r.imageInput !== true) continue
    if (isRetired(r.deprecationDate, nowMs)) continue
    if ((r.maxInputTokens ?? 0) < FRONTIER_MIN_CONTEXT) continue
    if (isAliasRow(r.namePattern) || isEfficiencyTier(r.namePattern)) continue
    const provider = providerOf(r.namePattern)
    // Skip a reseller's rows: it sells other makers' models, so the maker's
    // own row already carries that flagship and counting both would enter
    // one model twice. Read from the adapter table rather than compared
    // against a name.
    if (isReseller(provider)) continue
    const cost = blendedCentsPer1M(r)
    if (!(cost > 0)) continue
    let arr = byProvider.get(provider)
    if (!arr) byProvider.set(provider, (arr = []))
    arr.push({ namePattern: r.namePattern, cost })
  }
  const frontier = new Set<string>()
  for (const models of byProvider.values()) {
    const max = Math.max(...models.map((m) => m.cost))
    const threshold = max * FRONTIER_PRICE_FRACTION
    for (const m of models) if (m.cost >= threshold) frontier.add(m.namePattern)
  }
  return frontier
}

/**
 * The editorial collections a row belongs to: the static Otto Curated
 * membership plus the derived Frontier membership (the caller computes the
 * `frontierSet` once via `deriveFrontierSet` over all rows, then passes it
 * here per row). Returns a fresh array.
 */
export function collectionsForRow(
  namePattern: string,
  frontierSet: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  // A reseller's copy of a model (`ottocloud:anthropic/claude-haiku-4-5`)
  // belongs to the same collections as the maker's own row, so an install
  // that buys through a reseller still sees the shortlist. Matched by model
  // key, the one cross-supplier name `modelKeyOf` gives every row.
  const key = keyOf(namePattern)
  if (CURATED_KEYS.has(key)) out.push(OTTO_CURATED)
  if (frontierSet.has(namePattern) || (isReseller(providerOf(namePattern)) && frontierKeys(frontierSet).has(key))) {
    out.push(FRONTIER)
  }
  return out
}

const keyOf = (namePattern: string): string => modelKeyOf(namePattern, prefixResellsOtherMakers)

const CURATED_KEYS = new Set(CURATED_MODELS.map(keyOf))

const frontierKeyCache = new WeakMap<ReadonlySet<string>, Set<string>>()
function frontierKeys(frontierSet: ReadonlySet<string>): Set<string> {
  let keys = frontierKeyCache.get(frontierSet)
  if (!keys) frontierKeyCache.set(frontierSet, (keys = new Set([...frontierSet].map(keyOf))))
  return keys
}
