/**
 * Candidate-test retrieval barrel.
 *
 * Re-exports the public surface of the retrieval module so consumers
 * import from one path (`@server/domain/candidateTests/retrieval`)
 * rather than reaching into individual files. Mirrors the
 * `domain/hints/retrieval/` barrel discipline.
 *
 * NEW CONSUMERS — pick the right retriever for your call:
 *   - `HybridCandidateTestRetriever` is the default (RRF over dense
 *     + lexical). Use this unless you have a reason not to.
 *   - `MongoCandidateTestRetriever` (dense-only) and
 *     `LexicalCandidateTestRetriever` (lexical-only) are exported
 *     for an eval harness / inspector to compare the three axes
 *     side-by-side. They are NOT the default for planner
 *     augmentation.
 */
export type {
  CandidateTestRetriever,
  CandidateTestQueryOpts,
  ScoredCandidateTest,
} from './types.js'

export { MongoCandidateTestRetriever } from './MongoCandidateTestRetriever.js'
export { LexicalCandidateTestRetriever } from './LexicalCandidateTestRetriever.js'
export {
  HybridCandidateTestRetriever,
  rrfFuse,
  RRF_DAMPENING_K,
} from './HybridCandidateTestRetriever.js'

export { rankByCosine } from './rank.js'

// Re-export the candidate-specific embed adapter from one place so a
// caller that wants to embed for write-side use can import from the
// same barrel as retrievers.
export {
  buildCandidateEmbedText,
  embedCandidate,
  tryEmbedCandidate,
  embedCandidatesMany,
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  type CandidateEmbedInput,
  type CandidateEmbeddingResult,
} from './embed.js'
