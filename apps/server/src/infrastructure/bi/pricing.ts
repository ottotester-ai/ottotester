/**
 * Pricing helper.
 *
 * Pure functions over a pre-loaded set of `ModelPricing` rows — used
 * by the run-end materialization to compute `costCents` for each
 * `(provider, model)` tuple the run touched.
 *
 * The materialization helper fetches all pricing rows once via
 * `MetricsRepository.listModelPricing()`, hands them to
 * `lookupPricingFromRows()` for repeated lookups, and uses
 * `computeRunCostCents()` to roll up the per-model contributions.
 *
 * Cache-aware cost: Anthropic-style prompt caching reports tokens
 * in two extra buckets (`cache_creation_input_tokens` aka write,
 * `cache_read_input_tokens` aka read). When the pricing row carries
 * explicit `cacheWriteCentsPer1M` / `cacheReadCentsPer1M`, those
 * rates apply; otherwise the cost loop falls back to Anthropic's
 * published multipliers (write 1.25× input, read 0.1× input).
 * Providers with different multipliers (OpenAI cached reads at 0.5×;
 * no separate write rate) should publish explicit rows.
 */
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { getMetricsRepository } from './mongoMetricsRepository.js'

/** Per-call usage shape the rollup walks. `modelSpec` is the
 * `provider:model` string the `TokenTracker` records per call.
 * Cache tokens are optional: providers without prompt caching emit
 * zeros from `TokenTracker`, and absent fields are treated as 0. */
export interface TokenRollupRow {
  modelSpec: string
  promptTokens: number
  completionTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /**
   * What the seller said this whole (agent, model) tuple cost, in cents,
   * when every call in it reported a figure. Fractional; this
   * function rounds it once, in the same place it rounds a worked-out
   * cost.
   *
   * Set only for a fully reported tuple. The caller decides that, because
   * a partial sum understates and there is no honest way to mix a real
   * number with a guess.
   */
  reportedCostCents?: number
}

export interface PerModelCost {
  modelSpec: string
  provider: string
  model: string
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costCents: number
  /** Where `costCents` came from. A rollup rebuild must leave a
   * `reported` figure alone; recomputing it from the rate card would
   * silently replace a real number with an estimate. */
  costSource: 'reported' | 'estimated'
  /** True when no pricing row matched and the contribution is `0`.
   * Materialization writes the agent / model rollups regardless;
   * the flag lets dashboards surface missing-price gaps when relevant. */
  missingPricing: boolean
}

/** Default multiplier applied to `inputCentsPer1M` when a pricing
 * row omits an explicit `cacheWriteCentsPer1M`. Matches Anthropic's
 * published prompt-cache-write rate (1.25× base input). Providers
 * with different multipliers should set the field explicitly. */
const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.25
/** Default multiplier applied to `inputCentsPer1M` when a pricing
 * row omits an explicit `cacheReadCentsPer1M`. Matches Anthropic's
 * published prompt-cache-read rate (0.1× base input). OpenAI's
 * cached-read rate is 0.5× and would need an explicit override. */
const DEFAULT_CACHE_READ_MULTIPLIER = 0.1

/**
 * Look up a `ModelPricing` row for a `(provider, model)` tuple from a
 * pre-loaded slice of rows. The match order mirrors
 * `MongoMetricsRepository.getModelPricing()`: try exact
 * `(namePattern === "provider:model", provider)` first, fall back
 * to `(namePattern, provider: null)` (any-provider).
 *
 * The `namePattern` field stores the canonical `provider:model` spec
 * (e.g. `openrouter:anthropic/claude-haiku-4.5`), matching what
 * `TokenTracker` records. We compare by `===` rather than re-running
 * the regex — Phoenix uses regex on its side, we use exact-match on
 * ours, and as long as the canonical spec is the value stored in
 * `namePattern`, both interpretations agree.
 */
export function lookupPricingFromRows(
  rows: readonly IModelPricing[],
  provider: string,
  model: string,
): IModelPricing | null {
  const spec = `${provider}:${model}`
  // First pass: exact provider match.
  for (const row of rows) {
    if (row.namePattern === spec && row.provider === provider) return row
  }
  // Second pass: any-provider fallback.
  for (const row of rows) {
    if (row.namePattern === spec && row.provider === null) return row
  }
  return null
}

/**
 * Compute per-model cost contributions for a run's token usage.
 * Returns one `PerModelCost` per **input row** in `tokenRows` (the
 * function does not aggregate by `modelSpec` — callers control
 * grouping by pre-aggregating their input). `totalCostCents` is
 * summed across all rows with known pricing.
 *
 * Cost math (cache-aware):
 *   - fresh input: `(promptTokens − cacheReadTokens) × inputCentsPer1M / 1_000_000`
 *   - completion:  `completionTokens × outputCentsPer1M / 1_000_000`
 *   - cache write: `cacheWriteTokens × cacheWriteCentsPer1M / 1_000_000`
 *   - cache read:  `cacheReadTokens × cacheReadCentsPer1M / 1_000_000`
 *   - per-model sum rounded to nearest integer, then summed for total
 *
 * Subtracting `cacheReadTokens` from `promptTokens` avoids double-
 * billing: both Anthropic and OpenAI report `promptTokens` as the
 * total prompt count (cached subset included), and we want the
 * cached portion to pay only the (cheap) read rate, not both the
 * fresh-input rate and the read rate.
 *
 * Rounding per-model rather than summing-then-rounding keeps the
 * per-model column on the dashboard line up with the total exactly
 * (no "0.4¢ disappeared into rounding" surprise in drilldowns).
 *
 * Unknown models contribute `costCents: 0` and set `missingPricing:
 * true`. Tokens still count toward the perModel row's totals.
 *
 * Pure — accepts pricing rows as input so callers can mock easily in
 * tests and so the cost loop doesn't await on every iteration. The
 * materialization helper does the single async `listModelPricing()`
 * read up-front.
 */
export function computeRunCostCents(
  tokenRows: readonly TokenRollupRow[],
  pricingRows: readonly IModelPricing[],
  log?: (level: 'warn', msg: string) => void,
): { perModel: PerModelCost[]; totalCostCents: number } {
  const perModel: PerModelCost[] = []
  let totalCostCents = 0
  const warned = new Set<string>()

  for (const tr of tokenRows) {
    const cacheReadTokens = tr.cacheReadTokens ?? 0
    const cacheWriteTokens = tr.cacheWriteTokens ?? 0

    // The seller's figure wins, and needs no pricing row, so it survives
    // a model the catalog cannot price. Taken before the spec is even
    // parsed: a real cost should not be lost to a malformed spec.
    if (tr.reportedCostCents !== undefined) {
      const costCents = Math.round(tr.reportedCostCents)
      totalCostCents += costCents
      let p = ''
      let m = ''
      try {
        const parsed = parseModelSpec(tr.modelSpec)
        p = parsed.provider
        m = parsed.model
      } catch {
        // Names only; the cost does not depend on them.
      }
      perModel.push({
        modelSpec: tr.modelSpec,
        provider: p,
        model: m,
        promptTokens: tr.promptTokens,
        completionTokens: tr.completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costCents,
        costSource: 'reported',
        missingPricing: false,
      })
      continue
    }

    let provider = ''
    let model = ''
    try {
      const parsed = parseModelSpec(tr.modelSpec)
      provider = parsed.provider
      model = parsed.model
    } catch (err) {
      if (log && !warned.has(tr.modelSpec)) {
        warned.add(tr.modelSpec)
        log('warn', `[pricing] failed to parse model spec '${tr.modelSpec}': ${err instanceof Error ? err.message : String(err)}`)
      }
      perModel.push({
        modelSpec: tr.modelSpec,
        provider,
        model,
        promptTokens: tr.promptTokens,
        completionTokens: tr.completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costCents: 0,
        costSource: 'estimated',
        missingPricing: true,
      })
      continue
    }

    const price = lookupPricingFromRows(pricingRows, provider, model)
    if (!price) {
      if (log && !warned.has(tr.modelSpec)) {
        warned.add(tr.modelSpec)
        log('warn', `[pricing] no rate-card row for ${provider}/${model}; skipping cost contribution`)
      }
      perModel.push({
        modelSpec: tr.modelSpec,
        provider,
        model,
        promptTokens: tr.promptTokens,
        completionTokens: tr.completionTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costCents: 0,
        costSource: 'estimated',
        missingPricing: true,
      })
      continue
    }

    const cacheWriteCentsPer1M = price.cacheWriteCentsPer1M
      ?? price.inputCentsPer1M * DEFAULT_CACHE_WRITE_MULTIPLIER
    const cacheReadCentsPer1M = price.cacheReadCentsPer1M
      ?? price.inputCentsPer1M * DEFAULT_CACHE_READ_MULTIPLIER

    // `promptTokens` is the whole input, cache reads and writes included
    // (see `normalizeUsage`). Both are priced at their own rates below, so
    // they come out of fresh input here, or a cache write would be charged
    // once as input and again as a write.
    const freshInputTokens = Math.max(0, tr.promptTokens - cacheReadTokens - cacheWriteTokens)
    const inputCost = (freshInputTokens * price.inputCentsPer1M) / 1_000_000
    const outputCost = (tr.completionTokens * price.outputCentsPer1M) / 1_000_000
    const cacheWriteCost = (cacheWriteTokens * cacheWriteCentsPer1M) / 1_000_000
    const cacheReadCost = (cacheReadTokens * cacheReadCentsPer1M) / 1_000_000
    const costCents = Math.round(inputCost + outputCost + cacheWriteCost + cacheReadCost)
    totalCostCents += costCents

    perModel.push({
      modelSpec: tr.modelSpec,
      provider,
      model,
      promptTokens: tr.promptTokens,
      completionTokens: tr.completionTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costCents,
      costSource: 'estimated',
      missingPricing: false,
    })
  }

  return { perModel, totalCostCents }
}

/** Module-private latch — `ensureModelPriced` is called from the
 * boot scan and from `resolveAgentConfig` on every agent call. We
 * dedup discovery attempts in-process so a model that's already
 * been written or already failed once doesn't fire a Mongo round
 * trip on every subsequent call. The Mongo upsert is itself
 * idempotent; this latch is a perf optimization only.
 *
 * Keyed by canonical `provider:model` spec. Cleared on process
 * restart (the next boot's scan re-discovers everything). Exposed
 * to tests via `__resetEnsureModelPricedCacheForTests`. */
const ensuredSpecs = new Set<string>()

/** Test-only reset for the in-process discovery cache. Not for
 * production callers. */
export function __resetEnsureModelPricedCacheForTests(): void {
  ensuredSpecs.clear()
}

/** Result enum for `ensureModelPriced`. */
export type EnsureModelPricedOutcome =
  | 'cached'      // already attempted this process; skipped
  | 'exists'      // Mongo already had a row for this spec
  | 'discovered'  // inserted a placeholder row
  | 'parse-error' // modelSpec didn't parse — caller logged
  | 'error'       // Mongo write failed — caller logged

/**
 * Best-effort ensure that the `modelPricing` collection has a row
 * for the given model spec. On-miss, inserts a placeholder
 * (`_unpriced: true`, `_source: 'discovery'`) so the admin UI
 * surfaces the gap. Never throws — failures are logged and
 * swallowed; cost-rollup downstream still handles missing rows via
 * the existing "warn + skip" path.
 *
 * Idempotent + race-safe:
 *   - In-process latch prevents repeat Mongo round-trips for the
 *     same spec within one server process.
 *   - The Mongo `ensureModelPricingDiscovered` impl uses a unique
 *     index on `(namePattern, provider)` + duplicate-key catch, so
 *     concurrent agent boots (multiple `resolveAgentConfig` calls
 *     firing at the same instant) all resolve to one insert + N-1
 *     benign duplicate-key returns.
 *
 * `source` is a free-text label for the call site
 * (`'boot-scan:PLANNER_MODEL'`, `'resolveAgentConfig:planner'`)
 * recorded in the row's `discoveredSource` so an operator can
 * trace which config knob triggered the discovery.
 *
 * `log` is optional; defaults to console. The boot path passes a
 * structured logger.
 */
export async function ensureModelPriced(
  modelSpec: string,
  source: string,
  log?: (level: 'info' | 'warn', msg: string) => void,
): Promise<EnsureModelPricedOutcome> {
  const trimmed = modelSpec.trim()
  if (!trimmed) return 'cached'

  // In-process dedup. Keyed by the trimmed spec — same spec from
  // two call sites (boot scan + resolveAgentConfig) hits the Mongo
  // path once per process. The latch is added ONLY AFTER a
  // successful outcome so a failed attempt (BI-not-initialized
  // during early boot, transient write failure) is retried on the
  // next call within the same process. The earlier shape (add
  // before the write) permanently cached failures — `resolveAgentConfig`
  // running during early boot would hit the BI-not-initialized
  // branch, latch, and then never retry once BI connected.

  // Parse the spec into `(provider, model)` so the row's
  // `namePattern` matches the canonical form `lookupPricingFromRows`
  // searches by. A malformed spec (typo'd provider prefix, empty
  // model id) is logged and skipped — we don't want a misconfigured
  // env var to crash boot. Parse-error spec IS cached (a typo'd
  // env var won't fix itself within a process lifetime; no point
  // re-logging the same warning on every call).
  let provider: string
  let model: string
  try {
    const parsed = parseModelSpec(trimmed)
    provider = parsed.provider
    model = parsed.model
  } catch (err) {
    if (ensuredSpecs.has(trimmed)) return 'parse-error'
    ensuredSpecs.add(trimmed)
    const msg = `[ensureModelPriced] cannot parse '${trimmed}' (${source}): ${err instanceof Error ? err.message : String(err)}`
    if (log) log('warn', msg)
    else console.warn(msg)
    return 'parse-error'
  }

  // Check the success latch AFTER parsing so the parse-error path
  // can use its own latch (above).
  if (ensuredSpecs.has(trimmed)) return 'cached'

  const namePattern = `${provider}:${model}`
  try {
    const repo = getMetricsRepository()
    const outcome = await repo.ensureModelPricingDiscovered({
      namePattern,
      // Match the seeded rows' any-provider scope so the discovery
      // placeholder lives in the same row a future upstream refresh
      // would update. Per-adapter overrides (provider !== null) are
      // an admin-only future capability.
      provider: null,
      discoveredSource: source,
    })
    // Latch only on success so a transient write failure (BI not
    // yet initialized) is retried next call.
    ensuredSpecs.add(trimmed)
    if (outcome === 'inserted') {
      const msg = `[ensureModelPriced] discovered unpriced model '${namePattern}' (${source})`
      if (log) log('info', msg)
      else console.log(msg)
      return 'discovered'
    }
    return 'exists'
  } catch (err) {
    // "BI connection not initialized" is a benign condition for unit
    // tests that exercise `resolveAgentConfig` without booting the
    // BI database. Swallow silently so the test logs stay clean.
    // Production boot calls `connectBiDB()` before the first agent
    // call, so this branch only fires in tests. Importantly we do
    // NOT latch on this path — once BI initializes, the next call
    // should retry the write.
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('BI connection not initialized')) {
      return 'error'
    }
    const warnMsg = `[ensureModelPriced] write failed for '${namePattern}' (${source}): ${msg}`
    if (log) log('warn', warnMsg)
    else console.warn(warnMsg)
    return 'error'
  }
}

/**
 * Price ONE audited artifact — a generated script, a heal, a plan — at
 * the rates in force right now.
 *
 * The auditor calls this when it writes a score, and the stored figure is
 * what the quality reports read from then on. Before this, the report
 * re-derived cost on every request from the live catalog, so a row was
 * repriced whenever the price list moved; model prices generally fall, so
 * old work claimed to have been cheaper than it was and its
 * quality-per-dollar looked better than it was. `ModelPricing` already
 * states the rule this restores: the run rollup persists cost at
 * materialization time so a later price change does not rewrite history.
 *
 * `undefined`, never `0`, when the cost is unknowable — no model, no
 * tokens, or no rate card for that model. Zero is a real cost (a free
 * model) and the reports render a dash for absent, so collapsing the two
 * would turn "we don't know" into "it was free".
 *
 * Deliberately built on `computeRunCostCents` rather than reimplementing
 * the arithmetic: cache-aware rates, per-model rounding and the
 * missing-pricing contract all have to match the run rollup, or the same
 * work would cost two different amounts depending on which screen you
 * opened. This is why the change is *when* the sum runs, not *how*.
 */
export function computeArtifactCostCents(
  modelSpec: string | null | undefined,
  tokens: { promptTokens: number; completionTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | null | undefined,
  pricingRows: readonly IModelPricing[],
): number | undefined {
  if (!modelSpec || !tokens) return undefined
  // A token object whose counts are all zero measured nothing — it is the
  // absent case wearing a present shape. Pricing it yields a true-looking
  // `0`, which this field reserves for a genuinely free model. The quality
  // reports already treat `totalTokens <= 0` as "no tokens captured", so
  // stamping 0 here would also disagree with the surface that reads it.
  if (tokens.promptTokens + tokens.completionTokens <= 0) return undefined
  const { perModel, totalCostCents } = computeRunCostCents(
    [
      {
        modelSpec,
        promptTokens: tokens.promptTokens,
        completionTokens: tokens.completionTokens,
        // Priced as the run is, so cached input is not charged as fresh.
        // A record saved before these were captured has neither.
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
      },
    ],
    pricingRows,
  )
  // Single input row in, single perModel row out — `computeRunCostCents`
  // returns one per input row and does not aggregate.
  if (perModel.length === 0 || perModel[0].missingPricing) return undefined
  return totalCostCents
}
