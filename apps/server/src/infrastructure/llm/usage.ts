/**
 * Cross-supplier LLM usage normalization.
 *
 * AI SDK 7 reports every supplier's usage in one shape: `inputTokens` is
 * the whole input, and `inputTokenDetails` splits it into fresh tokens,
 * cache reads and cache writes; `outputTokenDetails.reasoningTokens`
 * carries thinking. Each supplier's adapter fills those fields from its own
 * response (Anthropic's `cache_read_input_tokens` and
 * `cache_creation_input_tokens`, OpenAI's `cached_tokens`, and so on), so
 * this module reads the SDK's fields and no supplier's.
 *
 * The one per-supplier thing left here is the reported charge: OpenRouter
 * puts a cost in its metadata, and OttoCloud puts its charge on a response
 * header. Where each sits lives on the supplier's adapter entry.
 *
 * Pricing reads these counts as recorded: `inputTokens` includes cache
 * reads and writes, and `computeRunCostCents` takes both out before it
 * prices fresh input, so neither is charged twice.
 */
import {
  reportedCostOf,
  reportedCostCentsFromHeaders,
  reportsCacheWriteMetric,
  knownSuppliers,
  type SupplierId,
} from './modelClients.js'
import { parseModelSpec } from './modelSpec.js'


export interface CacheTokens {
  /** Cache-read tokens. Cheaper than fresh input (~0.1× on Anthropic,
   * ~0.5× on OpenAI). */
  cacheReadTokens: number
  /** Cache-write / cache-creation tokens. Anthropic only today
   * (~1.25× fresh input); other providers we route through don't bill
   * a separate cache-write. */
  cacheWriteTokens?: number
}

/** Coerce an unknown to a non-negative integer; anything else → 0. */
function asCount(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0
}

/**
 * Coerce a seller-reported cost to cents, or `undefined` when there
 * isn't one.
 *
 * Deliberately NOT `asCount`. Three differences, each load-bearing:
 *
 *   - **Zero is an answer.** A free model reports `0`, which is a real
 *     price, not a missing field. `asCount` collapses it to 0 and we
 *     could no longer tell "free" from "didn't say".
 *   - **The result is fractional.** Most single calls cost a small
 *     fraction of a cent. Rounding here would zero nearly all of them.
 *     `computeRunCostCents` already rounds once per (agent, model)
 *     tuple for exactly this reason; we match that and round nowhere
 *     before it.
 *   - **Absent, null, non-numeric and negative all mean "no figure",**
 *     which reads as `undefined` so a caller falls back to the rate
 *     card and marks the number as its own estimate.
 */
function asReportedCostCents(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v * 100 : undefined
}

/**
 * Pull the seller's reported cost out of a provider-metadata blob, in
 * cents, or `undefined` when there isn't one.
 *
 * Exported because two callers need it and only one of them can use
 * {@link normalizeUsage}. Chat calls hand the SDK's usage object through
 * the normalizer; embedding calls cannot, because their usage is
 * `{ tokens }` rather than the input/output shape the normalizer reads,
 * so running them through it would zero every count. The cost lives in
 * the same place on both paths, so that part is shared and the rest is
 * not.
 */
export function extractReportedCostCents(
  providerMetadata?: unknown,
  responseHeaders?: Record<string, string | undefined>,
): number | undefined {
  // WHERE the figure sits is the supplier's business and lives on its
  // adapter entry. What a figure is worth, and that absent, null,
  // non-numeric and negative all mean "no figure", is this module's.
  const fromNamespace = asReportedCostCents(reportedCostOf(providerMetadata))
  if (fromNamespace !== undefined) return fromNamespace
  // A supplier whose SDK strips the cost from the body reports it on a
  // response header instead, ALREADY in cents. No dollar conversion:
  // the header carries cents, unlike the namespace figure which is
  // dollars/credits. No supplier declares both, so precedence never bites.
  return reportedCostCentsFromHeaders(responseHeaders)
}

/**
 * The cache-read and cache-write counts of an AI SDK 7 result's `usage`.
 *
 * Both come from `usage.inputTokenDetails`, which every supplier's adapter
 * fills. Typed `unknown` because call sites hand over the raw SDK field;
 * missing, null, non-numeric and negative values read as 0, so an adapter
 * that leaves a field out never throws or records garbage.
 */
export function extractCacheTokens(usage: unknown): CacheTokens {
  const details = inputTokenDetailsOf(usage)
  // Cache-write stays ABSENT when nobody measured it. A supplier that
  // reports the metric and says 0 wrote no cache; one that does not report
  // it at all told us nothing, and flattening both to 0 here would lose
  // that distinction before anyone could act on it. The cost path gets its
  // 0 at the `normalizeUsage` boundary below.
  const cacheWriteTokens = details.cacheWriteTokens === undefined || details.cacheWriteTokens === null
    ? undefined
    : asCount(details.cacheWriteTokens)
  return { cacheReadTokens: asCount(details.cacheReadTokens), cacheWriteTokens }
}

/** `usage.inputTokenDetails`, or an empty record when it is missing. */
function inputTokenDetailsOf(usage: unknown): Record<string, unknown> {
  const details = (usage as { inputTokenDetails?: unknown } | null | undefined)?.inputTokenDetails
  return details && typeof details === 'object' ? details as Record<string, unknown> : {}
}

/** `usage.outputTokenDetails.reasoningTokens`, as a count. */
function reasoningTokensOf(usage: unknown): number {
  const details = (usage as { outputTokenDetails?: { reasoningTokens?: unknown } } | null | undefined)?.outputTokenDetails
  return asCount(details?.reasoningTokens)
}

/**
 * The one normalized usage shape every LLM call records. Carries
 * the back-compat trio (`promptTokens` / `completionTokens` /
 * `totalTokens`) that existing callers + `TokenTracker` already read,
 * PLUS the cross-provider breakdown.
 *
 * Raw counts, as the SDK reports them. `inputTokens` is the whole input:
 * fresh tokens, cache reads and cache writes together, for every supplier
 * (AI SDK 7 sums them for Anthropic, whose own `input_tokens` leaves the
 * cached ones out). Pricing takes cache reads and writes back out before
 * it prices fresh input. `promptTokens === inputTokens` and
 * `completionTokens === outputTokens` by construction — the duplication
 * is the intentional cost of not breaking the trio's existing readers.
 */
export interface NormalizedUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  /**
   * What the seller says this call cost, in cents, when the seller says
   * so at all. `undefined` means nobody told us and the caller
   * should price it from the rate card and mark it as an estimate.
   *
   * **Fractional on purpose. Do not round this.** A single call is
   * usually a fraction of a cent, and `computeRunCostCents` rounds once
   * per (agent, model) tuple so a drilldown never loses 0.4¢ to
   * rounding. Rounding here would defeat that and zero most calls.
   *
   * Two suppliers report one, because each is the seller. OpenRouter puts it
   * in the body; OttoCloud puts its charge on the `x-ottocloud-charge-cents`
   * response header, and that header is the figure we are billed. Both are
   * real charges, not estimates. The direct providers return token counts
   * and leave the arithmetic to us.
   */
  reportedCostCents?: number
}

/**
 * Normalize an AI-SDK result's `usage` + `providerMetadata` into the
 * single {@link NormalizedUsage} shape. Reuses {@link extractCacheTokens}
 * for the cache counts; everything else is a defensive read of AI SDK 7's
 * usage fields. Never returns null/NaN — a missing field reads 0 (so the
 * trio stays populated for back-compat).
 *
 * `providerMetadata` and `responseHeaders` carry only the reported charge.
 */
export function normalizeUsage(
  usage: unknown,
  providerMetadata?: unknown,
  responseHeaders?: Record<string, string | undefined>,
): NormalizedUsage {
  const u = (usage ?? {}) as Record<string, unknown>
  const inputTokens = asCount(u.inputTokens)
  const outputTokens = asCount(u.outputTokens)
  // Prefer the provider's reported total; fall back to input+output when
  // the field is absent (some adapters omit it).
  const totalTokens = asCount(u.totalTokens) || inputTokens + outputTokens
  const reasoningTokens = reasoningTokensOf(usage)
  const { cacheReadTokens, cacheWriteTokens } = extractCacheTokens(usage)
  // The boundary where "nobody measured" becomes 0. Deliberate and
  // documented: the cost path and the rollup take a number, and
  // making the field optional the whole way through is a five-file ripple
  // for a value that is written once. `providerSupportsCacheWriteMetric`
  // is how a reader tells an unmeasured 0 from a measured one.
  const cacheWriteForCost = cacheWriteTokens ?? 0
  // The seller's own figure, when the seller is an aggregator that bills
  // us and therefore knows. OpenRouter returns it on every response now;
  // its old opt-in flag is deprecated, so there is nothing to switch on.
  // Denominated in credits, and one credit is one US dollar.
  const reportedCostCents = extractReportedCostCents(providerMetadata, responseHeaders)
  return {
    promptTokens: inputTokens,
    completionTokens: outputTokens,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: cacheWriteForCost,
    reasoningTokens,
    ...(reportedCostCents !== undefined ? { reportedCostCents } : {}),
  }
}

/**
 * Whether the supplier behind a model spec reports cache-write tokens at
 * all.
 *
 * The reason this exists: `NormalizedUsage.cacheWriteTokens` is a number,
 * and a 0 means two different things. From a supplier that reports the
 * metric it means no cache was written. From one that does not, it means
 * nobody looked. The cost path treats both as zero deliberately, because
 * making the field optional end to end is a five-file ripple for a value
 * written once. Any reporting or display layer that needs to tell them
 * apart asks this instead.
 *
 * Static, per supplier. An unparseable or unknown spec answers false,
 * which is the safe reading: claim a measurement only where there is one.
 */
export function providerSupportsCacheWriteMetric(modelSpec: string): boolean {
  let provider: string
  try {
    ;({ provider } = parseModelSpec(modelSpec))
  } catch {
    return false
  }
  if (!(knownSuppliers() as readonly string[]).includes(provider)) return false
  return reportsCacheWriteMetric(provider as SupplierId)
}
