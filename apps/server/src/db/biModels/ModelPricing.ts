/**
 * ModelPricing — per-model rate-card entries used by the cost rollup
 * at run-end materialization. Mongo-canonical: rates live in Mongo and
 * are edited via the admin pricing surface or `mongosh` without
 * requiring a code redeploy.
 *
 * Seed flow: on every boot, the seeder reads the vendored
 * `apps/server/data/model-prices-seed.json` file (refreshed daily
 * from upstream rate-card data by a GitHub Actions workflow that
 * opens a PR with the diff). Each entry upserts when no row exists
 * OR when the existing row carries `_source: 'litellm'`. No row can
 * be held back from its own source's refresh: the pin that once did
 * that, and the admin route that set it, are gone.
 *
 * Discovery flow: `ensureModelPriced(modelSpec, source)` is
 * called at boot for every `<AGENT>_MODEL` env var and at run time
 * from `resolveAgentConfig`. On a miss, it upserts a placeholder
 * row with `_unpriced: true`, `_source: 'discovery'`, and
 * `discoveredAt` / `discoveredSource` so the operator can see the
 * gap in the admin UI and either fill in real rates or wait for the
 * next upstream refresh to pick the model up.
 *
 * The `scripts/syncModelPricing.ts` job reads this collection and
 * upserts each entry into Phoenix via GraphQL so the two sinks stay
 * aligned without manual UI clicks. Phoenix's UI is no longer the
 * canonical place to enter rates.
 *
 * Lookup semantics: at rollup time, the materialization helper looks
 * up pricing by `(provider, namePattern)` with exact-string equality
 * against the canonical `provider:model` spec.
 *
 * Phoenix sync: `namePattern` is sent to Phoenix as a regex. Real
 * model specs contain regex metacharacters that need escaping —
 * notably `.` in `claude-3.5-sonnet` and `/` in
 * `openrouter:anthropic/...` (technically literal in regex but worth
 * being explicit). The sync script (`scripts/syncModelPricing.ts`)
 * applies regex escaping before pushing to Phoenix so a `.` matches
 * a literal dot and not "any character." The stored Mongo value
 * stays unescaped because our internal lookup is `===`, not regex.
 *
 * `effectiveFrom` is captured so the table can hold historical price
 * changes once we need them — but the run rollup persists
 * `costCents` AT materialization time, so a later price change does
 * NOT retroactively change historical `RunMetrics` figures.
 *
 * Lazy model accessor: see `RunMetrics.ts` for the rationale.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'

/**
 * The catalogs that own priced rows, and the only ids a refresh may stamp.
 *
 * **Declared once, here, because the persisted enum below is the real
 * constraint.** The runner, the row builder, the repository input and this
 * schema all used to write this union out separately, so adding a catalog
 * meant finding four copies. Now they consume this.
 *
 * **Adding a catalog is two edits, not one.** This list, and its entry in
 * `infrastructure/bi/modelCatalog/sources.ts`. The second edit is
 * unavoidable: `_source` is persisted with an enum, and widening it to a
 * plain string to save the edit would drop the guard that stops a typo
 * writing an unreachable provenance onto a live row.
 */
export const CATALOG_SOURCE_IDS = ['litellm', 'openrouter', 'ottocloud'] as const
export type CatalogSourceId = (typeof CATALOG_SOURCE_IDS)[number]

/**
 * Every provenance a row may carry, catalogs plus the two a refresh never
 * writes.
 *
 * `discovery` marks a placeholder row created when an agent named a model
 * nothing had priced. `override` is no longer written by ANYTHING and is
 * kept only so a database that has not booted this version can still hold,
 * and be migrated off, the rows it left behind.
 */
export const PRICING_SOURCE_IDS = [...CATALOG_SOURCE_IDS, 'override', 'discovery'] as const
export type PricingSourceId = (typeof PRICING_SOURCE_IDS)[number]

export interface IModelPricing extends Document<string> {
  _id: string

  /** Exact-string match for our internal cost lookup AND regex pattern
   * for Phoenix's rate-card match. We deliberately keep these the
   * same value: the canonical model spec (`openrouter:anthropic/claude-haiku-4.5`).
   * Phoenix's "regex" interpretation of an exact spec is harmless —
   * regex metacharacters are absent from the spec shape we emit. */
  namePattern: string

  /** Provider scope. Matches `gen_ai.system` / `ai.model.provider` on
   * spans. `null` means "match any provider" (Phoenix's blank-provider
   * semantics). For our internal lookup, `null` means "match any" too. */
  provider: string | null

  /** Cents per 1,000,000 input (prompt) tokens. Integer. */
  inputCentsPer1M: number
  /** Cents per 1,000,000 output (completion) tokens. Integer. */
  outputCentsPer1M: number
  /** Cents per 1,000,000 cache-write tokens (Anthropic's
   * `cache_creation_input_tokens`). Optional — when absent the cost
   * computation falls back to 1.25× `inputCentsPer1M`, matching
   * Anthropic's published prompt-cache-write multiplier. Override
   * explicitly for providers with different multipliers (OpenAI's
   * prompt caching, for instance, is read-only with no separate
   * write rate). Phoenix's rate-card schema does NOT carry this —
   * the sync script only pushes input + output. Cost computation in
   * Mongo is the canonical figure; Phoenix's UI shows an approximate
   * cost based on input + output only. */
  cacheWriteCentsPer1M?: number
  /** Cents per 1,000,000 cache-read tokens (Anthropic's
   * `cache_read_input_tokens`, OpenAI's `cached_tokens`). Optional
   * — when absent, falls back to 0.1× `inputCentsPer1M`, matching
   * Anthropic's published prompt-cache-read discount. */
  cacheReadCentsPer1M?: number

  /** When this price became effective. The Phoenix sync passes this
   * as `startTime` on the rate card. v1 doesn't yet branch on history;
   * historical-price queries would filter by this field. */
  effectiveFrom: Date

  /** Model capability: does this model accept image input? The
   * one capability modeled today — read by `getModelCapabilities` to gate
   * whether a caller may send image content blocks (screenshots) to this
   * model. Populated from the upstream sync (LiteLLM `supports_vision`,
   * OpenRouter `architecture.input_modalities`). Absent / `undefined` is
   * treated as `false` (fail-safe) by consumers.
   *
   * This is the UPSTREAM value. An operator who knows better writes
   * `imageInputOverride` instead, and every reader resolves the pair
   * through `resolveEffectiveCapability`. The name lacks the `Upstream`
   * suffix its `toolCalling` sibling carries only because it predates
   * that pattern; renaming a populated field
   * buys nothing but a migration. */
  imageInput?: boolean

  /** An operator's correction of `imageInput`.
   *
   * Written only by the capability route, which cannot touch a rate. It
   * took this over when the price edit was removed: that edit carried the
   * vision flag as a passenger, so removing it would have removed the only
   * way to fix a model the catalog describes wrongly.
   *
   * A refresh never clears this. That is the whole point of a field-level
   * correction: upstream stays authoritative about itself, the operator
   * stays authoritative about the correction, and neither erases the
   * other. */
  imageInputOverride?: boolean

  /** Derived-Frontier inputs, populated from the upstream sync.
   * They feed `deriveFrontierSet` — reasoning + vision + not-deprecated +
   * current-generation context window (the recency signal price can't give)
   * + top price band per provider. All optional; absent reads as
   * unknown/ineligible. Not admin-editable (unlike `imageInput`) — they're a
   * pure sync-fed classification.
   *
   * Sources, per field:
   *   - `reasoning` — LiteLLM `supports_reasoning`, OR OpenRouter's
   *     `supported_parameters` containing `reasoning`. Two
   *     producers, and the refresh order decides, exactly as it already
   *     does for `toolCallingUpstream`. Before that only LiteLLM wrote
   *     it, which left 148 models OpenRouter had explicitly described
   *     reading as unknown.
   *   - `deprecationDate` / `maxInputTokens` — LiteLLM
   *     `deprecation_date` / `max_input_tokens`.
   *
   * Distinct from `reasoningEffortReducibleUpstream` below, which asks
   * whether that thinking can be turned DOWN. A model can reason without
   * being reducible, and that shape is the risky one for a token-capped
   * agent loop. */
  reasoning?: boolean
  deprecationDate?: string
  maxInputTokens?: number

  /** Tool-calling support — whether the model can call tools at
   * all. Load-bearing in a way `imageInput` is not: the planner, generator
   * and healer are agent loops that only progress by calling tools, so a
   * model without this cannot drive them. The agent capability check
   * gates on it.
   *
   * **Three states, and `undefined` must NOT collapse to `false`.** The
   * upstream only states a capability when it knows it, so absent means
   * *unknown*, not unsupported. `imageInput`'s fail-safe (absent → treat as
   * `false`) is right for content routing — skipping a screenshot degrades
   * safely — and wrong here, where treating unknown as unsupported would
   * block runs against models that work fine. Only a positively-reported
   * `false` gates anything.
   *
   * `*Upstream` is what the catalog reported; `*Override` is what an
   * operator asserted when the catalog is wrong. Read them through
   * `resolveEffectiveCapability` (`getModelCapabilities.ts`) — never
   * re-derive `override ?? upstream` at a call site.
   *
   * **The override is FIELD-level on purpose.** It must never be written
   * by moving the row to a source no refresh looks for, which would
   * strand it: correcting one
   * capability would silently stop the row's pricing refreshes too. */
  toolCallingUpstream?: boolean
  toolCallingOverride?: boolean

  /** What the community model list says, kept apart from the row's own
   * source so neither refresh ever erases the other. Read after the row's
   * own value and before its siblings', through `effectiveCapabilities`.
   * Each good community refresh replaces all four: a value the list drops
   * is cleared. Never a price, never ownership. */
  toolCallingCommunity?: boolean
  reasoningCommunity?: boolean
  imageInputCommunity?: boolean
  maxInputTokensCommunity?: number

  /** Structured-output support, from LiteLLM `supports_response_schema`
   * / OpenRouter `structured_outputs`. **Ingested with no consumer, deliberately.**
   * Enforcing it is deferred: `callLlm` hands a `schema` call to the AI SDK's
   * `generateObject` without setting `mode`, so the SDK picks native-schema,
   * JSON-mode or tool-mode per provider — meaning this flag is not provably the
   * capability our calls depend on. Storing it costs nothing and avoids a second
   * ingestion pass later; gating on it needs an empirical check first. */
  structuredOutputUpstream?: boolean

  /** Whether the model's reasoning effort can be turned DOWN.
   *
   * Distinct from `reasoning` above, and the distinction is the point: every
   * LLM call is capped at `MAX_COMPLETION_TOKENS` (32768 by default, applied
   * in the shared LLM gate), so a model that reasons into that
   * budget and cannot be told to reason less can spend the whole cap thinking
   * and never reach its tool call. Observed in prod run `850a48a9` — the
   * healer on a reasoning model with no effort control returned exactly
   * 4 × 4096 completion tokens across 4 calls, back when the cap was 4096 and
   * applied only in the agent runner.
   *
   * Advisory only (reasoning is never a gate), so it is
   * **upstream-only with no override**: an override would change a badge and
   * nothing else. Derived from the DOWN-side signals only — LiteLLM
   * `supports_none_reasoning_effort` / `supports_minimal_reasoning_effort`, or
   * OpenRouter `reasoning_effort`. NOT from `supports_xhigh_reasoning_effort`
   * / `supports_max_reasoning_effort`, which describe turning reasoning UP and
   * are the better-populated (hence easier to grab by mistake) flags. */
  reasoningEffortReducibleUpstream?: boolean

  /** When a refresh last saw this row upstream.
   *
   * Row-level rather than per-field on purpose: a per-field
   * `toolCallingObservedAt` could not distinguish "upstream has never
   * mentioned this model" from "upstream was checked and stayed silent
   * about this flag" — both leave it unset. One row-level timestamp
   * answers the question actually asked: how fresh is this?
   *
   * It moves whenever the refresh saw the model, not only when something
   * about it changed. Those are different questions and `updatedAt`
   * already answers the second one. A price that has not moved in ten
   * weeks looks abandoned when the only date on the row is the date it
   * last changed; this is the field that says somebody checked on Tuesday
   * and upstream still says the same number.
   *
   * Folded in two earlier fields that both meant this. `capabilitiesObservedAt`
   * was named for the one thing it was first needed for.
   * `_lastSeenUpstream` meant the same thing but was written only by
   * the OpenRouter pass, and skipped whenever the retirement breaker tripped,
   * even though prices had been updated. Three dates that must agree forever
   * are three chances to disagree. */
  lastCheckedAt?: Date

  /** Placeholder flag. `true` when the row was auto-inserted
   * by `ensureModelPriced` after a model was configured (env var or
   * per-run override) but no rate-card entry existed. The admin UI
   * surfaces these as "discovered — needs pricing." Cleared
   * automatically when both rates become positive (set by the seed
   * upsert or admin save).
   *
   * Lookup behavior: an `_unpriced: true` row participates in
   * `lookupPricingFromRows` like any other — but with zero rates it
   * contributes `0` to the cost rollup, same as a "no row" miss.
   * The flag's value is purely for the admin surface. */
  _unpriced?: boolean

  /** Provenance of the row. Tells
   * the refresh flow which source owns the row, so a refresh only ever
   * updates rows from its OWN source: a LiteLLM refresh updates
   * `_source: 'litellm'` rows, an OpenRouter refresh updates
   * `_source: 'openrouter'` rows. `'discovery'` rows, and rows owned by
   * the other source, are left alone either way. The two upstream sources
   * are non-overlapping by namespace —
   * OpenRouter was dropped from the LiteLLM converter so
   * `openrouter:*` rows are owned solely by the OpenRouter source.
   *
   * The literal vendor strings (`'litellm'`, `'openrouter'`) appear
   * here at the boundary between an upstream vendor and our internal
   * abstractions — the same way an SDK boundary names its vendor.
   * Internal abstractions (`ensureModelPriced`, the converter
   * functions) stay vendor-neutral; only these provenance strings and
   * the source URL constants carry the vendor name. */
  _source?: PricingSourceId
  // `'override'` is a value NOTHING WRITES any more. It marked a row an
  // operator had hand-priced, which put it at a source no refresh looks for
  // and froze it there. The route that set it is gone and the boot migration
  // moves the last four rows off it.
  //
  // It stays in the union and in the enum below on purpose. A database that
  // has not booted this version yet still holds rows carrying it, and an enum
  // that rejected the value would make exactly those rows unwritable — the
  // migration that fixes them included. Read it as a legacy value the data
  // may still contain, never as a state anything may put a row into.

  /** Timestamp the discovery happened. Set only for
   * `_source: 'discovery'` rows so the admin UI can sort
   * unpriced-needs-attention rows newest-first. Cleared (or
   * preserved alongside) on admin save — the timestamp is a
   * forensic record of when the model first appeared in
   * configuration. */
  /** When the model was first listed by its upstream catalog.
   *
   * Named `listedAt`, not `releasedAt`, on purpose: OpenRouter's `created` is
   * when THEY listed it, which is a good proxy for a vendor release but is not
   * the same thing — a model added to OpenRouter months after launch carries
   * the later date. Operators see it as "Added" for the same reason.
   *
   * OpenRouter-only. LiteLLM publishes no release or creation date at all (its
   * sole date field is `deprecation_date`), so this stays undefined on
   * `litellm` rows rather than being guessed at. */
  listedAt?: Date

  /**
   * When the supplier this row is named for last listed the model to this
   * install, from that supplier's own model list read with the install's
   * key. Absent means the last complete listing omitted it, or the supplier
   * has never been listed.
   *
   * Not `listedAt`, which is when the catalog first published the model,
   * and not `lastCheckedAt`, which says a price was checked. This one
   * answers "can this install call it", and it is set and cleared only by
   * the listing step, never by a price write.
   */
  listedBySupplierAt?: Date

  /**
   * When this model stopped being offered upstream. Absent means the
   * row is live.
   *
   * A retired row is hidden from the catalog but NOT deleted: it stays in
   * Mongo so an already-recorded run's cost still resolves, so an operator
   * rate set on it survives, and so a model OpenRouter re-lists comes back as
   * itself rather than as a fresh row.
   */
  _retiredAt?: Date

  /**
   * Why it retired.
   *
   * `'delisted'` — absent from OpenRouter's catalog for two consecutive
   * refreshes. `'noFixedPrice'` — still listed, but upstream now reports a
   * negative rate, its marker for a router that picks a model per request and
   * therefore has no quotable price. The distinction is what lets the
   * assignment screens tell an operator which of the two happened, instead of
   * the generic "not in the model catalog".
   */
  _retiredReason?: 'delisted' | 'noFixedPrice'

  /**
   * Consecutive complete refreshes this model has been absent from.
   * Retirement happens at two, not one: a truncated-but-parseable upstream
   * response looks exactly like a mass delisting, and one bad page should not
   * empty the catalog.
   *
   * Cleared the moment the model reappears. Left untouched by a pass whose
   * retirement step was circuit-broken — otherwise the bad page still advances
   * the count and the next pass retires on it, defeating the breaker.
   */
  _missedRefreshes?: number

  discoveredAt?: Date

  /** Free-text label for the call site that triggered discovery.
   * Examples: `'boot-scan:PLANNER_MODEL'`,
   * `'resolveAgentConfig:planner'`. Helps an operator trace
   * which configuration knob produced the unpriced model so they
   * can either populate rates or remove the configuration. */
  discoveredSource?: string

  /** Proposed input rate from the most recent LiteLLM refresh that
   * tripped the >10x swing guard. Set when the converter
   * produced a new rate but the per-row change exceeded the
   * suspect threshold. Cleared on admin approve (after writing it
   * to `inputCentsPer1M`) or admin reject (live rate kept as-is).
   *
   * Subsequent refreshes that propose a new value for an already-
   * pending row overwrite this field, so the admin always sees the
   * latest upstream number rather than a stale snapshot. */
  pendingInputCentsPer1M?: number
  /** Companion pending field for the output rate. */
  pendingOutputCentsPer1M?: number
  /** Companion pending field for the cache-read rate (optional;
   * present only when the upstream payload carried one). */
  pendingCacheReadCentsPer1M?: number
  /** Companion pending field for the cache-write rate (optional;
   * present only when the upstream payload carried one). */
  pendingCacheWriteCentsPer1M?: number
  /** Timestamp the most recent suspect swing was detected. Drives
   * the admin pricing page's "needs review" banner count and lets
   * the operator sort pending swings newest-first. */
  pendingProposedAt?: Date

  createdAt: Date
  updatedAt: Date
}

const ModelPricingSchema = new Schema<IModelPricing>(
  {
    _id: { type: String, required: true },
    namePattern: { type: String, required: true },
    provider: { type: String, default: null },
    inputCentsPer1M: { type: Number, required: true },
    outputCentsPer1M: { type: Number, required: true },
    cacheWriteCentsPer1M: Number,
    cacheReadCentsPer1M: Number,
    effectiveFrom: { type: Date, required: true, default: Date.now },
    // Model capability — image input. Optional; absent reads as
    // false. Populated by the pricing sync from upstream modality data.
    imageInput: { type: Boolean, default: undefined },
    // Derived-Frontier inputs — reasoning capability, retirement date,
    // context window. Optional, sync-fed, not admin-editable. `reasoning`
    // has two producers (LiteLLM `supports_reasoning` and
    // OpenRouter `supported_parameters`); the other two are LiteLLM only.
    reasoning: { type: Boolean, default: undefined },
    deprecationDate: { type: String, default: undefined },
    maxInputTokens: { type: Number, default: undefined },
    // Capability flags. `default: undefined` on every one is load-bearing,
    // not stylistic: a schema default of `false` would fabricate "known
    // unsupported" for every model the upstream is silent about, and the
    // capability check gates on a positively-reported `false`. Unknown
    // must stay unknown.
    toolCallingUpstream: { type: Boolean, default: undefined },
    toolCallingOverride: { type: Boolean, default: undefined },
    // The operator's correction of `imageInput`, which arrived
    // here when the price edit that used to carry it was removed. Same
    // `default: undefined` reasoning as its siblings.
    imageInputOverride: { type: Boolean, default: undefined },
    // Community details. Written only by their own refresh, which sets and
    // clears these four and nothing else.
    toolCallingCommunity: { type: Boolean, default: undefined },
    reasoningCommunity: { type: Boolean, default: undefined },
    imageInputCommunity: { type: Boolean, default: undefined },
    maxInputTokensCommunity: { type: Number, default: undefined },
    structuredOutputUpstream: { type: Boolean, default: undefined },
    reasoningEffortReducibleUpstream: { type: Boolean, default: undefined },
    lastCheckedAt: { type: Date, default: undefined },
    // Discovery / refresh / override flags. All optional — legacy
    // rows that predate them will simply not carry them, and the seed
    // upsert treats "missing _source" the same as "not 'litellm'" (i.e.
    // leave it alone, don't overwrite). The discovery path explicitly
    // sets `_source: 'discovery'` and `_unpriced: true` on insert.
    _unpriced: { type: Boolean, default: undefined },
    _source: { type: String, enum: [...PRICING_SOURCE_IDS], default: undefined },
    listedAt: { type: Date, default: undefined },
    listedBySupplierAt: { type: Date, default: undefined },
    // Retirement. All optional, so every existing row reads as live —
    // which is correct until a refresh says otherwise. Nothing is deleted; a
    // retired row is hidden from the catalog and still answers price lookups.
    _retiredAt: { type: Date, default: undefined },
    _retiredReason: { type: String, enum: ['delisted', 'noFixedPrice'], default: undefined },
    _missedRefreshes: { type: Number, default: undefined },
    discoveredAt: { type: Date, default: undefined },
    discoveredSource: { type: String, default: undefined },
    // Pending-review fields. All optional; absent on a row that
    // has no current suspect swing. The refresh path sets them in a
    // single $set; admin approve / reject $unsets them.
    pendingInputCentsPer1M: { type: Number, default: undefined },
    pendingOutputCentsPer1M: { type: Number, default: undefined },
    pendingCacheReadCentsPer1M: { type: Number, default: undefined },
    pendingCacheWriteCentsPer1M: { type: Number, default: undefined },
    pendingProposedAt: { type: Date, default: undefined },
    createdAt: { type: Date, required: true, default: Date.now },
    updatedAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'modelPricing' },
)

// Unique compound: (namePattern, provider). Two rows with the same
// pattern but different providers are legitimate (e.g.,
// `claude-haiku-4-5` priced one way for `anthropic`, another for
// `openrouter`). Two with both equal is a duplicate. The
// `provider: null` case still uses this index — Mongo treats `null`
// as a value, so "any-provider" rows dedupe on `namePattern` alone
// (only one any-provider row per pattern, which is the right
// constraint).
ModelPricingSchema.index({ namePattern: 1, provider: 1 }, { unique: true })

let _model: Model<IModelPricing> | null = null

export function getModelPricingModel(): Model<IModelPricing> {
  if (!_model) {
    _model = getBiConnection().model<IModelPricing>('ModelPricing', ModelPricingSchema)
  }
  return _model
}
