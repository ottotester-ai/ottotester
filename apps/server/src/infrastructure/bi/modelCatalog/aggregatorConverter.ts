/**
 * OpenRouter pricing converter — translates OpenRouter's
 * `GET /api/v1/models` payload into the `ConvertedPricingRow` shape the
 * `bi.modelPricing` collection stores, parallel to the LiteLLM converter
 * in `pricingConverter.ts`.
 *
 * Why a separate source from LiteLLM: OpenRouter publishes its FULL
 * catalog with prices (337+ models) at this endpoint — the one
 * first-party "models + prices" API among the providers we route
 * through. LiteLLM only ever carried a curated ~92-model subset, so
 * OpenRouter now owns its namespace end-to-end and is dropped from the
 * rate-card converter (RATE_CARD_NAMESPACES) to keep the two
 * sources non-overlapping.
 *
 * Pure functions only — no I/O, no DB. The fetch + upsert orchestration
 * lives in `./aggregator.ts` and `./refresh.ts`; this file owns only the schema
 * translation and is unit-tested against fixtures.
 *
 * Vendor name (`OpenRouter`) appears here at the SDK boundary — the
 * endpoint schema. The output rows carry the source the caller names
 * (written by the orchestration layer), matching the `'litellm'`
 * provenance convention; internal abstractions stay vendor-neutral.
 */
import type { ConvertedPricingRow } from './rateCardConverter.js'
import type { CatalogSourceId } from '@server/db/biModels/ModelPricing.js'
import { isNegativePrice } from '@server/infrastructure/llm/modelClients.js'

/** One model entry in OpenRouter's `/api/v1/models` response. Only the
 * fields the converter reads are typed; the payload carries many more
 * (name, description, context_length, architecture, top_provider,
 * supported_parameters, …) that the rate-card rollup doesn't use. */
export interface AggregatorModelEntry {
  /** Canonical OpenRouter model id, e.g. `anthropic/claude-3.5-sonnet`.
   * Stored as `<namespace>:<id>` — matches the namePattern shape LiteLLM
   * previously emitted for the same models, so existing rows align. */
  id?: string
  /** Per-token USD prices as strings (OpenRouter's wire format). */
  pricing?: {
    /** Input/prompt cost per token. */
    prompt?: string
    /** Output/completion cost per token. */
    completion?: string
    /** Prompt-cache read cost per token (optional, model-dependent). */
    input_cache_read?: string
    /** Prompt-cache write cost per token (optional, model-dependent). */
    input_cache_write?: string
    // request / image / audio / web_search / internal_reasoning exist
    // upstream but aren't part of the per-token rate rollup.
  }
  /** Capability metadata. Only `input_modalities` is read today
   * (to derive `imageInput`); the block carries more (output_modalities,
   * tokenizer) the rollup doesn't use. */
  architecture?: {
    input_modalities?: string[]
  }
  /** Unix seconds for when OpenRouter listed the model. Present on
   * every entry upstream at time of writing (336/336). */
  created?: number
  /** Which request parameters this model accepts. Documented
   * upstream as exhaustive for the model, which is what lets absence inside
   * a PRESENT array mean "known unsupported" rather than "unknown":
   *
   *   array present, contains the item  → true
   *   array present, omits the item     → false
   *   array absent entirely            → unknown (leave the field unset)
   *
   * This is the only path that covers the models this deployment actually
   * runs: LiteLLM's `openrouter/*` subset is ~96 entries and contains none
   * of them, so mapping LiteLLM alone would leave every `openrouter:*` model
   * unknown. */
  supported_parameters?: string[]
  /** Context window in tokens. Read into the existing
   * `maxInputTokens`, which LiteLLM already populates for its own namespaces
   * — this closes a half-ingestion gap rather than adding a new field. */
  context_length?: number
}

/** OpenRouter's top-level response: `{ data: [ …entries ] }`. */
export interface AggregatorCatalogResponse {
  data?: unknown
}

/**
 * Convert an OpenRouter per-token USD price STRING to integer cents per
 * 1,000,000 tokens. OpenRouter sends prices as decimal strings (e.g.
 * `"0.00001"` = $10/M). Math mirrors the LiteLLM converter's
 * `usdPerTokenToCentsPer1M`: `usd * 1e6 = usd/M`, `* 100 = cents/M`, so
 * the multiplier is `1e8`; rounded to the nearest integer to match the
 * schema's integer convention.
 *
 * Returns `null` for values that are missing, non-numeric, negative, or
 * non-finite — the caller skips the row (required field) or omits the
 * field (optional cache rates).
 *
 * `"0"` is a legitimate value: OpenRouter prices its free models at zero,
 * and that is an accurate rate (free models are ingested too), so `0` is
 * preserved.
 */
export function priceToCentsPer1M(price: unknown): number | null {
  if (typeof price !== 'string' || price.trim() === '') return null
  const usd = Number(price)
  if (!Number.isFinite(usd) || usd < 0) return null
  return Math.round(usd * 1e8)
}

/**
 * What one conversion pass learned.
 *
 * More than the priced rows, because the reconcile step needs to distinguish
 * three states an id can be in, and the row list alone conflates the last two:
 * listed and priceable, listed but unpriceable, and absent entirely.
 */
export interface ConvertedPricingResult {
  /** Rows that carry a usable input AND output rate — what gets upserted. */
  rows: ConvertedPricingRow[]
  /** Every `<namespace>:<id>` upstream listed this pass, priceable or not.
   * Absence from this list is what "delisted" means. */
  listedIds: string[]
  /** Listed, but upstream reports a negative rate — a router with no fixed
   * price. Retired on sight rather than left frozen at a stale number. */
  noFixedPrice: string[]
}

/**
 * Convert the full OpenRouter `/api/v1/models` payload into the per-row
 * shape the upsert path consumes. Filters out:
 *   - a non-array or missing `data` field (schema drift → zero rows, the
 *     orchestration layer treats that as a fail-safe skip),
 *   - entries with no `id` or no `pricing` block,
 *   - entries missing a numeric `prompt` OR `completion` rate (can't
 *     price input + output).
 *
 * Every surviving entry — including $0/free models — yields one
 * row: `namePattern = <namespace>:<id>`, `provider: null` (the upstream
 * rate isn't adapter-specific; per-adapter overrides are layered on by
 * admins), plus optional cache rates when present.
 *
 * **Serves more than one catalog.** The wire shape below is the
 * aggregator's, and OttoCloud's gateway publishes the same shape on
 * purpose so an install reads it as one more price catalog with no new
 * code. So the namespace is an argument rather than a constant, and it
 * has no default: a supplier's name sitting in a default value is still
 * that name deciding something, which is what the guard in
 * `supplierNameGuard.test.ts` exists to stop.
 *
 * Dedup: first-write-wins on `namePattern`, mirroring the LiteLLM
 * converter — neither catalog should list duplicate ids, but the guard
 * keeps the upsert from warning if one ever does.
 *
 * Output is sorted by `namePattern` for deterministic results (stable
 * logs / test fixtures).
 */
export function convertAggregatorToRows(
  payload: AggregatorCatalogResponse,
  namespace: CatalogSourceId,
): ConvertedPricingResult {
  const data = payload?.data
  if (!Array.isArray(data)) return { rows: [], listedIds: [], noFixedPrice: [] }

  const rows: ConvertedPricingRow[] = []
  const listedIds: string[] = []
  const noFixedPrice: string[] = []
  const seen = new Set<string>()
  const listedSet = new Set<string>()

  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null) continue
    const entry = raw as AggregatorModelEntry
    if (typeof entry.id !== 'string' || entry.id === '') continue

    const namePattern = `${namespace}:${entry.id}`
    if (seen.has(namePattern)) continue

    // Every id upstream listed, whether or not we could price it. The
    // reconcile step needs the full listing to tell "absent from the payload"
    // (a delisting) from "present but unpriceable" — a distinction the
    // old `continue` erased. Taken before the pricing gate below for the same
    // reason: an entry with no price block is still listed, and the
    // supplier-listing step clears the date on anything missing from here.
    if (!listedSet.has(namePattern)) { listedSet.add(namePattern); listedIds.push(namePattern) }
    if (!entry.pricing || typeof entry.pricing !== 'object') continue

    const inputCentsPer1M = priceToCentsPer1M(entry.pricing.prompt)
    const outputCentsPer1M = priceToCentsPer1M(entry.pricing.completion)
    // Required rate fields — drop rows that can't supply both.
    if (inputCentsPer1M === null || outputCentsPer1M === null) {
      // A NEGATIVE rate is upstream's sentinel for a router that picks a model
      // per request, so no fixed price exists. Reported rather than silently
      // skipped: an existing row for such a model is frozen at whatever it
      // last cost — `openrouter:auto` sat at 0/0, counting as priced and
      // costing every routed call at $0. Malformed or missing prices are a
      // different thing and stay a plain skip.
      if (isNegativePrice(entry.pricing.prompt) || isNegativePrice(entry.pricing.completion)) {
        noFixedPrice.push(namePattern)
      }
      continue
    }

    const row: ConvertedPricingRow = {
      namePattern,
      provider: null,
      inputCentsPer1M,
      outputCentsPer1M,
    }
    const cacheRead = priceToCentsPer1M(entry.pricing.input_cache_read)
    const cacheWrite = priceToCentsPer1M(entry.pricing.input_cache_write)
    if (cacheWrite !== null) row.cacheWriteCentsPer1M = cacheWrite
    if (cacheRead !== null) row.cacheReadCentsPer1M = cacheRead
    // Image-input capability — only stamp when the modality list is present,
    // so "unknown" stays undefined rather than a fabricated false.
    const modalities = entry.architecture?.input_modalities
    if (Array.isArray(modalities)) row.imageInput = modalities.includes('image')
    // Tool-calling and related capabilities. `supported_parameters` is
    // exhaustive when present, so an omitted item is a positive "no" — unlike
    // an absent array, which stays unknown. Same tri-state rule the LiteLLM
    // converter follows.
    const params = entry.supported_parameters
    if (Array.isArray(params)) {
      row.toolCallingUpstream = params.includes('tools')
      row.structuredOutputUpstream = params.includes('structured_outputs')
      // Two separate facts, recorded separately.
      //
      // `reasoning` — does it think at all. `reasoning_effort` — can that
      // thinking be turned DOWN, which is the knob that protects a
      // token-capped agent loop.
      //
      // An earlier version stored only the second, on the argument that
      // reducibility is the sharper signal. It is, and it stays. But
      // dropping the first left the catalog silent about 148 models
      // OpenRouter had explicitly described, because only the LiteLLM
      // converter ever wrote `reasoning` and it does not cover them. The
      // gap fell hardest on the shape the old comment itself called
      // risky: a model that lists `reasoning` WITHOUT `reasoning_effort`
      // thinks without limit and cannot be asked to stop, and those were
      // recorded as nothing at all.
      row.reasoning = params.includes('reasoning')
      row.reasoningEffortReducibleUpstream = params.includes('reasoning_effort')
    }
    // Seconds, not milliseconds — the usual trap with a unix timestamp, and
    // one that would silently place every model in 1970 rather than failing.
    // Bounded on both sides: a zero or negative value is upstream saying
    // nothing, and a far-future value is bad data we would rather drop than
    // sort to the top of a "newest first" list.
    if (
      typeof entry.created === 'number'
      && Number.isFinite(entry.created)
      && entry.created > 0
      && entry.created < 4_102_444_800 // 2100-01-01
    ) {
      row.listedAt = new Date(entry.created * 1000)
    }
    if (typeof entry.context_length === 'number' && Number.isFinite(entry.context_length))
      row.maxInputTokens = entry.context_length

    rows.push(row)
    seen.add(namePattern)
  }

  rows.sort((a, b) => (a.namePattern < b.namePattern ? -1 : a.namePattern > b.namePattern ? 1 : 0))
  return { rows, listedIds, noFixedPrice }
}
