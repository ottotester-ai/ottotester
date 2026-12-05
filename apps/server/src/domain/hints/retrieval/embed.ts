/**
 * Hint embedding adapter.
 *
 * Thin domain-adapter layer over `infrastructure/embed/`. Owns the
 * hint-specific concerns:
 *
 *   - `HintEmbedInput` — the subset of `IHint` fields that contribute
 *     to the embed input (intentionally loose so `upsertHints` can
 *     pass a partial candidate without ceremony)
 *   - `buildEmbedText(input)` — formats a hint into the canonical
 *     text-to-embed shape, mirroring what the LLM already sees in the
 *     existing prompts so the query-side and document-side
 *     embeddings sit in the same conceptual space
 *   - Thin per-hint wrappers (`embedHint`, `tryEmbedHint`,
 *     `embedHintsMany`) that compose `buildEmbedText` with the
 *     entity-agnostic `embedText` / `tryEmbedText` / `embedTextsMany`
 *     primitives in `infrastructure/embed/`
 *
 * Re-exports `resolveEmbeddingModel`, `resolveEmbeddingDimensions`
 * and `__resetEmbeddingDeprecationWarns` from
 * the infrastructure layer so existing consumers
 * (`MongoHintRetriever`, `fetchHints`, `hintUpsert`, the backfill
 * script, the dedup test) keep importing from this module verbatim.
 * That kept the 3A-0 PR transparent for hints' callers — the lift
 * was a structural refactor, not an API change.
 *
 * `HintEmbeddingResult` is preserved as a type alias for the
 * entity-agnostic `EmbeddingResult` so `IHint` upsert paths and the
 * `hintRepository`'s type import don't break.
 */
import {
  embedText,
  tryEmbedText,
  embedTextsMany,
  type EmbeddingResult,
  type EmbedTextOptions,
} from '@server/infrastructure/embed/index.js'

// ── Re-exports for backward compat ─────────────────────────────
// Pre-3A-0 consumers imported these directly from this module. The
// primitives live in `infrastructure/embed/` now; re-exporting here
// keeps the lift transparent so no consumer needed to change in the
// same PR. New consumers (e.g. `domain/candidateTests/retrieval/`)
// should import from `@server/infrastructure/embed/index.js`
// directly — the codebase uses explicit `.js` ESM specifiers
// throughout (`@server/infrastructure/llm/index.js`,
// `@server/infrastructure/playwright/index.js`, etc.); the
// directory-import shorthand isn't enabled by the resolver.
export {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  // Threshold policy is domain data, but resolving it against the
  // configured model is this adapter's side of the line.
  perModelValue,
  __resetEmbeddingDeprecationWarns,
} from '@server/infrastructure/embed/index.js'

/** Subset of `IHint` fields that contribute to the embed input. The
 * type is intentionally loose (all optional) so `upsertHints` can pass
 * a partial candidate without ceremony. */
export interface HintEmbedInput {
  category?: string
  element?: string
  pattern?: string
  antipattern?: string
  selector?: string
}

/** Result of a successful embed call. Mirrors the shape persisted on
 * `IHint` so the upsert path can spread it onto the document directly.
 * Type-alias of the entity-agnostic `EmbeddingResult` from
 * `infrastructure/embed/` so the underlying shape stays single-sourced. */
export type HintEmbeddingResult = EmbeddingResult

/** Build the natural-language string that gets embedded for a hint.
 * Mirrors what the LLM already sees in the existing prompts so the
 * query-side and document-side embeddings sit in the same conceptual
 * space. The format is also what the retrieval log records as
 * `queryText` for retrieval-vs-topk comparisons. */
export function buildEmbedText(input: HintEmbedInput): string {
  const category = input.category || 'unknown'
  const element = input.element ?? ''
  const pattern = input.pattern ?? ''
  const lines: string[] = [`[${category}] ${element}: ${pattern}`.trim()]
  if (input.antipattern) lines.push(`Antipattern: ${input.antipattern}`)
  if (input.selector) lines.push(`Selector: ${input.selector}`)
  return lines.join('\n')
}

/** Embed a single hint. Throws on API failure — callers that want
 * best-effort semantics should use `tryEmbedHint`. Thin wrapper over
 * `embedText` that composes the hint-specific `buildEmbedText`
 * formatter.
 *
 * `opts` carries the run's usage sink. It once had no options argument
 * at all, so no caller COULD meter a hint embed even wanting
 * to, and every hint written during a run spent money that appeared
 * nowhere. The chokepoint underneath always supported it; this wrapper was
 * the missing link. */
export async function embedHint(
  input: HintEmbedInput,
  opts: EmbedTextOptions = {},
): Promise<HintEmbeddingResult> {
  return embedText(buildEmbedText(input), opts)
}

/** Best-effort embed. Returns null on failure (logs via the optional
 * logger so the upsert path can surface the warning to the run log).
 * Callers should set `pendingEmbed: true` on the hint when this
 * returns null. Thin wrapper over `tryEmbedText`. */
export async function tryEmbedHint(
  input: HintEmbedInput,
  log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  opts: EmbedTextOptions = {},
): Promise<HintEmbeddingResult | null> {
  return tryEmbedText(buildEmbedText(input), log, opts)
}

/** Batch embed for the backfill script. Splits inputs into chunks to
 * stay under per-request size limits and so partial failures don't
 * lose the whole batch. Returns an array aligned with `inputs` —
 * entries are `null` for items whose chunk failed. Thin wrapper over
 * `embedTextsMany`. */
export async function embedHintsMany(
  inputs: HintEmbedInput[],
  opts: { chunkSize?: number; log?: (level: 'info' | 'warn' | 'error', message: string) => void } = {},
): Promise<Array<HintEmbeddingResult | null>> {
  return embedTextsMany(inputs.map(buildEmbedText), opts)
}
