/**
 * Embedding primitive.
 *
 * Entity-agnostic embedding plumbing — extracted from
 * `domain/hints/retrieval/embed.ts` as part of factoring out the
 * concerns that are *truly* infrastructure (provider init, env
 * resolution, batch chunking, the underlying `embed()` call) from the
 * concerns that are domain (per-entity text formatters, return-type
 * aliases for upsert paths).
 *
 * Applying the project's layering test ("would a different system
 * replicate this module nearly verbatim, just renamed?") — yes for
 * everything in this file: `embedText(s) → vector` is the same call
 * a different product would make under a different name. The
 * per-entity adapters (`buildHintEmbedText`, `buildCandidateEmbedText`)
 * stay in their respective `domain/<entity>/retrieval/embed.ts`
 * files as thin wrappers over the primitives here. (Wildcard avoided
 * in the path literal — `* /` in a JSDoc block closes the comment.)
 *
 * Provider plumbing mirrors `infrastructure/llm/index.ts` (generation
 * provider) but uses a SEPARATE provider instance so the embedding
 * model can be swapped (different API key, different proxy URL,
 * different vendor entirely) without touching LLM call paths. The
 * env vars at every layer follow the canonical → legacy fallback
 * pattern with warn-once on the legacy name:
 *
 *   API key:  DEFAULT_EMBEDDING_API_KEY  → OPENAI_EMBEDDING_API_KEY (legacy)
 *                                        → OPENAI_API_KEY (generation reuse)
 *   Base URL: DEFAULT_EMBEDDING_BASE_URL → OPENAI_EMBEDDING_BASE_URL (legacy)
 *                                        → OPENAI_BASE_URL (generation reuse)
 *                                        → https://api.openai.com/v1
 *   Model:    EMBEDDING_MODEL            → HINT_EMBEDDING_MODEL (legacy)
 *                                        → second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16
 *   Dims:     EMBEDDING_DIMENSIONS       → HINT_EMBEDDING_DIMENSIONS (legacy)
 *                                        → 384
 *
 * The `HINT_EMBEDDING_*` legacy names existed because hints was the
 * sole consumer before candidates; they're kept as a soft-deprecated
 * fallback so existing deployments don't need to migrate the day
 * candidates ships.
 *
 * Failure policy:
 *   `embedText` throws on API failure. `tryEmbedText` is the
 *   best-effort wrapper that catches and returns null so callers can
 *   set `pendingEmbed: true` on their domain doc instead of failing
 *   the write. Backfill picks up the stragglers later.
 *
 * Usage accounting:
 *   Both `embedText` and `embedTextsMany` accept an OPTIONAL
 *   `LlmUsageSink`. When present, the primitive captures the AI SDK's
 *   `result.usage.tokens` (input-only — embeddings have no completion
 *   side) and records it under the model ACTUALLY used for the call.
 *   The sink is best-effort and strictly decoupled from the embed
 *   result: no sink is a valid mode (byte-identical to an embed without
 *   capture), and a sink that throws never affects the returned vector.
 *   Accounting failures are logged but throttled so a million-item
 *   backfill can't emit a million identical lines.
 */
import { embed, embedMany } from 'ai'
import {
  apiKeyFor,
  baseUrlFor,
  readSetting,
  EMBEDDING_API_KEY_NAMES,
  EMBEDDING_BASE_URL_NAMES,
  EMBEDDING_MODEL_NAMES,
  EMBEDDING_DIMENSIONS_NAMES,
} from '@server/infrastructure/llm/supplierSettings.js'
import {
  wireModelId,
  embeddingReadsBaseUrl,
  supplierCanEmbed,
} from '@server/infrastructure/llm/modelClients.js'
import { BARE_SPEC_PROVIDER } from '@server/infrastructure/llm/modelSpec.js'
import {
  embeddingModel as buildEmbeddingModel,
  assertSupplierCanEmbed,
  knownSuppliers,
  type EmbeddingClient,
  type SupplierConfig,
  type SupplierId,
} from '@server/infrastructure/llm/modelClients.js'
import type { LlmUsageSink } from '@server/infrastructure/llm/usageSink.js'
import type { NormalizedUsage } from '@server/infrastructure/llm/usage.js'
import { extractReportedCostCents } from '@server/infrastructure/llm/usage.js'
import { monotonicNowMs, elapsedSinceMark } from '@server/infrastructure/spanTiming.js'

/**
 * The name embedding spend is attributed to in the per-agent rollup.
 * One fixed name rather than per-caller names: the operator's
 * question is "what is this unlabeled spend?", and `embedding` answers
 * it — per-caller names would invent a taxonomy ahead of a need.
 *
 * Exported so the drill-down's display order and the coverage guard
 * name the same string this module records under. A copy in either
 * place is how the row would silently go back to tailing the table as
 * an unrecognized name.
 */
export const EMBEDDING_AGENT = 'embedding'

/**
 * The model embeddings come from when nothing is configured.
 *
 * Runs on the machine, in the `embeddings` container, so an install needs no
 * embedding key and no account.
 *
 * This value is the vector's identity: it is stored beside every vector and is
 * what retrieval filters on, so it must name one exact set of weights and stay
 * stable. It is also the `model` name the engine sends in each request, but the
 * bundled server runs in single-model mode (`-m`, see `tools/embeddings/Dockerfile`)
 * and serves its one loaded model regardless of the requested name -- so this
 * is a free, stable identifier we chose, not something the server enforces.
 *
 * The model is all-MiniLM-L6-v2 (an F16 GGUF), chosen by measuring six models
 * against this corpus; see ADR 0035. The id names that exact GGUF (source repo
 * and quant), whose bytes are pinned by fingerprint in `tools/embeddings/Dockerfile`.
 */
const DEFAULT_EMBEDDING_MODEL = 'second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16'

/** How wide {@link DEFAULT_EMBEDDING_MODEL}'s vectors are. Must agree
 * with the model: the rankers fail closed on a width mismatch, which is
 * safe and silent, so a wrong value here reads as "no results" rather
 * than as a misconfiguration. */
const DEFAULT_EMBEDDING_DIMENSIONS = 384

/** What a call to the bundled server costs: nothing, because it runs on
 * the user's own machine (see `servedByBundledServer` for which calls
 * count). Recorded as the call's reported cost
 * so the tracker takes it as a known figure. Left unreported, the tracker
 * looks for a price-list row, finds none (no price list carries a model
 * that runs locally), and warns on every run. */
const BUNDLED_COST_CENTS = 0


/**
 * A per-model number, resolved against whichever embedding model is
 * actually configured.
 *
 * **Why this exists.** A cosine threshold belongs to the model that
 * produced the vectors, not to the system using them. The same 0.88 that
 * flags 2% of a corpus under one model flags 40% under another, and
 * ADR 0035 has the measurements. Before this, the thresholds were bare
 * constants, so switching the embedding model left two numbers behind
 * that nothing checked and nothing could notice was wrong.
 *
 * **Why the fallback is deliberately high.** For a model nobody has
 * measured we cannot know the right value, and the two ways of being
 * wrong are not symmetric. Too high under-dedups, which shows up as
 * duplicates somebody can see and delete. Too low deletes silently, and
 * on the hint path there is no judge to catch it. So err high, and say
 * so once.
 *
 * Lives here rather than in either domain module because both need it
 * with different numbers, and because knowing which model is active is
 * this module's job. Callers own their own data.
 */
const warnedUnmeasured = new Set<string>()

export function perModelValue(
  byModel: Readonly<Record<string, number>>,
  unmeasuredFallback: number,
  label: string,
): number {
  const model = resolveEmbeddingModel()
  const known = byModel[model]
  if (known !== undefined) return known
  // Delimited, not concatenated: `label + model` lets ('ab','c') and
  // ('a','bc') share a key, which would silence a warning that never
  // fired.
  const latch = JSON.stringify([label, model])
  if (!warnedUnmeasured.has(latch)) {
    warnedUnmeasured.add(latch)
    console.warn(
      `[embed] no ${label} has been measured for embedding model '${model}', so ` +
      `${unmeasuredFallback} is being used. It is deliberately cautious: it will ` +
      'let more near-duplicates through rather than risk discarding things that ' +
      'are different. Measure against your own corpus and set the override if it matters.',
    )
  }
  return unmeasuredFallback
}

/** Test-only. Clears the unmeasured-model warnings. */
export function __resetPerModelWarnings(): void {
  warnedUnmeasured.clear()
}

/** Test-only reset, re-exported so the suites calling it keep their import
 * path. The latches moved to `infrastructure/llm/supplierSettings.ts`. */
export { __resetSettingWarnings as __resetEmbeddingDeprecationWarns } from '@server/infrastructure/llm/supplierSettings.js'
export {
  EMBEDDING_API_KEY_NAMES,
  EMBEDDING_BASE_URL_NAMES,
} from '@server/infrastructure/llm/supplierSettings.js'

/**
 * The key for embeddings bought through the aggregator.
 *
 * Prefers an embedding-specific key so someone can keep them on
 * separate billing, then falls back to the aggregator key the rest of
 * the engine already uses. That fallback is the whole point: set one
 * key, say embeddings go through the aggregator, and a clone runs on a
 * single credential.
 *
 * The variable it falls back to once named a supplier, which the naming
 * rule forbids for anything new. It has since been renamed with every
 * other supplier setting, so the supplier now sits only in a suffix.
 */
export { resolveAggregatorEmbeddingApiKey as resolveAggregatorEmbeddingApiKeyForTest }

function resolveAggregatorEmbeddingApiKey(): string | undefined {
  // The key for whichever supplier is actually serving embeddings.
  return embeddingKeyFor(resolveEmbeddingSupplier())
}

/**
 * Which settings each supplier reads for embeddings.
 *
 * The direct chain and the aggregator chain are different on purpose, and
 * both stay here rather than moving into the client factory: this module
 * owns the embedding-side settings.
 */
/** Where the bundled model is served from, and the placeholder key its
 * server ignores but the client library insists on. Matching
 * `docker-compose.dev.yml`; an install that moves the service overrides
 * both with the ordinary settings. */
const BUNDLED_EMBEDDING_URL = 'http://embeddings:80/v1'
const BUNDLED_EMBEDDING_KEY = 'local-no-key-needed'

/**
 * True when we are about to call the model that ships with the product.
 *
 * The model and its address have to travel together, and that is the
 * whole point of this function. When the default model changed, an
 * install that had never set an embedding address kept falling back to
 * OpenAI's, so it asked OpenAI for a `sentence-transformers` model and
 * got a 404 on every embedding call. `.env.example` gained the right
 * address, but nobody's `.env` did, so every existing install broke on
 * upgrade while every new one worked.
 */
export function usingBundledModel(): boolean {
  return resolveEmbeddingModel() === DEFAULT_EMBEDDING_MODEL
}

/**
 * Whether a recorded call went to the bundled server: our own search
 * model, on this install, which nobody bills. Read off what the call
 * recorded, for the token count check: the embedding agent, the bundled
 * model's name, and the zero cost recorded only for a call that server
 * answered. The name alone is not enough, since someone can serve it from
 * an address of their own that charges.
 */
export function isBundledEmbeddingCall(call: { agent: string; modelSpec?: string; reportedCostCents?: number }): boolean {
  if (call.agent !== EMBEDDING_AGENT || call.reportedCostCents !== BUNDLED_COST_CENTS || !call.modelSpec) return false
  const at = call.modelSpec.indexOf(':')
  return at >= 0 && call.modelSpec.slice(at + 1) === DEFAULT_EMBEDDING_MODEL
}

/**
 * True when this call goes to the container that ships with the product,
 * which is the only case we know to be free.
 *
 * Narrower than {@link usingBundledModel}, which looks at the model name
 * only. Somebody can serve that same name from an address of their own,
 * which may charge. Those calls keep the ordinary accounting: a seller's
 * reported figure, or the price list. A free server moved to an address of
 * its own falls there too. We cannot tell it from a paid one, and
 * recording a paid call as free is the worse mistake.
 *
 * `EMBEDDING_PROVIDER` plays no part: under the built-in model it is
 * ignored and changes neither the client nor the address.
 */
function servedByBundledServer(): boolean {
  if (!usingBundledModel()) return false
  // Older installs wrote the container's own address into `.env`, which
  // is still the bundled server.
  const configuredUrl = readSetting(EMBEDDING_BASE_URL_NAMES)
  return configuredUrl === undefined || configuredUrl === BUNDLED_EMBEDDING_URL
}

/** Test-only view of what a call would be configured with. Exported
 * because the address is chosen here and is not observable anywhere else
 * without making a network call. */
export function __embeddingConfigForTest(supplier: SupplierId): SupplierConfig {
  return embeddingConfigFor(supplier)
}

function embeddingConfigFor(supplier: SupplierId): SupplierConfig {
  const configuredUrl = readSetting(EMBEDDING_BASE_URL_NAMES)

  // The bundled model runs on this machine and ignores whatever key it is
  // given. So it gets a placeholder and never a real one: the chat-key
  // fall-through below would otherwise hand somebody's live supplier
  // secret to a local container that has no use for it.
  // An explicitly set embedding key still wins, for an install that has
  // put something else on this address. The supplier here is always the
  // bare-spec one: `resolveEmbeddingSupplier` ignores EMBEDDING_PROVIDER
  // for the built-in model, so no other client reaches this address.
  if (usingBundledModel()) {
    return {
      apiKey: readSetting(EMBEDDING_API_KEY_NAMES) ?? BUNDLED_EMBEDDING_KEY,
      baseURL: configuredUrl ?? BUNDLED_EMBEDDING_URL,
    }
  }

  return {
    // The embedding-specific key first, then this supplier's own. That
    // fall-through is deliberate: embeddings can legitimately reuse the
    // chat credential when the same supplier serves both.
    apiKey: embeddingKeyFor(supplier),
    // The address is read only where the supplier says it has one.
    // A lane that has never read an address setting must not start,
    // whether the embedding-specific name or the supplier's own: both
    // would reroute embeddings the first time someone set a variable that
    // used to do nothing on that lane.
    baseURL: embeddingReadsBaseUrl(supplier)
      ? (configuredUrl ?? baseUrlFor(supplier))
      : undefined,
  }
}

/**
 * Pick the embedding model to call, at call time.
 *
 * Resolved per call rather than at import, so a test can change the
 * setting and a config reload is not stuck behind a process restart. The
 * client itself comes from the one factory and is kept, so resolving per
 * call costs a lookup rather than a construction. Before the factory,
 * this built a fresh aggregator client on every embed, which a backfill
 * does hundreds of times a pass.
 */
export function embeddingModelFor(model: string): EmbeddingClient {
  const supplier = resolveEmbeddingSupplier()
  // The aggregator wants its own wire id, not the stored label: the label
  // is a 404 there, because it namespaces every model by vendor.
  const modelId = wireModelId(supplier, model)
  return buildEmbeddingModel(supplier, modelId, embeddingConfigFor(supplier))
}

/**
 * Stop the boot when the chosen embedding supplier cannot embed.
 *
 * Called from the boot sequence beside `assertMasterKey`. This module
 * decides WHICH supplier serves embeddings; the factory knows which ones
 * CAN. Discovering the mismatch at the first retrieval instead would be an
 * hour into a run and would read as a retrieval bug rather than a setting.
 */
export function assertEmbeddingSupplierCanEmbed(): void {
  assertSupplierCanEmbed(resolveEmbeddingSupplier(), 'EMBEDDING_PROVIDER')
}

/**
 * Which supplier serves embeddings.
 *
 * The variable name is generic and its value names a supplier, which is
 * the split `CLAUDE.md` principle 3 requires: `EMBEDDING_PROVIDER=openrouter`
 * is fine, `OPENROUTER_EMBEDDING_KEY` would not be.
 *
 * **The built-in model comes first.** While it is the model in use, the
 * answer is always the bare-spec supplier, whose client is the one the
 * local container speaks, and `EMBEDDING_PROVIDER` is ignored with one
 * warning. A model on the user's own machine is not bought from anyone,
 * which is what `.env.example` says. Before this, the setting was read
 * first: `anthropic` stopped the boot (it cannot embed) and `openrouter`
 * pointed that supplier's client at the local container. The likely
 * source is an `.env` written before the local model became the default.
 *
 * **Otherwise an explicit setting wins**, in either direction. That escape
 * hatch is the point of the variable: a different key, proxy or vendor for
 * embeddings without touching chat.
 *
 * **With nothing set, the answer follows the keys that exist.** The first
 * aggregator support for embeddings left the default pointing at
 * the direct provider, so a fresh clone holding one aggregator key still
 * needed a second key before it could embed anything. Now an install with
 * no direct key and an aggregator key uses the aggregator, and an install
 * with a direct key keeps using it, so nothing moves under a deployment
 * that was already working.
 *
 * Inferring from the KEYS rather than from a base URL, because a key is a
 * thing an operator deliberately set. A base URL is often a default nobody
 * chose, and inferring from one makes a routing change invisible.
 */
export function resolveEmbeddingSupplier(): SupplierId {
  const explicit = process.env.EMBEDDING_PROVIDER?.trim().toLowerCase()
  // The bundled model speaks one protocol, so it gets one supplier
  // regardless of which keys exist or what this setting
  // says. Either one picking the client sent another supplier's wire
  // shape to an address that never expected it.
  if (usingBundledModel()) {
    if (explicit) warnIgnoredEmbeddingSupplierOnce()
    return BARE_SPEC_PROVIDER
  }
  if (explicit) {
    // The setting's VALUE names a supplier, which is the one place the
    // naming rule allows it. Recognized names are whatever the adapter
    // table holds, so adding a supplier makes it selectable here with no
    // edit. Before this, anything but the aggregator's
    // name silently meant the direct provider.
    const match = knownSuppliers().find(s => s === explicit)
    if (match) return match
    warnUnknownEmbeddingSupplierOnce(explicit)
  }

  // Nothing usable set, so the keys decide: the first supplier that can
  // embed AND has a key. Tried in an order that puts the bare-spec
  // supplier first, which is the one every install used before embeddings
  // could go anywhere else, so an existing deployment does not move.
  // Same answers as the two hand-named branches this replaced.
  for (const supplier of byBareSpecFirst()) {
    if (!supplierCanEmbed(supplier)) continue
    if (embeddingKeyFor(supplier)) return supplier
  }
  // Nothing can serve. The call fails either way, and failing on the path
  // every install used before is the less surprising of two bad answers.
  return BARE_SPEC_PROVIDER
}

/**
 * The supplier hosted embedding calls go to, when they can be made: not the
 * bundled model (which is free and needs no price), and a key exists for
 * that supplier, the embedding-only key included. Undefined otherwise.
 *
 * For the price-list jobs, which must keep running for a supplier that is
 * used only for embeddings: an embedding-only key leaves that supplier out of
 * `configuredSuppliers()`, yet its calls still need a price.
 */
export function hostedEmbeddingSupplier(): SupplierId | undefined {
  if (usingBundledModel()) return undefined
  const supplier = resolveEmbeddingSupplier()
  return embeddingKeyFor(supplier) ? supplier : undefined
}

/** Every supplier, the bare-spec one first. The order is the whole reason
 * an install with keys for several suppliers keeps the one it had. */
function byBareSpecFirst(): SupplierId[] {
  return [
    BARE_SPEC_PROVIDER,
    ...knownSuppliers().filter(s => s !== BARE_SPEC_PROVIDER),
  ]
}

/**
 * The key an embedding call to THIS supplier would use.
 *
 * Takes the supplier rather than resolving one, because
 * `resolveEmbeddingSupplier` calls this to decide, and asking it back
 * would be a loop.
 */
function embeddingKeyFor(supplier: SupplierId): string | undefined {
  return readSetting(EMBEDDING_API_KEY_NAMES) ?? apiKeyFor(supplier)
}

/** Module-private latch. An unrecognized `EMBEDDING_PROVIDER` is ignored
 * and the keys decide, so a deployment carrying a typo keeps booting
 * rather than failing on a setting it has been getting away with.
 *
 * **This is a change, and worth being precise about.** Any value but the
 * aggregator's name used to force the direct provider. So a typo next to
 * an aggregator-only key meant embeds against a supplier with no key,
 * which could not authenticate; now the keys decide and they work. A typo
 * next to a direct key resolves the same either way. Nothing that was
 * working stops working, but "no behavior changed" would be too strong.
 *
 * It says so once rather than on every embed. */
let unknownEmbeddingSupplierWarned = false
function warnUnknownEmbeddingSupplierOnce(value: string): void {
  if (unknownEmbeddingSupplierWarned) return
  unknownEmbeddingSupplierWarned = true
  console.warn(
    `[infrastructure/embed] EMBEDDING_PROVIDER='${value}' is not a supplier this build knows ` +
    `(${knownSuppliers().join(', ')}); choosing from the keys that are set instead.`,
  )
}

/** Module-private latch for the setting being ignored under the built-in
 * model. Once per process, and in fixed words: the value is not repeated,
 * since it is whatever text somebody left in their `.env`. */
let ignoredEmbeddingSupplierWarned = false
function warnIgnoredEmbeddingSupplierOnce(): void {
  if (ignoredEmbeddingSupplierWarned) return
  ignoredEmbeddingSupplierWarned = true
  console.warn(
    '[infrastructure/embed] EMBEDDING_PROVIDER is set but ignored while EMBEDDING_MODEL is the ' +
    'built-in model. To buy embeddings from a supplier, also set EMBEDDING_MODEL to that ' +
    'supplier\'s model. Otherwise remove EMBEDDING_PROVIDER.',
  )
}

/** Test-only: re-arm the warning above. */
export function __resetIgnoredEmbeddingSupplierWarning(): void {
  ignoredEmbeddingSupplierWarned = false
}

/**
 * The model spec this call is PRICED and ACCOUNTED under.
 *
 * Deliberately not the same value as {@link resolveEmbeddingModel}, which
 * is the label stored beside every vector. One value served both jobs
 * until now, which was fine only while they happened to agree.
 *
 * They must not agree any more. Pricing rows are keyed `provider:model`,
 * so an embedding bought through the aggregator has to be priced as
 * `openrouter:openai/text-embedding-3-small` or it matches no row. The
 * stored label has to stay exactly as it is, because the dense retriever
 * filters vectors on it and changing it orphans every one of them
 * silently: retrieval returns nothing, falls back to lexical, and reports
 * no error.
 *
 * For the direct provider the spec keeps its bare form, because
 * `parseModelSpec` already reads an unprefixed name as `openai:<model>`.
 * Prefixing it here would change today's accounting for no reason.
 */
export function resolveEmbeddingModelSpec(): string {
  const supplier = resolveEmbeddingSupplier()
  // The bare form is kept for whichever supplier a bare spec resolves to,
  // because `parseModelSpec` already reads an unprefixed name as that
  // supplier's, and prefixing it would change today's accounting for no
  // reason. The rule is stated once, in the parser.
  //
  // A label with a colon in it is not bare, though. The parser splits on
  // the first colon, so the built-in model's `...-GGUF:F16` read as a
  // provider named `second-state/...-GGUF` and every run warned about it.
  // Prefixing only that case keeps every bare label as it was.
  if (supplier === BARE_SPEC_PROVIDER) {
    const label = resolveEmbeddingModel()
    return label.includes(':') ? `${supplier}:${label}` : label
  }
  return `${supplier}:${resolveAggregatorModelId()}`
}

/**
 * The model id the aggregator actually accepts on the wire.
 *
 * A third string, and it is not optional. The aggregator namespaces every
 * model by its vendor: `openai/text-embedding-3-small` resolves, the bare
 * `text-embedding-3-small` returns 404. Sending the stored label would
 * fail every call.
 *
 * The rule: a label that already carries a `/` is qualified, so it is
 * used as-is and someone can set `EMBEDDING_MODEL=google/gemini-embedding-001`
 * without a lookup table. A bare label is assumed to be OpenAI's, which
 * is true of the default and of every `text-embedding-*` name.
 *
 * So there are three strings and each has one job. The **label** is
 * vector identity and must never change, or every stored vector is
 * orphaned. The **wire id** is what the aggregator accepts. The **spec**
 * is `openrouter:<wire id>`, which is how pricing rows are keyed.
 */
export function resolveAggregatorModelId(): string {
  // The serving supplier's own convention. One that does not resell takes
  // the label unchanged, so this is safe on either lane.
  return wireModelId(resolveEmbeddingSupplier(), resolveEmbeddingModel())
}


/** Resolve the embedding model id at call time so tests can override
 * via `process.env.EMBEDDING_MODEL` (or the deprecated
 * `HINT_EMBEDDING_MODEL` fallback). */
export function resolveEmbeddingModel(): string {
  return readSetting(EMBEDDING_MODEL_NAMES) ?? DEFAULT_EMBEDDING_MODEL
}

/** Resolve the dimension count at call time. `text-embedding-3-*`
 * supports Matryoshka truncation via the `dimensions` parameter; this
 * env hook is the lever for that. Defaults to the model's natural
 * width. Reads `EMBEDDING_DIMENSIONS` (canonical) or the deprecated
 * `HINT_EMBEDDING_DIMENSIONS` (legacy fallback, warn-once).
 *
 * CAVEAT (pre-existing in the lifted code, flagged in review):
 * the env knob today only controls the value that consumers
 * (retrievers, dedup) expect — `embedText` does NOT yet plumb it
 * into the `embed()` call's `providerOptions.openai.dimensions`. So
 * setting `EMBEDDING_DIMENSIONS=512` against `text-embedding-3-small`
 * would cause docs to be written with `embeddingDimensions=1536`
 * (the model's natural width) while retrievers filter for 512 →
 * empty results. In practice everyone uses the natural width and
 * this lever has been unused; the Matryoshka-truncation wiring is
 * tracked as Slice 3A follow-up. Documented here so the next
 * reader doesn't get bitten. */
export function resolveEmbeddingDimensions(): number {
  const raw = readSetting(EMBEDDING_DIMENSIONS_NAMES)
  if (!raw) return DEFAULT_EMBEDDING_DIMENSIONS
  const parsed = parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EMBEDDING_DIMENSIONS
}

/** Result of a successful embed call. Mirrors the shape persisted on
 * domain documents that store embeddings (e.g. `IHint`,
 * `IApplicationCandidateTest`) so the upsert path can spread it onto
 * the doc directly. */
export interface EmbeddingResult {
  vector: number[]
  embeddingModel: string
  embeddingDimensions: number
  embeddedAt: Date
}

// ── Usage-accounting failure log throttle ──────────────────────
// The optional usage sink is best-effort: an accounting failure — a
// throwing sink, a malformed usage shape — must NEVER fail an embed
// (the vector is always returned). But best-effort must not mean
// silent, or a real accounting bug hides behind it. The tension is
// volume: a pricing/sink break during a million-item backfill would
// otherwise emit a million identical warnings. So we log the first
// failure, then suppress within a time window, tallying how many were
// swallowed so the operator sees the scale on the next line without
// the flood. Same module-level-latch idiom as the deprecation
// warn-once helpers above; `__reset*` is exported for vitest.
const USAGE_WARN_WINDOW_MS = 60_000
let usageWarnLastAt = 0
let usageWarnSuppressed = 0

/** Test-only reset — not for production use. */
export function __resetEmbeddingUsageWarnThrottle(): void {
  usageWarnLastAt = 0
  usageWarnSuppressed = 0
}

function warnUsageAccountingFailure(reason: string): void {
  const now = Date.now()
  if (usageWarnLastAt !== 0 && now - usageWarnLastAt < USAGE_WARN_WINDOW_MS) {
    usageWarnSuppressed++
    return
  }
  const suffix = usageWarnSuppressed > 0 ? ` (${usageWarnSuppressed} similar suppressed)` : ''
  console.warn(
    `[infrastructure/embed] usage accounting failed; embed result unaffected: ${reason}${suffix}`,
  )
  usageWarnLastAt = now
  usageWarnSuppressed = 0
}

/** Best-effort usage capture for an embedding call.
 *
 * Contract (load-bearing): the sink is OPTIONAL. No sink → no-op, and
 * the embed is byte-identical to an embed without capture. A sink
 * that throws — or any failure building/recording usage — is caught
 * here and NEVER propagates: the caller has already computed the vector and returns
 * it regardless of what happens in this function. Failures are logged
 * (throttled) so a real accounting bug stays observable without
 * flooding a large backfill.
 *
 * Embeddings bill input-only, so the normalized usage carries the
 * token count on every INPUT dimension and zero on every output /
 * cache / reasoning dimension. `NormalizedUsage` has eight required
 * fields, not two — the full object is constructed here.
 *
 * `agent` and `durationMs` exist because embedding spend used to reach
 * the rollup unlabeled — the tracker's `agent || 'unknown'` fallback
 * put it in the per-agent table under the name `unknown`, real spend an
 * operator could not identify. Naming it is only half: a named
 * row with no duration renders `0.0s`, so the call is timed here, where
 * the wall time is already in hand, rather than at each caller.
 *
 * `modelSpec` is the model actually used for THIS request (captured by
 * the caller from its own `resolveEmbeddingModel()` result), not
 * today's configured default — so a mid-run config reload or a retry
 * that swaps the embedding model attributes to the model that really
 * ran. The tracker only keys `byModel` when `modelSpec` is present, so
 * it must always be passed. */
function recordEmbeddingUsage(
  sink: LlmUsageSink | undefined,
  tokens: number,
  modelSpec: string,
  // Mirrors the sink's own optional shape: a caller with no mark claims
  // no duration, rather than a fabricated zero.
  durationMs: number | undefined,
  // What the seller said this cost, in cents, when it said anything.
  // A resolved number rather than a metadata blob, because the
  // two callers reach it differently: one reads a single response, the
  // other sums across chunks. Absent on the direct path, which reports
  // tokens only.
  reportedCostCents?: number,
): void {
  if (!sink) return
  try {
    const usage: NormalizedUsage = {
      promptTokens: tokens,
      completionTokens: 0,
      totalTokens: tokens,
      inputTokens: tokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      // Deliberately NOT built by `normalizeUsage`. That reads the
      // input/output usage shape a chat call returns; an embedding
      // returns `{ tokens }`, so running it through the normalizer
      // would zero every count. Only the cost lives in the same place
      // on both paths, and `extractReportedCostCents` is where that
      // knowledge is shared.
      ...(reportedCostCents !== undefined ? { reportedCostCents } : {}),
    }
    sink.record({ usage, modelSpec, agent: EMBEDDING_AGENT, durationMs })
  } catch (e) {
    warnUsageAccountingFailure(e instanceof Error ? e.message : String(e))
  }
}

/** Optional per-call knobs for the embed primitives. Kept as a bag so
 * new call-time concerns (e.g. the still-unwired Matryoshka
 * `dimensions` override noted above) can land without a positional
 * break. */
export interface EmbedTextOptions {
  /** Run-level usage sink. When present, this call's
   * `usage.tokens` is recorded against the model actually used. Absent
   * = accounting disabled, embed behaves exactly as before. */
  usageSink?: LlmUsageSink
}

/**
 * How much input the bundled model is fed, in characters.
 *
 * The bundled all-MiniLM model was trained on at most 256 word pieces and,
 * per its model card, truncates anything longer. We serve it with a
 * 512-token server window, so text between 256 and 512 tokens runs OUTSIDE
 * the range the model was tuned on, and text past 512 tokens does not embed
 * at all -- the row then falls back to keyword-only retrieval. The English
 * test text this serves measured at about 4.1 characters per token, so 1024
 * characters is about 250 tokens: at the model's trained window. This is a
 * character proxy for a token limit, not a guarantee -- text that tokenizes
 * more densely (some scripts run near one token per character) can exceed
 * 250 tokens at 1024 characters, so the 512-token server context stays as
 * the hard backstop under it. Only about 2% of tests are long enough to be
 * trimmed, and a test's meaning lives in its name, description and first
 * steps, which sit inside this budget. Trimming here matches what the model
 * does on its own and removes the fail-to-embed case for this corpus.
 *
 * Applied only to the bundled model. An operator who points the embedding
 * model at their own large-context model owns its limits, and a fixed
 * character budget would trim input that model could have used.
 */
const BUNDLED_EMBEDDING_MAX_INPUT_CHARS = 1024

/** Trim embed input to the bundled model's trained window (see
 * {@link BUNDLED_EMBEDDING_MAX_INPUT_CHARS}). A no-op for any other model and
 * for text already within budget. Applied at this chokepoint so every embed
 * path -- hints, candidates, test cases, and the query side of each -- is
 * capped the same way, keeping query and document vectors comparable. */
function capBundledEmbedInput(text: string, bundled: boolean): string {
  if (!bundled || text.length <= BUNDLED_EMBEDDING_MAX_INPUT_CHARS) return text
  return text.slice(0, BUNDLED_EMBEDDING_MAX_INPUT_CHARS)
}

/** Embed a single string. Throws on API failure — callers that want
 * best-effort semantics should use `tryEmbedText`. */
export async function embedText(
  text: string,
  opts: EmbedTextOptions = {},
): Promise<EmbeddingResult> {
  const model = resolveEmbeddingModel()
  const bundled = usingBundledModel()
  const startedAtMs = monotonicNowMs()

  // `@ai-sdk/openai@^2`'s `.embedding(modelId)` is single-arg here.
  // Matryoshka truncation via the `dimensions` option is supported by
  // `text-embedding-3-*` but is plumbed through `providerOptions` at
  // the `embed()` level when needed; keeping this primitive simple by
  // using the model's natural width and deriving the dim count from
  // the result. `resolveEmbeddingDimensions()` is still used at the
  // retriever layer as a defense-in-depth filter (skip vectors of
  // unexpected length) and as the value persisted on each doc.
  const result = await embed({
    model: embeddingModelFor(model),
    value: capBundledEmbedInput(text, bundled),
  })

  // Capture usage at the chokepoint. Best-effort — the
  // vector below is returned no matter what happens in here.
  // Accounted under the pricing spec, not the stored label. The two
  // differ when the aggregator serves embeddings.
  recordEmbeddingUsage(
    opts.usageSink,
    result.usage?.tokens ?? 0,
    resolveEmbeddingModelSpec(),
    elapsedSinceMark(startedAtMs),
    servedByBundledServer() ? BUNDLED_COST_CENTS : extractReportedCostCents(result.providerMetadata),
  )

  return {
    vector: result.embedding,
    embeddingModel: model,
    embeddingDimensions: result.embedding.length,
    embeddedAt: new Date(),
  }
}

/** Best-effort embed. Returns null on failure (logs via the optional
 * logger so the upsert path can surface the warning to the run log).
 * Callers should set `pendingEmbed: true` on their domain doc when
 * this returns null. */
export async function tryEmbedText(
  text: string,
  log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  // Forwarded to `embedText`. Without it this wrapper silently
  // disabled usage accounting for every caller that went through it,
  // which was most of them.
  opts: EmbedTextOptions = {},
): Promise<EmbeddingResult | null> {
  try {
    return await embedText(text, opts)
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    log?.('warn', `Embed failed; queued for backfill (pendingEmbed=true): ${reason}`)
    return null
  }
}

/** Batch embed for backfill scripts. Splits inputs into chunks to
 * stay under per-request size limits and so partial failures don't
 * lose the whole batch. Returns an array aligned with `texts` —
 * entries are `null` for items whose chunk failed. */
export async function embedTextsMany(
  texts: string[],
  opts: {
    chunkSize?: number
    log?: (level: 'info' | 'warn' | 'error', message: string) => void
    /** Run-level usage sink. `embedMany` reports ONE
     * aggregate `usage.tokens` per call; this batch makes one call per
     * `chunkSize` slice, so we SUM `usage.tokens` across chunks and
     * record the batch total ONCE (against the model actually used).
     * Absent = accounting disabled, embed behaves exactly as before. */
    usageSink?: LlmUsageSink
  } = {},
): Promise<Array<EmbeddingResult | null>> {
  // Clamp `chunkSize` defensively. A caller passing 0 / negative /
  // NaN / Infinity would otherwise either non-terminate the loop
  // (`i += 0`), loop backward (`i += -1`), or skip everything
  // (`i += NaN`). Floor + max-with-1 guarantees forward progress;
  // the default is 64 when the option is unset.
  const rawChunkSize = opts.chunkSize
  const chunkSize = Number.isFinite(rawChunkSize) && (rawChunkSize as number) > 0
    ? Math.floor(rawChunkSize as number)
    : 64
  const model = resolveEmbeddingModel()
  const bundled = usingBundledModel()
  const results: Array<EmbeddingResult | null> = new Array(texts.length).fill(null)
  // One elapsed figure for the whole batch, matching the single
  // aggregate usage record it emits below.
  const startedAtMs = monotonicNowMs()

  // Sum `usage.tokens` across chunks so the batch records ONE total.
  // `sawUsage` gates the record so a batch where
  // every chunk failed doesn't emit a spurious zero-token byModel row.
  let totalUsageTokens = 0
  let sawUsage = false
  // The seller's cost, summed the same way, plus a count of how many
  // chunks reported one. The batch is only priced from the seller when
  // EVERY chunk reported: a partial sum understates, which is the same
  // rule the tracker applies per model.
  let totalReportedCostCents = 0
  let chunksSeen = 0
  let chunksReported = 0

  for (let i = 0; i < texts.length; i += chunkSize) {
    const slice = texts.slice(i, i + chunkSize)
    try {
      const result = await embedMany({
        model: embeddingModelFor(model),
        values: slice.map((t) => capBundledEmbedInput(t, bundled)),
      })
      totalUsageTokens += result.usage?.tokens ?? 0
      sawUsage = true
      chunksSeen++
      const chunkCost = extractReportedCostCents(result.providerMetadata)
      if (chunkCost !== undefined) {
        totalReportedCostCents += chunkCost
        chunksReported++
      }
      const embeddedAt = new Date()
      for (let j = 0; j < slice.length; j++) {
        const vec = result.embeddings[j]
        if (vec) {
          results[i + j] = {
            vector: vec,
            embeddingModel: model,
            embeddingDimensions: vec.length,
            embeddedAt,
          }
        }
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)
      opts.log?.('warn', `embedMany chunk failed at offset ${i}: ${reason}`)
      // Leave this chunk's slots as null; backfill will retry on the next pass.
    }
  }

  // Record the batch aggregate once (best-effort — never throws to the
  // caller). Skipped entirely when no sink was passed or no chunk
  // succeeded.
  if (opts.usageSink && sawUsage) {
    recordEmbeddingUsage(
      opts.usageSink,
      totalUsageTokens,
      resolveEmbeddingModelSpec(),
      elapsedSinceMark(startedAtMs),
      // Only when every chunk reported. One silent chunk makes the sum
      // understate, and an understated real number is worse than an
      // honest estimate.
      servedByBundledServer()
        ? BUNDLED_COST_CENTS
        : chunksSeen > 0 && chunksReported === chunksSeen ? totalReportedCostCents : undefined,
    )
  }

  return results
}
