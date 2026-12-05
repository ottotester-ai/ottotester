/**
 * Pure scoring helper extracted from `MongoHintRetriever` for testability.
 *
 * Filters candidates whose stored vector doesn't match the expected
 * dimension count (defense-in-depth), computes cosine similarity, sorts
 * descending, and returns the top-k as `ScoredHint`s with ranks
 * populated. v1's `finalScore` mirrors `denseScore`; phase-2 hybrid
 * blends in lexical signals here without changing the call sites.
 */
import { cosineSimilarity } from 'ai'
import type { IHint } from '@server/db/models/Hint.js'
import type { ScoredHint } from './types.js'

export function rankByCosine(
  queryVector: number[],
  candidates: IHint[],
  k: number,
  expectedDimensions: number,
): ScoredHint[] {
  // Guard against env drift / provider returning unexpected width.
  // `cosineSimilarity` would either throw or yield nonsense scores if
  // the query vector's dim doesn't match what the candidates were
  // filtered against. Fail closed (empty result) so the caller logs the
  // empty-retrieval signal and the underlying misconfiguration surfaces
  // through the same path as "no hints exist for this variant".
  if (queryVector.length !== expectedDimensions) return []

  const scored = candidates
    .filter(h => Array.isArray(h.vector) && h.vector.length === expectedDimensions)
    .map(h => ({
      hint: h,
      denseScore: cosineSimilarity(queryVector, h.vector!),
    }))

  scored.sort((a, b) => b.denseScore - a.denseScore)

  return scored.slice(0, k).map((s, idx): ScoredHint => ({
    hint: s.hint,
    denseScore: s.denseScore,
    lexicalScore: null,
    finalScore: s.denseScore,
    rank: idx + 1,
  }))
}
