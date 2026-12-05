/**
 * Request-side prompt-cache strategy.
 *
 * The request-side mirror of `usage.ts`. Where `usage.ts` normalizes the
 * cache counts a provider reports BACK on a response, this module decides
 * — before the call — whether a provider needs an EXPLICIT cache
 * breakpoint and supplies the option to attach.
 *
 * Why this exists: among the providers we route to, Anthropic/Claude is
 * the only one with no automatic prompt caching. OpenAI, DeepSeek, and
 * Gemini 2.5 cache the stable prefix on their own (directly and via
 * OpenRouter's pass-through). Anthropic bills the full input every call
 * unless the request marks a `cache_control` breakpoint — and that holds
 * EVEN when Claude is reached through OpenRouter. So the agent loop's
 * resent history is paid at full price on every Claude call today; this
 * module is what lets the caller mark it cacheable.
 *
 * One mechanism, both Anthropic paths. `@ai-sdk/anthropic` reads
 * `providerOptions.anthropic.cacheControl`; `@openrouter/ai-sdk-provider`'s
 * `getCacheControl` falls back to that same `anthropic` key and rewrites
 * it into the inline `cache_control` Anthropic needs. So a single option
 * value covers `anthropic:*` and `openrouter:anthropic/*` alike — there is
 * no separate OpenRouter code path.
 *
 * Layer note: this is infrastructure (provider-aware, no run/app
 * knowledge). The CALLER owns WHERE the breakpoint goes — only the agent
 * loop knows which messages are its stable prefix. This module only
 * answers "does this provider need one" and "what's the option to set."
 */
import type { ModelMessage } from 'ai'
// From the leaf `modelSpec` module, NOT `./index.js` — importing the gate
// here would close an `index ↔ promptCache` cycle.
import { parseModelSpec } from './modelSpec.js'
import {
  cacheBreakpointOptionFor,
  knownSuppliers,
  needsExplicitCacheBreakpoint,
  resellsOtherMakers,
  type SupplierId,
} from './modelClients.js'

/** The provider-options value to spread onto the message that ends the
 * stable prefix. Typed against the message field we assign it to, so a
 * shape mismatch fails at compile time here (not at the call site).
 *
 * `{ type: 'ephemeral' }` is Anthropic's short-lived (~5 min) cache TTL —
 * the right grain for an agent loop that resends its prefix across
 * iterations seconds apart. */
export type MessageProviderOptions = NonNullable<ModelMessage['providerOptions']>

/**
 * The breakpoint option for whichever supplier a spec resolves to, or
 * undefined where none is needed.
 *
 * The SHAPE lives on the supplier's adapter entry. A reseller
 * passes through the maker's option, so the maker's entry is what gets
 * asked, which is the same resolution `providerNeedsExplicitCache` does.
 */
export function cacheOptionFor(modelSpec: string): MessageProviderOptions | undefined {
  let parsed: ReturnType<typeof parseModelSpec>
  try {
    parsed = parseModelSpec(modelSpec)
  } catch {
    return undefined
  }
  const owner = resellsOtherMakers(parsed.provider)
    ? parsed.model.split('/')[0]?.trim().toLowerCase()
    : parsed.provider
  if (owner === undefined) return undefined
  if (!(knownSuppliers() as readonly string[]).includes(owner)) return undefined
  return cacheBreakpointOptionFor(owner as SupplierId) as MessageProviderOptions | undefined
}

/**
 * Does the resolved model need an EXPLICIT cache breakpoint? True only
 * for Anthropic — direct (`anthropic:*`) or routed through OpenRouter
 * (`openrouter:anthropic/*`). Everything else (OpenAI, Google, and
 * non-Anthropic OpenRouter sub-providers) auto-caches, so we leave it
 * alone.
 *
 * For the OpenRouter case the sub-provider lives in the model portion
 * (`anthropic/claude-3.5-sonnet`), so we split on the first `/` and
 * compare the leading segment. Defensive: a malformed/empty spec that
 * `parseModelSpec` rejects is simply "no explicit cache" — a cache
 * decision must never throw and break a run.
 */
export function providerNeedsExplicitCache(modelSpec: string): boolean {
  let parsed: ReturnType<typeof parseModelSpec>
  try {
    parsed = parseModelSpec(modelSpec)
  } catch {
    return false
  }
  // A reseller does not answer for itself: whether a breakpoint is needed
  // belongs to the MAKER of the model being called, and a reseller
  // namespaces its ids by maker precisely so that is readable.
  if (resellsOtherMakers(parsed.provider)) {
    const maker = parsed.model.split('/')[0]?.trim().toLowerCase()
    return maker !== undefined
      && (knownSuppliers() as readonly string[]).includes(maker)
      && needsExplicitCacheBreakpoint(maker as SupplierId)
  }
  return needsExplicitCacheBreakpoint(parsed.provider)
}

/**
 * The provider-agnostic accessor every caller uses. Returns the
 * explicit cache BREAKPOINT to attach to the stable-prefix message when a
 * model's provider REQUIRES one (Anthropic, direct or via OpenRouter), or
 * `undefined` for providers that auto-cache (OpenAI, Google, non-Anthropic
 * OpenRouter sub-providers) — and `undefined` is also the natural no-op
 * when the spec is unusable.
 *
 * This is the ONE seam: no caller names a provider or the option shape.
 * A caller applies the returned value to the boundary IT knows is stable —
 * stable-prefix boundaries are semantic, not structural, so the seam can't
 * pick the message: the gate marks the system message for single-shot
 * callers; the agent loop marks its system prompt (shared by every run of
 * the agent) and its initial task (shared by the run's later turns).
 *
 * No size pre-filtering: a sub-minimum prefix is simply not cached by the
 * provider (no error, no premium) — we never estimate token length here.
 */
export function promptCacheBreakpointFor(
  modelSpec: string,
): MessageProviderOptions | undefined {
  return providerNeedsExplicitCache(modelSpec) ? cacheOptionFor(modelSpec) : undefined
}

/**
 * Is explicit prompt caching enabled? Gated by `LLM_PROMPT_CACHE_ENABLED`,
 * default ON (positive-flag convention — no double negatives): unset → on,
 * `=false` (case-insensitive) → off, anything else → on. The kill switch
 * exists so a deploy can disable Anthropic breakpoints if a provider
 * misbehaves, without a code change. Read at call time (not cached at
 * module load) so a test can flip it per case; a production env change
 * takes effect on the next process start, like any other env var.
 */
export function isPromptCacheEnabled(): boolean {
  return process.env.LLM_PROMPT_CACHE_ENABLED?.trim().toLowerCase() !== 'false'
}
