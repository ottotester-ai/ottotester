/**
 * Hint retrieval barrel.
 *
 * Exports the public surface and a factory that picks the retriever
 * implementation based on env. Only `dense` shipped at first; later
 * work registers `hybrid` (dense + lexical + RRF) and `pgvector` (post-
 * Postgres-migration) here.
 *
 * Call sites (healer, generator) should use `getHintRetriever()`
 * instead of constructing implementations directly so the env switch
 * applies uniformly.
 */
export type {
  ScoredHint,
  HintQueryOpts,
  HintRetriever,
  RetrievalProvenance,
  RetrievalResult,
} from './types.js'
export { MongoHintRetriever } from './MongoHintRetriever.js'
export { LexicalHintRetriever } from './LexicalHintRetriever.js'
export { HybridHintRetriever, rrfFuse, RRF_DAMPENING_K } from './HybridHintRetriever.js'
export {
  buildEmbedText,
  embedHint,
  tryEmbedHint,
  embedHintsMany,
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  type HintEmbedInput,
  type HintEmbeddingResult,
} from './embed.js'
export { resolveRetrievalMode, type HintRetrievalMode } from './mode.js'
export { applyEfficacyRerank } from './efficacyRerank.js'
export { fetchHintsForAgent, hydrateHintsById, type FetchHintsForAgentOpts } from './fetchHints.js'
export { getHintRetriever, type HintRetrieverKind } from './retrieverFactory.js'
export {
  buildHintQueryText,
  type QueryLine,
  type BuildHintQueryTextOpts,
} from './queryBuilder.js'
