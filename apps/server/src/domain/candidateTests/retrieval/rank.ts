/**
 * Pure scoring helper extracted from `MongoCandidateTestRetriever` for
 * testability. Mirrors `domain/hints/retrieval/rank.ts` for hints.
 *
 * Filters candidates whose stored vector doesn't match the expected
 * dimension count (defense-in-depth), computes cosine similarity,
 * sorts descending, and returns the top-k as `ScoredCandidateTest`s
 * with ranks populated. `finalScore` mirrors `denseScore` here; the
 * hybrid retriever's RRF pass overwrites it.
 */
import { cosineSimilarity } from 'ai'
import type { ICandidateTest } from '@server/db/models/CandidateTest.js'
import type { ScoredCandidateTest } from './types.js'

export function rankByCosine(
  queryVector: number[],
  candidates: ICandidateTest[],
  k: number,
  expectedDimensions: number,
): ScoredCandidateTest[] {
  // Guard against env drift / provider returning unexpected width.
  // `cosineSimilarity` would either throw or yield nonsense scores
  // if the query vector's dim doesn't match what the candidates were
  // filtered against. Fail closed (empty result) so the caller logs
  // the empty-retrieval signal and the underlying misconfiguration
  // surfaces through the same path as "no candidates exist for this
  // application".
  if (queryVector.length !== expectedDimensions) return []

  const scored = candidates
    .filter(c => Array.isArray(c.vector) && c.vector.length === expectedDimensions)
    .map(c => ({
      candidate: c,
      denseScore: cosineSimilarity(queryVector, c.vector!),
    }))

  scored.sort((a, b) => b.denseScore - a.denseScore)

  return scored.slice(0, k).map((s, idx): ScoredCandidateTest => ({
    candidate: s.candidate,
    denseScore: s.denseScore,
    lexicalScore: null,
    finalScore: s.denseScore,
    rank: idx + 1,
  }))
}
