/**
 * Two separate things a provider can be told about thinking.
 *
 * **Reserve room to answer.** A call that spends its whole output budget
 * thinking returns nothing at all: reasoning is emitted before the tool
 * call, so the ceiling is reached with complete deliberation and zero
 * work, and the retry pays again. Observed in production — a planner
 * iteration used 32,768 of 32,768 tokens on thinking. That is not a
 * quality trade-off, it is a wasted call, so the reserve applies to
 * every agent including the judges.
 *
 * **Ask it to think less.** A different question, with a different
 * answer per agent: the agents that loop already deliberate across
 * iterations, while a judge grades once with no loop to recover from a
 * worse call. So this one is opt-in.
 *
 * Every supplier but one takes a thinking-token budget: OpenRouter and
 * OttoCloud `reasoning.max_tokens`, Anthropic `thinking.budgetTokens`,
 * Google `thinkingConfig.thinkingBudget`. For those, both mechanisms ride
 * on the one number — the reserve sets it, and "think less" shrinks it
 * further. A budget is a guarantee; an effort word is only a request, so
 * where both are available the budget is what gets sent.
 *
 * The rule is one rule for all of them: limits do not differ by supplier.
 * OttoCloud passes the budget on to whichever service it routes to, in
 * that service's own form, and keeps only the output ceiling where the
 * service has no budget to take.
 *
 * **OpenAI is the exception.** Its surface has `reasoningEffort` and
 * `maxCompletionTokens` and no separate thinking budget, so there is no
 * reserve to apply and effort is the only lever. The output ceiling still
 * applies, and the shape has to be honest about it rather than emitting
 * an option the provider does not take.
 */

import {
  knownSuppliers,
  thinkingOptionsFor,
  type SupplierId,
} from './modelClients.js'
/** How hard to think. Normalized here; each provider spells it its own
 * way, and OpenRouter and OpenAI happen to agree on these three words. */
export type ThinkingLevel = 'low' | 'medium' | 'high'

export interface ThinkingOptionsInput {
  /** `provider` from `parseModelSpec`. */
  provider: string
  /** The call's resolved output ceiling, in tokens. The reserve is
   * derived from this rather than configured separately, so the two can
   * never drift into a budget larger than the ceiling it sits inside. */
  maxOutputTokens: number
  /** Tokens held back for the answer. A floor, not a fraction: answer
   * size is set by how long a tool call or a spec file is, and does not
   * scale with the ceiling. Measured across 897 generated specs, the
   * largest ever written was ~3,500 tokens and the 99th percentile was
   * ~910, so a fixed floor clears the real workload with room to spare
   * while a percentage would hold back far more as the ceiling grows. */
  answerReserveTokens: number
  /** Set only when the caller asked for reduced thinking. */
  level?: ThinkingLevel
  /** Whether this call carries function tools. The OpenAI adapter cannot send
   * a reasoning-effort request alongside tools on the Chat Completions API it
   * pins (some reasoning models refuse the combination), so it omits effort
   * when tools are present. Every other provider ignores this. */
  hasTools?: boolean
}

/** What the AI SDK's `providerOptions` expects: keyed by provider, and
 * JSON-shaped all the way down. `unknown` is too loose — the SDK's own
 * type rejects it, which is the compiler correctly pointing out that
 * these values cross a wire. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type ProviderOptions = Record<string, Record<string, JsonValue>>

/**
 * Build the provider options for one call, or `undefined` when there is
 * nothing to say.
 *
 * Returning `undefined` rather than an empty object matters: the gate
 * spreads the result, and an empty `providerOptions` is not the same as
 * no `providerOptions` to every SDK adapter.
 */
export function buildThinkingOptions(input: ThinkingOptionsInput): ProviderOptions | undefined {
  const { provider, maxOutputTokens, answerReserveTokens, level, hasTools } = input

  // A reserve of zero disables the guard; one at or above the ceiling
  // would leave no room to think, which is worse than not asking. Both
  // fall through to "say nothing" rather than emitting a nonsense
  // budget.
  const usable = answerReserveTokens > 0 && answerReserveTokens < maxOutputTokens
  const budget = usable ? maxOutputTokens - answerReserveTokens : undefined

  // The shape each supplier wants lives on its adapter entry.
  // Scaling a requested level into a share of the budget is arithmetic and
  // stays here; what the supplier calls the field is its own.
  const scaledBudget = budget !== undefined && level
    ? Math.floor(budget * LEVEL_SCALE[level])
    : budget
  if (!(knownSuppliers() as readonly string[]).includes(provider)) return undefined
  return thinkingOptionsFor(provider as SupplierId, { scaledBudget, level, hasTools }) as
    ProviderOptions | undefined
}

/** For providers whose only lever is a token budget, a requested level
 * becomes a share of the reserve. Rough by nature: these are three words
 * mapped onto a number, and the numbers exist so "think less" means
 * something rather than nothing. */
const LEVEL_SCALE: Record<ThinkingLevel, number> = {
  low: 0.25,
  medium: 0.6,
  high: 1,
}
