/**
 * Candidate-test embedding adapter.
 *
 * Thin domain layer over `infrastructure/embed/`. Owns the
 * candidate-specific concerns:
 *
 *   - `CandidateEmbedInput` — the subset of `ICandidateTest` fields
 *     that contribute to the embed input. Intentionally loose (all
 *     optional) so the proposer can pass a partial candidate without
 *     ceremony AND the retriever can pass a query-shape input with
 *     just `name + description` populated.
 *   - `buildCandidateEmbedText(input)` — formats a candidate into
 *     the canonical text-to-embed shape. Combines name + description
 *     + steps so vectors capture both the test's title intent and
 *     its enumerated behavior. The retriever passes the user's
 *     prompt through `name` so query-side and document-side
 *     embeddings land in the same conceptual space.
 *   - Thin wrappers (`embedCandidate`, `tryEmbedCandidate`,
 *     `embedCandidatesMany`) that compose `buildCandidateEmbedText`
 *     with the entity-agnostic `embedText` / `tryEmbedText` /
 *     `embedTextsMany` primitives in `infrastructure/embed/`.
 *
 * Re-exports the env-resolvers from infrastructure so the candidate
 * retrievers can import them from one place adjacent to the embed
 * adapter (`./embed.js`) rather than reaching into infrastructure
 * directly — same convention `domain/hints/retrieval/embed.ts`
 * adopted in 3A-0 for its own consumers.
 */
import {
  embedText,
  tryEmbedText,
  embedTextsMany,
  type EmbeddingResult,
  type EmbedTextOptions,
} from '@server/infrastructure/embed/index.js'

export {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
} from '@server/infrastructure/embed/index.js'

/** Subset of `ICandidateTest` fields that contribute to the embed
 * input. Loose (all optional) so the proposer can pass a partial
 * candidate AND the retriever can pass a query-shape input. */
export interface CandidateEmbedInput {
  name?: string
  description?: string
  /** Concatenated step text — the caller flattens `steps[].perform`
   * + each step's `expect[].description` into a single block before
   * passing in. Embed input doesn't need the structure preserved
   * (the proposer's planner-shape output is what stays structured);
   * the embedding only needs the surface text. */
  stepsText?: string
}

/** Result of a successful embed call. Type alias of the entity-
 * agnostic `EmbeddingResult` so the underlying shape stays
 * single-sourced from `infrastructure/embed/`. */
export type CandidateEmbeddingResult = EmbeddingResult

/** Build the natural-language string that gets embedded for a
 * candidate. Mirrors what a planner would see when reading a
 * candidate from a reference doc — name as the heading, description
 * as the intent, steps as the enumerated behavior. Same layout the
 * retriever's query-side passes in (with the user's prompt in
 * `name`), so query and document vectors share the same conceptual
 * space.
 *
 * Format chosen for retrieval, not display:
 *
 *   [name]
 *   description
 *   Steps: stepsText
 *
 * Empty fields are silently omitted so a query input with just
 * `name` populated still produces sensible text. */
export function buildCandidateEmbedText(input: CandidateEmbedInput): string {
  const lines: string[] = []
  const name = input.name?.trim()
  if (name) lines.push(name)
  const description = input.description?.trim()
  if (description) lines.push(description)
  const stepsText = input.stepsText?.trim()
  if (stepsText) lines.push(`Steps: ${stepsText}`)
  return lines.join('\n')
}

/** Embed a single candidate. Throws on API failure — callers that
 * want best-effort semantics should use `tryEmbedCandidate`.
 *
 * `opts.usageSink` is forwarded to the embed
 * chokepoint so retrieval-time query embeds land in the run's token
 * accounting. Optional — omitting it disables accounting with no
 * change to the embed result. */
export async function embedCandidate(
  input: CandidateEmbedInput,
  opts: EmbedTextOptions = {},
): Promise<CandidateEmbeddingResult> {
  return embedText(buildCandidateEmbedText(input), opts)
}

/** Best-effort embed. Returns null on failure (logs via the optional
 * logger so the upsert path can surface the warning). Callers should
 * set `pendingEmbed: true` on the candidate when this returns null. */
export async function tryEmbedCandidate(
  input: CandidateEmbedInput,
  log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  /** Forwarded to `tryEmbedText`, so a caller's usage sink meters it. */
  opts: EmbedTextOptions = {},
): Promise<CandidateEmbeddingResult | null> {
  return tryEmbedText(buildCandidateEmbedText(input), log, opts)
}

/** Batch embed for re-extraction / migration paths. Splits inputs
 * into chunks to stay under per-request size limits; partial
 * failures don't lose the whole batch. */
export async function embedCandidatesMany(
  inputs: CandidateEmbedInput[],
  opts: { chunkSize?: number; log?: (level: 'info' | 'warn' | 'error', message: string) => void } = {},
): Promise<Array<CandidateEmbeddingResult | null>> {
  return embedTextsMany(inputs.map(buildCandidateEmbedText), opts)
}
