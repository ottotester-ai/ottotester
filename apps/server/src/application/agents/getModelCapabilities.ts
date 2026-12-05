/**
 * Model capability resolver — the single seam every image-using
 * caller asks "can the resolved model read images?" through, so no
 * component branches on `if anthropic … if openai …` or reads a catalog
 * row's capability field directly.
 *
 * Capability lives on the `bi.modelPricing` catalog (populated from the
 * LiteLLM / OpenRouter sync); this resolver reads it via the metrics
 * repository and matches a `provider:model` spec to its row with the SAME
 * `lookupPricingFromRows` matcher the cost lookup uses, so price and
 * capability always agree on the row. Unknown / unmatched / unparseable
 * specs resolve to `imageInput: false` (fail safe) — a model we can't
 * confirm reads images is treated as text-only, never sent an image.
 *
 * Layer: application. The catalog read is an `infrastructure/bi` lookup,
 * so this sits above it and `resolveAgentConfig` stays synchronous —
 * capabilities are resolved separately (and asynchronously) by the callers
 * that actually need them.
 *
 * `imageInput` was the only capability until tool calling, structured
 * output and reasoning-effort reducibility were added. Future capabilities
 * (pdf/audio input) grow this object rather than adding sibling resolvers.
 *
 * **Two different contracts live here, and mixing them is a bug.**
 * `imageInput` is BOOLEAN and fail-safe: an unparseable spec, an unmatched
 * model or a BI read failure all resolve to `false`, because "don't send a
 * screenshot" degrades safely. The newer capabilities are TRI-STATE
 * (`boolean | undefined`) and must never collapse: the gate blocks an agent on a
 * positively-reported `false`, so turning "unknown" into `false` would block
 * runs against models that work fine. Read them through
 * `resolveEffectiveCapability`.
 */
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { lookupPricingFromRows } from '@server/infrastructure/bi/pricing.js'
import { parseModelSpec, resolveMaxOutputTokens } from '@server/infrastructure/llm/index.js'
import { prefixResellsOtherMakers } from '@server/infrastructure/llm/modelClients.js'
import { modelKeyOf } from '@server/infrastructure/llm/modelSpec.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

export interface ModelCapabilities {
  /** "vision enabled" — the model accepts image input. BOOLEAN, fail-safe:
   * unknown reads as `false`. Already resolved through the operator override,
   * so callers use it directly. Do not copy this shape for a gating
   * capability. */
  imageInput: boolean
  /** Can the model call tools? **Tri-state** — `undefined` means the
   * catalog is silent, which is NOT the same as unsupported. Already resolved
   * through the operator override, so callers use it directly. */
  toolCalling?: boolean
  /** The catalog's tool-calling value with the operator override taken out:
   * the row's own value, or what its siblings at other suppliers
   * agree on. Exposed so the gate can tell "this model is fine" from "this
   * model would have been blocked and an operator said proceed anyway" — the
   * second case gets a run-log line, because a run proceeding on an override
   * otherwise looks entirely normal in hindsight. Siblings count here because
   * they count for blocking: with the override removed, a sibling's `false`
   * would block the run.
   *
   * Callers deciding whether to ALLOW must use `toolCalling` (the effective
   * value). This field is for reporting only. */
  toolCallingUpstream?: boolean
  /** Structured-output support. Tri-state. Ingested but not enforced
   * anywhere — it is deferred until the mechanism our `generateObject` calls
   * actually rely on is proven per provider. */
  structuredOutput?: boolean
  /** Can the model's reasoning effort be turned DOWN? Tri-state.
   * Advisory only — never a gate. A model that reasons but cannot reduce
   * effort can spend a whole capped output budget thinking. */
  reasoningEffortReducible?: boolean
  /** Does the model reason at all? Tri-state, and badly
   * under-populated: only the LiteLLM converter ever writes it, so a
   * model OpenRouter reports as reasoning can read as unknown here. That
   * gap is known; the LLM gate works around it by reserving on unknown. */
  reasoning?: boolean
  /** How many input tokens the model takes. Absent when no source says.
   * A call that sizes itself by it goes through `inputRoomChars`. */
  maxInputTokens?: number
  // Reserved for later, NOT added until a feature needs them:
  //   pdfInput, audioInput
}

/** Resolve one tri-state capability from its upstream value and any operator
 * override. **The single place `override ?? upstream` is computed.**
 *
 * Exported because the runtime gate and the model picker must agree with
 * this function exactly. Three call sites each deriving "effective" is the
 * drift this repo keeps paying for, and here a disagreement means the UI says
 * a model is fine while the runtime refuses it.
 *
 * `??` and not `||` on purpose: an override of `false` is a real operator
 * assertion ("this model genuinely cannot"), and `||` would discard it. */
export function resolveEffectiveCapability(
  upstream: boolean | undefined,
  override: boolean | undefined,
): boolean | undefined {
  return override ?? upstream
}

/** What a row says it can do once its gaps are filled. Every field is
 * tri-state: absent means no row would say. */
export interface EffectiveCapabilities {
  toolCalling?: boolean
  imageInput?: boolean
  reasoning?: boolean
  maxInputTokens?: number
}

type CapabilityRow = Pick<
  IModelPricing,
  | 'toolCallingUpstream' | 'toolCallingOverride' | 'imageInput' | 'imageInputOverride' | 'reasoning' | 'maxInputTokens'
  | 'toolCallingCommunity' | 'imageInputCommunity' | 'reasoningCommunity' | 'maxInputTokensCommunity'
>

/** The one value every sibling that has one agrees on, else undefined. */
function agreed<T>(values: ReadonlyArray<T | undefined>): T | undefined {
  const known = values.filter((v): v is T => v !== undefined)
  if (known.length === 0) return undefined
  return known.every(v => v === known[0]) ? known[0] : undefined
}

/**
 * What a model can do, from its own row first and its siblings second.
 * **The only place this rule lives**: runs (`getModelCapabilities`) and the
 * Models and Pricing screens (the pricing route) both call it, so a badge
 * and a run can never disagree.
 *
 * Siblings are the same model sold by other suppliers: rows with the same
 * `modelKeyOf` key. Pass live ones only. A retired row's values can be stale
 * and clash with live ones. The rule, per field:
 *   - the row's own value wins, and for tool calling and images an admin
 *     override on the row comes first (`resolveEffectiveCapability`);
 *   - then the community list's value (`*Community`). It is already one
 *     value per model key, so a sibling's copy would say the same;
 *   - otherwise a sibling's source value fills the gap, but only when every
 *     sibling that has one agrees, since guessing which is right would show
 *     a wrong "yes";
 *   - a sibling's override is never borrowed: an admin corrected that row,
 *     not this one.
 *
 * Unknown stays unknown here. Turning an unknown image value into "no" is
 * the run side's fail-safe, done by the caller. Prices never pass through
 * this: two suppliers charge differently for one model.
 */
export function effectiveCapabilities(
  row: CapabilityRow,
  liveSiblings: readonly CapabilityRow[],
): EffectiveCapabilities {
  const pick = <T>(
    own: T | undefined,
    community: T | undefined,
    fromSibling: (s: CapabilityRow) => T | undefined,
  ): T | undefined =>
    own !== undefined ? own : community !== undefined ? community : agreed(liveSiblings.map(fromSibling))
  const out: EffectiveCapabilities = {}
  const toolCalling = pick(
    resolveEffectiveCapability(row.toolCallingUpstream, row.toolCallingOverride),
    row.toolCallingCommunity,
    s => s.toolCallingUpstream,
  )
  const imageInput = pick(
    resolveEffectiveCapability(row.imageInput, row.imageInputOverride),
    row.imageInputCommunity,
    s => s.imageInput,
  )
  const reasoning = pick(row.reasoning, row.reasoningCommunity, s => s.reasoning)
  const maxInputTokens = pick(row.maxInputTokens, row.maxInputTokensCommunity, s => s.maxInputTokens)
  if (toolCalling !== undefined) out.toolCalling = toolCalling
  if (imageInput !== undefined) out.imageInput = imageInput
  if (reasoning !== undefined) out.reasoning = reasoning
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens
  return out
}

/** A row's cross-supplier model key. */
export function modelKeyOfRow(row: Pick<IModelPricing, 'namePattern'>): string {
  return modelKeyOf(row.namePattern, prefixResellsOtherMakers)
}

/** Live rows grouped by model key, for finding a row's siblings. Retired
 * rows are left out, per `effectiveCapabilities`. */
export function liveRowsByModelKey<R extends Pick<IModelPricing, 'namePattern' | '_retiredAt'>>(
  rows: readonly R[],
): Map<string, R[]> {
  const byKey = new Map<string, R[]>()
  for (const r of rows) {
    if (r._retiredAt) continue
    const key = modelKeyOfRow(r)
    const group = byKey.get(key)
    if (group) group.push(r)
    else byKey.set(key, [r])
  }
  return byKey
}

/** The live rows that share `row`'s model key, without `row` itself. */
export function siblingsOf<R extends Pick<IModelPricing, 'namePattern' | '_retiredAt'>>(
  row: Pick<IModelPricing, 'namePattern'>,
  byKey: ReadonlyMap<string, readonly R[]>,
): R[] {
  return (byKey.get(modelKeyOfRow(row)) ?? []).filter(s => s.namePattern !== row.namePattern)
}

/** Cache the catalog rows briefly. The catalog changes only on the daily
 * pricing refresh (or an occasional admin edit), so a short TTL keeps
 * per-call capability checks off the BI collection without going stale in
 * any way that matters for an advisory image gate. */
const CACHE_TTL_MS = 5 * 60 * 1000
let cache: { rows: IModelPricing[]; byKey: Map<string, IModelPricing[]>; expiresAt: number } | null = null

async function loadRows(): Promise<{ rows: IModelPricing[]; byKey: Map<string, IModelPricing[]> }> {
  const now = Date.now()
  if (cache && cache.expiresAt > now) return cache
  const rows = await getMetricsRepository().listModelPricing()
  cache = { rows, byKey: liveRowsByModelKey(rows), expiresAt: now + CACHE_TTL_MS }
  return cache
}

/** Drop the cached catalog so the next resolve re-reads.
 *
 * **Every write path must call this**, and at first not all of them did:
 * the admin pricing `PUT` invalidated, but neither refresh runner did — so a
 * nightly sync updated Mongo while a running process kept serving the stale
 * cached value until restart. Harmless-ish for an advisory image gate; not
 * harmless now that a run can be blocked on a capability. Both runners now call it,
 * and so does the capability-override route. The TTL remains a backstop, not
 * the mechanism. */
export function invalidateModelCapabilitiesCache(): void {
  cache = null
}

/** The fail-safe result. `imageInput: false` because not sending a screenshot
 * degrades safely; the tri-state capabilities are left **undefined**, i.e.
 * unknown, so a lookup failure can never be mistaken for "this model cannot
 * call tools" and block a run. */
const UNKNOWN_CAPABILITIES: ModelCapabilities = { imageInput: false }

/** Resolve the capabilities of a `provider:model` spec. Never throws —
 * an unparseable spec, an unmatched model, or a BI read failure all
 * resolve to `UNKNOWN_CAPABILITIES`. */
export async function getModelCapabilities(modelSpec: string): Promise<ModelCapabilities> {
  let provider: string
  let model: string
  try {
    ;({ provider, model } = parseModelSpec(modelSpec))
  } catch {
    return { ...UNKNOWN_CAPABILITIES }
  }
  let loaded: Awaited<ReturnType<typeof loadRows>>
  try {
    loaded = await loadRows()
  } catch {
    return { ...UNKNOWN_CAPABILITIES }
  }
  const row = lookupPricingFromRows(loaded.rows, provider, model)
  if (!row) return { ...UNKNOWN_CAPABILITIES }
  const siblings = siblingsOf(row, loaded.byKey)
  const effective = effectiveCapabilities(row, siblings)
  return {
    // Strict `=== true` so unknown stays false for the image gate: a model
    // nobody can confirm reads images is never sent one. The override and a
    // sibling's agreed value are already folded in by `effectiveCapabilities`,
    // and an admin's `false` still wins over both.
    imageInput: effective.imageInput === true,
    // Tri-state, and deliberately NOT `=== true`: that would flatten
    // "unknown" into "unsupported" and hand the gate a reason to block.
    toolCalling: effective.toolCalling,
    // Reporting only — see the field doc. The same rule with the override
    // removed, so it answers "would this run have been blocked without it".
    toolCallingUpstream: effectiveCapabilities({ ...row, toolCallingOverride: undefined }, siblings).toolCalling,
    // No override pair — ingested, not enforced yet.
    structuredOutput: row.structuredOutputUpstream,
    // Advisory only, upstream-only by design (reasoning never gates).
    reasoningEffortReducible: row.reasoningEffortReducibleUpstream,
    reasoning: effective.reasoning,
    ...(effective.maxInputTokens !== undefined ? { maxInputTokens: effective.maxInputTokens } : {}),
  }
}

/** Characters counted as one token when sizing input. TypeScript runs at 4
 * or more with OpenAI's tokenizer; the rest is for tokenizers that use more
 * tokens, and for what a call sends beside its prompts, such as the shape
 * of its reply. Too high a number fails the whole call, too low only sends
 * less. */
const INPUT_CHARS_PER_TOKEN = 2.5

/**
 * How many characters of text a call to this model can carry beside its
 * answer: what the model takes, less the tokens every call keeps for its
 * answer, since many models count both together. **The one place text is
 * sized by a model's input.** `ifUnknownTokens` stands in for a model no
 * source gives a size for. 0 or less when the answer alone fills the model.
 */
export async function inputRoomChars(modelSpec: string, ifUnknownTokens: number): Promise<number> {
  const { maxInputTokens } = await getModelCapabilities(modelSpec)
  return Math.floor(((maxInputTokens ?? ifUnknownTokens) - resolveMaxOutputTokens()) * INPUT_CHARS_PER_TOKEN)
}

/**
 * Does this model reason? Shaped for the LLM gate's port.
 *
 * `undefined` means the catalog did not say, and the gate reserves on
 * unknown. Returns the row's own `reasoning` flag, or `true` when the
 * row says effort can be turned down — there is nothing to turn down on
 * a model that does not reason, so reducible implies it.
 *
 * Lives here rather than in the gate because the catalog is an
 * application-layer read and `infrastructure/` must not import upward.
 * `index.ts` hands this to the gate at boot.
 */
export async function resolveModelReasons(modelSpec: string): Promise<boolean | undefined> {
  const caps = await getModelCapabilities(modelSpec)
  if (caps.reasoning !== undefined) return caps.reasoning
  return caps.reasoningEffortReducible === true ? true : undefined
}
