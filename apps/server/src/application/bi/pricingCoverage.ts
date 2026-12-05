/**
 * Pricing-coverage audit — answers "every model that's actually being
 * used, do we have a rate card for it?"
 *
 * Two gap classes contribute to silent cost-undercount:
 *
 *   1. A run consumed tokens against a model that has no
 *      `bi.modelPricing` row, or only a discovered `_unpriced: true`
 *      placeholder. The cost rollup contributes zero for that model.
 *   2. (Separate concern.) A `TokenTracker.record()` call omitted the
 *      model attribution. Caught at the source by the required `model`
 *      arg; not visible here.
 *
 * This function surfaces (1): aggregate distinct models from every
 * `runMetrics.byModel` map, UNION with the **effectively resolved**
 * model per runtime agent (the same chain `resolveAgentConfig` walks at
 * run time — AppSettings → `<AGENT>_MODEL` → `DEFAULT_MODEL` →
 * `OPENAI_MODEL` → hardcoded fallback), join against `bi.modelPricing`,
 * mark each model as priced / unpriced.
 *
 * The union step closes two gaps:
 *
 *   - The "configured-but-never-run" gap — a model the operator
 *     just assigned to an agent shows up on Pricing immediately with
 *     zero metrics, not after that agent's first finalized run.
 *   - The "env-only configured" gap — an agent like the auditor
 *     whose model is set by `AUDITOR_MODEL` / `DEFAULT_MODEL` / the
 *     hardcoded floor has a real effective model the system will charge
 *     for; that model now also surfaces on the Pricing page even when
 *     the operator has never clicked save on the admin Models form.
 *
 * Baseline coverage on a fresh install with no overrides is six
 * effective resolutions (deduped — usually one row for the chain's
 * hardcoded fallback). The `unpricedInUseCount` banner rises
 * accordingly when the fallback model isn't priced; intentional —
 * operators see what the system will actually charge them for, not what
 * they happen to have customized.
 *
 * The headline number — `unpricedInUseCount` — drives the Pricing-page
 * coverage banner. The per-model rows power the in-use filter on the
 * rate-card table.
 *
 * "Priced" = a pricing row exists AND `_unpriced !== true`. The
 * discovery flow auto-inserts a placeholder row with `_unpriced: true`
 * whenever a new model is configured (see `ModelPricing.ts`); those
 * placeholders count as gaps until rates are filled in via the admin
 * Pricing page. Bare-positive rates are a sufficient secondary signal
 * but not relied on here — admin save clears `_unpriced` as the
 * canonical "this is now priced" event.
 */
import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { lookupPricingFromRows } from '@server/infrastructure/bi/pricing.js'
import {
  resolveAgentModelEffective,
  RUNTIME_AGENT_NAMES,
} from '@server/application/agents/resolveAgentConfig.js'

/** One row of the coverage report — one distinct model in use. */
export interface PricingCoverageRow {
  /** `provider:model` spec, verbatim — the key `runMetrics.byModel`
   * stored, or the effectively-resolved spec for a configured-but-
   * never-run model (AppSettings pin, env-var override, or hardcoded
   * fallback per runtime agent). Matches `ModelPricing.namePattern`. */
  modelSpec: string
  /** Parsed provider portion. Empty when the spec is malformed
   * (`parseModelSpec` threw) — the row is still reported so the
   * operator sees the bad spec. */
  provider: string
  /** Parsed model portion. Empty for malformed specs. */
  model: string
  /** Sum of `totalTokens` this model contributed across every run.
   * Zero for a configured-but-never-run model. */
  totalTokens: number
  /** Number of distinct runs that used this model. Zero for a
   * configured-but-never-run model. */
  runCount: number
  /** ISO 8601 — when this model last appeared in a finalized run.
   * `undefined` when the model is configured on the Models page but
   * hasn't been exercised by a run yet. Drives the
   * "in-use sort by recency" affordance on the admin UI; undefined
   * rows sort to the bottom regardless of sort direction. */
  lastSeenAt?: string
  /** True when a `bi.modelPricing` row exists for `(provider, model)`
   * AND that row is not a `_unpriced: true` placeholder. Determines
   * whether the row counts toward the gap headline. */
  isPriced: boolean
}

export interface PricingCoverage {
  /** Distinct models that appear in `runMetrics.byModel` OR are the
   * effective resolution for any runtime agent (AppSettings → env →
   * hardcoded), newest-use first (configured-but-never-run rows sort
   * to the bottom). On a fresh install with no overrides the configured
   * tier emits one row for the hardcoded fallback (deduped across the
   * six runtime agents). */
  models: PricingCoverageRow[]
  /** Count of `models[]` entries with `isPriced === false`. The single
   * headline number the coverage banner renders. */
  unpricedInUseCount: number
}

/** Compute the pricing coverage report. Pure data — no auth, no
 * side effects; safe to call from any admin route. */
export async function getPricingCoverage(): Promise<PricingCoverage> {
  const repo = getMetricsRepository()

  // Two reads — independent. Aggregation goes through the repo seam
  // (no direct `getRunMetricsModel()` access here; the BI model layer
  // stays encapsulated behind `MetricsRepository`). Pricing corpus is
  // small enough to fetch in full and join in JS — that gives us the
  // existing `lookupPricingFromRows` rules (provider:null "match any"
  // semantics) for free, identical to the cost rollup's behavior.
  const [usageRows, pricingRows] = await Promise.all([
    repo.aggregateInUseModels(),
    repo.listModelPricing(),
  ])

  // Normalize a raw spec to canonical `provider:model` form so the map
  // key matches `ModelPricing.namePattern` and the frontend Pricing
  // page's `coverageByPattern` lookup. Two call sites below:
  //
  //   - Configured rows from `resolveAgentModelEffective` can
  //     legitimately be a bare model id (`gpt-5.4-mini`) when the
  //     AppSettings override or env var pins `model` but leaves
  //     `provider` empty, or when the chain falls through to the
  //     hardcoded fallback (`HARDCODED_FALLBACK_MODEL` is the bare id
  //     `'gpt-5.4-mini'`). Without normalization the row keys as
  //     `gpt-5.4-mini`, never matches the canonical
  //     `openai:gpt-5.4-mini` pricing pattern, and the configured-
  //     but-never-run OpenAI default surfaces as permanently unpriced
  //     even when a rate card exists.
  //   - Usage rows historically key as `provider:model` but older
  //     telemetry or any future bare-model code path would produce the
  //     same split-row + double-count problem on dedupe.
  //
  // Returns null on unparseable specs (unknown provider prefix, empty
  // after trim, missing model id). Callers decide null-handling:
  // configured rows skip (no point keying a row that can't ever match a
  // pricing pattern), usage rows fall back to the verbatim spec (no
  // silent data loss for historical metrics the operator may need to
  // triage).
  const normalizeSpec = (rawSpec: string): string | null => {
    try {
      const { provider, model } = parseModelSpec(rawSpec)
      if (!provider || !model) return null
      return `${provider}:${model}`
    } catch {
      return null
    }
  }

  // Build the union keyed on modelSpec. Usage rows seed the map (real
  // metrics + lastSeenAt); configured-only specs are layered in after
  // and never overwrite a usage row — when an admin-pinned model has
  // already been exercised, the historical metrics win over the zeroed
  // synthetic. The reverse (configured clobbering usage) would erase
  // real `totalTokens` / `runCount` for the operator's most useful
  // signal: "this model is configured AND running."
  const byModelSpec = new Map<string, {
    modelSpec: string
    totalTokens: number
    runCount: number
    lastSeenAt: Date | undefined
  }>()
  for (const row of usageRows) {
    // Fall back to the raw spec on unparseable — historical usage is
    // real data the operator may need to see, and silently dropping a
    // row would be worse than surfacing one that can't match a rate
    // card. The downstream parse below will mark it unpriced.
    const key = normalizeSpec(row.modelSpec) ?? row.modelSpec
    byModelSpec.set(key, {
      modelSpec: key,
      totalTokens: row.totalTokens,
      runCount: row.runCount,
      lastSeenAt: row.lastSeenAt,
    })
  }
  for (const agent of RUNTIME_AGENT_NAMES) {
    // Effective resolution per runtime agent — walks the same chain
    // `resolveAgentConfig` walks at run time (AppSettings → per-agent
    // env → DEFAULT_MODEL → OPENAI_MODEL → hardcoded floor). The
    // `model` field always resolves; there's no "skip if null" branch.
    const { model: spec } = resolveAgentModelEffective(agent)
    // Skip configured rows that don't normalize — emitting a row that
    // can never match a `ModelPricing.namePattern` would just create
    // permanent unpriced-banner noise the operator can't action. This
    // also silently absorbs the bare-model-id case: an env var or
    // hardcoded fallback set to e.g. `gpt-5.4-mini` normalizes to
    // `openai:gpt-5.4-mini` (parseModelSpec defaults the missing
    // provider prefix to `openai`).
    const key = normalizeSpec(spec)
    if (!key) continue
    if (byModelSpec.has(key)) continue
    byModelSpec.set(key, {
      modelSpec: key,
      totalTokens: 0,
      runCount: 0,
      lastSeenAt: undefined,
    })
  }

  const models: PricingCoverageRow[] = []
  let unpriced = 0

  for (const entry of byModelSpec.values()) {
    let provider = ''
    let model = ''
    try {
      const parsed = parseModelSpec(entry.modelSpec)
      provider = parsed.provider
      model = parsed.model
    } catch {
      // Malformed modelSpec — keep the row in the report so the
      // operator can see the bad spec; isPriced will be false.
    }

    const pricing = provider && model
      ? lookupPricingFromRows(pricingRows, provider, model)
      : null
    // Priced iff a real (non-placeholder) row exists. `_unpriced:
    // true` is the discovery-placeholder signal — counts as a gap.
    const isPriced = pricing !== null && pricing._unpriced !== true
    if (!isPriced) unpriced++

    models.push({
      modelSpec: entry.modelSpec,
      provider,
      model,
      totalTokens: entry.totalTokens,
      runCount: entry.runCount,
      lastSeenAt: entry.lastSeenAt?.toISOString(),
      isPriced,
    })
  }

  // Preserve the "newest-use first" contract for callers that don't
  // re-sort (the frontend Pricing page sorts on its own; admin tooling
  // / curl users get the natural ordering). Configured-but-never-run
  // rows have `lastSeenAt: undefined` and sort to the end regardless
  // of direction — "no data" isn't a meaningful comparison.
  models.sort((a, b) => {
    if (a.lastSeenAt && b.lastSeenAt) {
      return b.lastSeenAt.localeCompare(a.lastSeenAt)
    }
    if (a.lastSeenAt) return -1
    if (b.lastSeenAt) return 1
    // Both undefined — stable-ish by modelSpec so the response is
    // deterministic for the test suite and any cache layer.
    return a.modelSpec.localeCompare(b.modelSpec)
  })

  return { models, unpricedInUseCount: unpriced }
}
