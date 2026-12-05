/**
 * Pricing converter — translates upstream rate-card data
 * (LiteLLM's `model_prices_and_context_window.json` is today's
 * canonical source) into the `provider:model` rows the
 * `bi.modelPricing` collection stores.
 *
 * Pure functions only — no I/O, no DB. Two consumers import
 * `convertUpstreamToRows`: the in-app scheduled refresh job,
 * which converts the freshly-fetched JSON and upserts straight into
 * `bi.modelPricing`; and the manual bootstrap-refresh script, which
 * converts it into the vendored cold-start seed file. The boot seeder
 * imports the seed file verbatim (already converted) and upserts each
 * row. Unit tests exercise the converter against fixtures.
 *
 * Vendor name (`LiteLLM`) appears here only as a string literal in
 * the `_source` field (`'litellm'`), matching the rule in `CLAUDE.md`:
 * vendor names stay at the SDK boundary. Internal abstractions
 * (`ensureModelPriced`, `ModelPricing.namePattern`,
 * `lookupPricingFromRows`) stay vendor-neutral.
 */

/** Schema of one entry in LiteLLM's upstream JSON. Only the fields
 * the converter actually reads are typed; the upstream doc carries
 * dozens more (context_window, supports_vision, supports_functions,
 * etc.) that ottotester's rollup doesn't use. */
export interface UpstreamPriceEntry {
  litellm_provider?: string
  mode?: string
  input_cost_per_token?: number
  output_cost_per_token?: number
  cache_creation_input_token_cost?: number
  cache_read_input_token_cost?: number
  /** Whether the model accepts image input. Read into the row's
   * `imageInput` capability; when the upstream omits it the field stays
   * undefined (unknown → false downstream). */
  supports_vision?: boolean
  /** Inputs to the derived Frontier collection. `supports_reasoning`
   * and `deprecation_date` pass straight through; `max_input_tokens` is the
   * context window that separates current-generation flagships from older
   * reasoning models (o1's 200k vs gpt-5.6's ~1M) — price alone can't, since
   * an old model like o1 can be pricier than the current flagship. Absent →
   * the field stays undefined. */
  supports_reasoning?: boolean
  deprecation_date?: string
  max_input_tokens?: number
  /** Tool-calling support — the capability the agent capability gate
   * checks before the agent loops run. Better populated upstream than
   * `supports_vision` (1727 models vs 980 at time of writing), so coverage
   * is not the constraint. */
  supports_function_calling?: boolean
  /** Structured-output support. Ingested with no consumer — see the
   * deferral note on `ModelPricing.structuredOutputUpstream`. */
  supports_response_schema?: boolean
  /** Reasoning-effort DOWN-side signals. Either one means the model's
   * thinking budget can be reduced, which is what protects a token-capped
   * agent loop.
   *
   * **`supports_xhigh_reasoning_effort` and `supports_max_reasoning_effort`
   * are deliberately NOT typed here.** They describe turning reasoning UP,
   * they are the better-populated flags (123 / 72 models vs 82 / 70), and so
   * they are exactly what a later contributor grepping "reasoning_effort"
   * would reach for first. Leaving them off the interface makes wiring the
   * wrong signal a compile error rather than a silent inversion. */
  supports_none_reasoning_effort?: boolean
  supports_minimal_reasoning_effort?: boolean
}

/** Map of upstream key → entry. Mirrors the JSON file structure. */
export type UpstreamPriceMap = Record<string, UpstreamPriceEntry | unknown>

/** Output row shape. Matches the boot seeder's input contract. The
 * converter produces these; the seeder upserts them. */
export interface ConvertedPricingRow {
  /** Canonical `provider:model` spec (e.g. `anthropic:claude-haiku-4-5`,
   * `openrouter:anthropic/claude-3.5-sonnet`). Matches what
   * `parseModelSpec` emits and what `TokenTracker` records. */
  namePattern: string
  /** `null` means "match any adapter" — for the upstream-seeded rows
   * we always emit `null` because the upstream rate-card data isn't
   * adapter-specific. Per-adapter overrides are added by admins
   * (Track F) on top of these rows. */
  provider: string | null
  inputCentsPer1M: number
  outputCentsPer1M: number
  cacheWriteCentsPer1M?: number
  cacheReadCentsPer1M?: number
  /** Model capability: accepts image input. Undefined when the
   * upstream didn't say (unknown → false downstream). */
  imageInput?: boolean
  /** Derived-Frontier inputs: reasoning capability, retirement date,
   * and context window. All optional; absent when upstream didn't say. */
  reasoning?: boolean
  deprecationDate?: string
  maxInputTokens?: number
  /** When the upstream catalog first listed the model. OpenRouter-only
   * — LiteLLM publishes no creation or release date, so the LiteLLM converter
   * never sets this and the field stays undefined on those rows. */
  listedAt?: Date
  /** Tool-calling, structured-output and reasoning-effort capabilities.
   * Tri-state: absent means the upstream was silent, NOT unsupported — the
   * agent capability gate blocks only on a positively-reported `false`. */
  toolCallingUpstream?: boolean
  structuredOutputUpstream?: boolean
  reasoningEffortReducibleUpstream?: boolean
}

/** Hand-maintained alias table for upstream keys that don't
 * decompose cleanly into ottotester's `provider:model` form.
 *
 * Today this is empty — the auto-derivation rules in
 * `deriveNamePattern` cover every upstream key the converter
 * recognizes. Add entries here as upstream keys surface that the
 * auto-rules can't handle (Bedrock's
 * `bedrock/anthropic.claude-3-5-sonnet-20240620-v1:0` shape is the
 * canonical example — currently filtered out by the
 * `bedrock`/`bedrock_converse` provider gate, but if ottotester ever
 * routes through Bedrock directly this is where the mapping lives).
 *
 * Keys are upstream-verbatim; values are the canonical
 * `provider:model` spec we want stored. */
export const UPSTREAM_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  // Empty today — leave as the seam for future awkward mappings.
})

/** Providers we route through. The converter emits a row only when
 * the upstream entry's `litellm_provider` matches one of these (or
 * one of the synonym strings the upstream uses for the same
 * destination — `gemini` and `vertex_ai-language-models` both
 * resolve to our `google:` namespace; `dashscope` resolves to our
 * `qwen:` namespace because Dashscope is Alibaba's API for Qwen).
 *
 * Bedrock, Azure, Fireworks, Together, Replicate, Perplexity,
 * DeepInfra and friends are deliberately filtered out: ottotester
 * doesn't route through them, and seeding ~1500 unused rows would
 * make the admin UI's pricing page useless for the operator who
 * actually needs to find the four models that matter to them.
 *
 * **This is the set THIS source owns**, and every source declares its
 * own on its entry in `./sources.ts`. It used to be a module-level list
 * with one supplier held out of it by name, which was control flow
 * branching on who the supplier is. The two sources must not
 * overlap: one aggregator's namespace is served by its own catalog with
 * its full price list, while this upstream carried only a curated
 * ~92-model subset of it, so admitting both would duplicate and
 * undercount.
 *
 * Mistral and Qwen (`dashscope`) were added so the two sources
 * between them cover every model ottotester routes through. */
export const RATE_CARD_NAMESPACES: ReadonlySet<string> = new Set([
  'openai',
  'anthropic',
  'gemini',
  'vertex_ai-language-models',
  'mistral',
  'dashscope',
])

/** Model modes the converter admits into the pricing catalog.
 *
 * `chat` is the completion cost every generation model bills on.
 * `embedding` was added later: embedding models bill on ONLY the
 * input dimension (no output cost), so single-direction pricing must
 * be a first-class case, not a chat-shaped hack. Admitting the mode
 * here — plus the single-direction rate gate below — is what lets the
 * daily upstream refresh self-include embedding models with no manual
 * rate upkeep.
 *
 * Image / audio / moderation / rerank / etc. modes stay filtered out:
 * ottotester doesn't route billable request work through them, and
 * seeding their rows would clutter the admin pricing page. A row with
 * NO `mode` is treated as eligible (see the mode gate) — some upstream
 * rows omit `mode` entirely for plain chat models. */
const ACCEPTED_MODES: ReadonlySet<string> = new Set(['chat', 'embedding'])

/** Map upstream provider names → our canonical provider prefix.
 * The aggregator namespace is not handled here — see RATE_CARD_NAMESPACES;
 * the dedicated OpenRouter source owns that namespace.
 * `dashscope` → `qwen` is the same brand-vs-API-name split as
 * `gemini` → `google`. */
function canonicalProvider(litellmProvider: string): string | null {
  if (litellmProvider === 'openai') return 'openai'
  if (litellmProvider === 'anthropic') return 'anthropic'
  if (litellmProvider === 'gemini' || litellmProvider === 'vertex_ai-language-models') return 'google'
  if (litellmProvider === 'mistral') return 'mistral'
  if (litellmProvider === 'dashscope') return 'qwen'
  return null
}

/** The suppliers whose prices and capabilities the rate card carries, as
 * model-name prefixes. Read from the namespaces it owns through the same
 * mapping the converter uses, so the refresh job's "does this apply here"
 * check cannot keep a second list that drifts. */
export function rateCardSuppliers(): ReadonlySet<string> {
  const out = new Set<string>()
  for (const ns of RATE_CARD_NAMESPACES) {
    const p = canonicalProvider(ns)
    if (p) out.add(p)
  }
  return out
}

/** Convert an upstream USD-per-token float to integer cents per
 * 1,000,000 tokens. Math: `usd * 1_000_000 = usd/M`, then `* 100 =
 * cents/M`. So the multiplier is `1e8`. Rounded to nearest integer
 * to match the existing schema's `inputCentsPer1M: number` (integer
 * convention).
 *
 * Returns `null` for values that are missing, non-numeric, negative,
 * or non-finite — the caller treats those as "this entry doesn't
 * have a rate for this token type" and either skips the row (if a
 * required field) or omits the optional field (cache rates).
 *
 * `0` is a legitimate value (free models, internal dev passthroughs)
 * and is preserved as `0`. */
export function usdPerTokenToCentsPer1M(usd: unknown): number | null {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null
  return Math.round(usd * 1e8)
}

/** Classify a single rate field into three cases the single-direction
 * gate must tell apart:
 *
 *   - `absent`  — the field is `undefined`/`null` (upstream omitted it).
 *     Means "this model has no cost on this dimension" — legitimate for
 *     embeddings (no output). The gate coerces this to 0.
 *   - `invalid` — the field is PRESENT but fails conversion
 *     (non-numeric, negative, non-finite). This is corrupt upstream
 *     data for THIS model, not an intentional single-direction rate.
 *     The gate drops the whole row rather than silently pricing the
 *     bad field as 0 (which would underprice).
 *   - `value`   — a valid rate (including a legitimate 0, e.g. a free
 *     model or an embedding's explicit 0 output rate).
 *
 * The `absent`/`invalid` split is exactly why a bare
 * `usdPerTokenToCentsPer1M(...) ?? 0` is NOT sufficient: it collapses
 * both to `null` and would coerce corrupt data to 0. */
type RateClassification =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'value'; cents: number }

export function classifyRate(raw: unknown): RateClassification {
  if (raw === undefined || raw === null) return { kind: 'absent' }
  const cents = usdPerTokenToCentsPer1M(raw)
  if (cents === null) return { kind: 'invalid' }
  return { kind: 'value', cents }
}

/** Derive the ottotester canonical `provider:model` spec from an
 * upstream key + `litellm_provider`. Returns `null` when the key
 * isn't a model we route through (caller filters it out).
 *
 * Conversion rules:
 *   - **Alias hit** → return alias value verbatim. Manual overrides
 *     win over auto-derivation.
 *   - **`litellm_provider === 'openai'`** + bare key → `openai:<key>`.
 *     Upstream keys for OpenAI are bare (`gpt-4o-mini`), no prefix.
 *   - **`litellm_provider === 'anthropic'`** + bare key →
 *     `anthropic:<key>`. Same bare-key shape.
 *   - **`litellm_provider === 'gemini'` / `'vertex_ai-language-models'`**
 *     → `google:<key>` after stripping any leading `vertex_ai/`,
 *     `gemini/`, or `vertex_ai-language-models/` prefix. Upstream
 *     uses several shapes for the same model; we collapse to the
 *     bare model id after the slash.
 *   - **`litellm_provider === 'openrouter'`** + key starting with
 *     `openrouter/` → `openrouter:<rest>` (strip the prefix).
 *     OpenRouter keys upstream are always `openrouter/<provider>/<model>`,
 *     which maps directly to our `openrouter:<provider>/<model>` form.
 *   - **Anything else** → `null` (filtered out). The
 *     owned-namespace gate catches most of this before the
 *     function is called.
 *
 * Exported for unit-test coverage of the key-shape edge cases. */
export function deriveNamePattern(
  upstreamKey: string,
  litellmProvider: string,
): string | null {
  // Alias hit wins. Manual overrides handle the awkward cases.
  const aliased = UPSTREAM_KEY_ALIASES[upstreamKey]
  if (aliased) return aliased

  const canonical = canonicalProvider(litellmProvider)
  if (!canonical) return null

  // Strip a leading `<litellmProvider>/` segment if present. Upstream
  // is inconsistent about whether the key carries the provider prefix
  // (OpenAI/Anthropic never do; Vertex/Gemini sometimes does). The
  // OpenRouter namespace is no longer handled here — its own
  // source owns it.
  if (canonical === 'google') {
    // Strip any of the known prefixes upstream uses for the same
    // Google model family. After stripping, the bare model id (e.g.
    // `gemini-2.0-flash`) becomes the model portion.
    let bare = upstreamKey
    for (const prefix of ['vertex_ai/', 'gemini/', 'vertex_ai-language-models/']) {
      if (bare.startsWith(prefix)) {
        bare = bare.slice(prefix.length)
        break
      }
    }
    if (!bare) return null
    return `google:${bare}`
  }

  if (canonical === 'mistral') {
    // Upstream keys are `mistral/<model>` — strip the prefix.
    const bare = upstreamKey.startsWith('mistral/')
      ? upstreamKey.slice('mistral/'.length)
      : upstreamKey
    if (!bare || bare.includes('/')) return null
    return `mistral:${bare}`
  }

  if (canonical === 'qwen') {
    // Upstream keys are `dashscope/<model>` — strip the prefix. The
    // brand name on our side is `qwen` (Dashscope is Alibaba's API for
    // serving Qwen, not a separate model family).
    const bare = upstreamKey.startsWith('dashscope/')
      ? upstreamKey.slice('dashscope/'.length)
      : upstreamKey
    if (!bare || bare.includes('/')) return null
    return `qwen:${bare}`
  }

  // openai / anthropic — keys are bare. Reject keys that contain `/`
  // for these providers; that shape would indicate a sub-route the
  // converter doesn't understand and the row should round-trip
  // through the alias table instead.
  if (upstreamKey.includes('/')) return null
  return `${canonical}:${upstreamKey}`
}

/**
 * Walk the upstream payload down to the models we recognize.
 *
 * Applies the four gates that decide whether an entry is one of ours at
 * all, and nothing about price:
 *   - the `sample_spec` documentation entry is dropped,
 *   - entries whose `mode` isn't one we admit (image generation, audio
 *     transcription, moderation — see `ACCEPTED_MODES`; `chat` and
 *     `embedding` are admitted),
 *   - entries whose `litellm_provider` isn't one we route through
 *     (Bedrock, Azure — filtered to keep the admin UI focused on models
 *     ottotester actually uses),
 *   - names the alias table cannot derive, and repeats of a name already
 *     yielded (upstream carries some models under several keys;
 *     first-write wins).
 *
 * Extracted so `convertUpstreamToRows` and `listUpstreamNamePatterns`
 * cannot drift apart on what counts as one of our models.
 */
function* eachListedModel(
  upstream: UpstreamPriceMap,
  owned: ReadonlySet<string>,
): Generator<{ namePattern: string; entry: UpstreamPriceEntry }> {
  const seen = new Set<string>()

  for (const [key, raw] of Object.entries(upstream)) {
    if (key === 'sample_spec') continue
    if (typeof raw !== 'object' || raw === null) continue
    const entry = raw as UpstreamPriceEntry

    // Mode gate — admit chat + embedding, drop image / audio /
    // etc. A missing `mode` is treated as eligible (some upstream rows
    // omit it for plain chat models). See `ACCEPTED_MODES`.
    if (entry.mode && !ACCEPTED_MODES.has(entry.mode)) continue

    // Provider gate — only the direct providers LiteLLM owns for us.
    // The check is against the raw upstream `litellm_provider` string
    // (`openai`, `anthropic`, `gemini`, `vertex_ai-language-models`,
    // `mistral`, `dashscope`); `canonicalProvider` then translates the
    // synonyms (`gemini`/`vertex_ai-language-models` → `google`,
    // `dashscope` → `qwen`).
    // OpenRouter is excluded here; its own source ingests it.
    const provider = entry.litellm_provider
    if (typeof provider !== 'string' || !owned.has(provider)) continue

    const namePattern = deriveNamePattern(key, provider)
    if (!namePattern) continue

    // Dedup: upstream sometimes carries the same model under multiple
    // keys (different aliases). First-write wins (deterministic given
    // the upstream's iteration order, which is alphabetical in JSON
    // object insertion order). Without dedup the seeder would warn
    // about every duplicate as a "constraint conflict".
    if (seen.has(namePattern)) continue
    seen.add(namePattern)

    yield { namePattern, entry }
  }
}

/**
 * Every model this payload listed and we recognize, priced or not.
 *
 * Shares `eachListedModel` with the converter below rather than repeating
 * the four gates, because the two answers have to agree: a name here that
 * the converter would not recognize would stamp a row as checked that the
 * refresh never looked at.
 *
 * The difference from the converter's output is the price gates. A model
 * listed with no usable rate yields no row to write and still belongs
 * here, because it WAS checked and the answer was empty. Without this the
 * catalog would show a price-less model as unchecked forever.
 */
export function listUpstreamNamePatterns(
  upstream: UpstreamPriceMap,
  owned: ReadonlySet<string> = RATE_CARD_NAMESPACES,
): string[] {
  return [...eachListedModel(upstream, owned)].map(m => m.namePattern).sort()
}

/**
 * Convert the full upstream JSON into the per-row shape the boot seeder
 * consumes. Takes the recognized models from `eachListedModel` and drops
 * the ones it cannot price: an entry with NEITHER an
 * `input_cost_per_token` nor an `output_cost_per_token` (some upstream
 * rows describe context windows without any rate). A row with only ONE
 * of the two is kept — see the single-direction rate gate below.
 *
 * The output is deterministic given the same input — sorted by
 * `namePattern` so the vendored seed file's git diff stays reviewable
 * when the bootstrap-refresh script regenerates it. Without sort the
 * diff would shuffle randomly on every upstream regen.
 */
export function convertUpstreamToRows(
  upstream: UpstreamPriceMap,
  owned: ReadonlySet<string> = RATE_CARD_NAMESPACES,
): ConvertedPricingRow[] {
  const rows: ConvertedPricingRow[] = []

  for (const { namePattern, entry } of eachListedModel(upstream, owned)) {
    // Single-direction rate gate. A model may bill on only ONE
    // token dimension — embeddings have an input rate but no output
    // rate. Classify each rate field into absent / invalid / value:
    //   - A PRESENT-but-invalid rate (negative, non-numeric, non-finite)
    //     is corrupt upstream data for this model — drop the whole row
    //     rather than coerce garbage to 0 and silently underprice.
    //   - Require AT LEAST ONE real rate, so a truly rate-less
    //     context-window entry (both absent) is still dropped.
    //   - An ABSENT rate is coerced to 0 (the genuine single-direction
    //     case). An embedding row lands as `inputCentsPer1M > 0,
    //     outputCentsPer1M = 0`. Downstream cost math already tolerates
    //     a 0 rate (`completionTokens = 0` → 0 output cost), so an
    //     input-only row is safe for every consumer — no embedding
    //     special-casing.
    const input = classifyRate(entry.input_cost_per_token)
    const output = classifyRate(entry.output_cost_per_token)
    if (input.kind === 'invalid' || output.kind === 'invalid') continue
    if (input.kind === 'absent' && output.kind === 'absent') continue

    const row: ConvertedPricingRow = {
      namePattern,
      provider: null,
      inputCentsPer1M: input.kind === 'value' ? input.cents : 0,
      outputCentsPer1M: output.kind === 'value' ? output.cents : 0,
    }
    const cacheWrite = usdPerTokenToCentsPer1M(entry.cache_creation_input_token_cost)
    const cacheRead = usdPerTokenToCentsPer1M(entry.cache_read_input_token_cost)
    if (cacheWrite !== null) row.cacheWriteCentsPer1M = cacheWrite
    if (cacheRead !== null) row.cacheReadCentsPer1M = cacheRead
    // Image-input capability — only stamp when upstream stated it, so
    // "unknown" stays undefined rather than a fabricated false.
    if (typeof entry.supports_vision === 'boolean') row.imageInput = entry.supports_vision
    // Frontier inputs — same "only stamp when upstream stated it" rule.
    if (typeof entry.supports_reasoning === 'boolean') row.reasoning = entry.supports_reasoning
    if (typeof entry.deprecation_date === 'string') row.deprecationDate = entry.deprecation_date
    if (typeof entry.max_input_tokens === 'number' && Number.isFinite(entry.max_input_tokens))
      row.maxInputTokens = entry.max_input_tokens
    // Tool-calling and structured-output capabilities — same
    // only-stamp-when-stated rule, because absent must stay unknown rather
    // than becoming a fabricated `false`.
    if (typeof entry.supports_function_calling === 'boolean')
      row.toolCallingUpstream = entry.supports_function_calling
    if (typeof entry.supports_response_schema === 'boolean')
      row.structuredOutputUpstream = entry.supports_response_schema
    // Reasoning-effort reducibility is DERIVED, not passed through: upstream
    // has no single "effort is controllable" flag, only per-level ones. Either
    // down-side level means the budget can be reduced. `xhigh` / `max` are not
    // consulted — they turn reasoning UP, so treating them as evidence would
    // invert the signal (and they are the better-populated flags, which is the
    // trap). Stays unknown when the upstream states neither.
    // Any stated `true` is decisive — one way to reduce effort is enough.
    // But a stated `false` is only decisive when EVERY down-side flag is
    // present: `{ none: false }` with `minimal` absent must stay unknown,
    // because the absent flag could be `true` upstream. Collapsing that to
    // `false` would invent a definitive answer from partial information,
    // which is exactly what the absent-means-unknown contract forbids.
    const downSide = [
      entry.supports_none_reasoning_effort,
      entry.supports_minimal_reasoning_effort,
    ]
    if (downSide.some(v => v === true)) {
      row.reasoningEffortReducibleUpstream = true
    } else if (downSide.every(v => typeof v === 'boolean')) {
      row.reasoningEffortReducibleUpstream = false
    }

    rows.push(row)
  }

  // Sort for deterministic output. The vendored JSON's git diff stays
  // reviewable when the CI job opens a refresh PR.
  rows.sort((a, b) => (a.namePattern < b.namePattern ? -1 : a.namePattern > b.namePattern ? 1 : 0))
  return rows
}
