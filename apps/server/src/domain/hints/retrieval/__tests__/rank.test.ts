/**
 * Cosine ranking helper tests.
 *
 * Pure unit tests against the scoring logic that powers
 * `MongoHintRetriever.query`. No mocks needed — the helper is a pure
 * function over deterministic input vectors. Uses one-hot 4-dim
 * vectors so the cosine math is trivially verifiable by inspection.
 */
import { describe, it, expect } from 'vitest'
import type { IHint } from '@server/db/models/Hint.js'
import { rankByCosine } from '@server/domain/hints/retrieval/rank.js'

/** Build a minimal IHint stub with just the fields the ranker reads.
 * Cast through `unknown` because we're synthesizing only the
 * scoring-relevant subset. */
function stubHint(_id: string, vector: number[] | undefined): IHint {
  return { _id, vector } as unknown as IHint
}

describe('rankByCosine', () => {
  it('ranks an identical-direction vector first and an orthogonal vector last', () => {
    // Query: [1, 0, 0, 0]
    // Candidates:
    //   a) [1, 0, 0, 0]                — identical (cosine = 1.0)
    //   b) [0.7071, 0.7071, 0, 0]      — 45° away (cosine ≈ 0.707)
    //   c) [0, 1, 0, 0]                — orthogonal (cosine = 0)
    //   d) [-1, 0, 0, 0]               — opposite (cosine = -1)
    const queryVec = [1, 0, 0, 0]
    const candidates = [
      stubHint('a', [1, 0, 0, 0]),
      stubHint('b', [0.7071, 0.7071, 0, 0]),
      stubHint('c', [0, 1, 0, 0]),
      stubHint('d', [-1, 0, 0, 0]),
    ]

    const result = rankByCosine(queryVec, candidates, 4, 4)

    expect(result.map(s => s.hint._id)).toEqual(['a', 'b', 'c', 'd'])
    expect(result[0].denseScore).toBeCloseTo(1, 5)
    expect(result[1].denseScore).toBeCloseTo(0.707, 2)
    expect(result[2].denseScore).toBeCloseTo(0, 5)
    expect(result[3].denseScore).toBeCloseTo(-1, 5)
  })

  it('caps results at k', () => {
    const queryVec = [1, 0, 0, 0]
    const candidates = [
      stubHint('a', [1, 0, 0, 0]),
      stubHint('b', [0.9, 0.1, 0, 0]),
      stubHint('c', [0.5, 0.5, 0, 0]),
      stubHint('d', [0.2, 0.8, 0, 0]),
    ]

    const result = rankByCosine(queryVec, candidates, 2, 4)

    expect(result).toHaveLength(2)
    expect(result.map(s => s.hint._id)).toEqual(['a', 'b'])
    expect(result[0].rank).toBe(1)
    expect(result[1].rank).toBe(2)
  })

  it('filters out vectors whose dimension count differs from expected', () => {
    // Candidate `b` has 3 dims instead of 4 — should be silently
    // skipped (defense-in-depth even though the DB-level filter on
    // `embeddingModel` should have caught it upstream).
    const queryVec = [1, 0, 0, 0]
    const candidates = [
      stubHint('a', [1, 0, 0, 0]),
      stubHint('b', [1, 0, 0]),
      stubHint('c', [0.5, 0.5, 0, 0]),
    ]

    const result = rankByCosine(queryVec, candidates, 5, 4)

    expect(result.map(s => s.hint._id)).toEqual(['a', 'c'])
  })

  it('skips candidates with a missing vector entirely', () => {
    const queryVec = [1, 0, 0, 0]
    const candidates = [
      stubHint('a', [1, 0, 0, 0]),
      stubHint('b', undefined),
      stubHint('c', [0.5, 0.5, 0, 0]),
    ]

    const result = rankByCosine(queryVec, candidates, 5, 4)

    expect(result.map(s => s.hint._id)).toEqual(['a', 'c'])
  })

  it('populates phase-2-ready ScoredHint shape: lexicalScore=null, finalScore=denseScore', () => {
    // Locks in the contract that the retrieval log + Phase 2 hybrid
    // depend on: even in v1, every result carries the structurally
    // correct shape so the schema is stable across phases.
    const queryVec = [1, 0, 0, 0]
    const candidates = [stubHint('a', [1, 0, 0, 0])]

    const result = rankByCosine(queryVec, candidates, 1, 4)

    expect(result[0].lexicalScore).toBeNull()
    expect(result[0].finalScore).toBe(result[0].denseScore)
    expect(result[0].rank).toBe(1)
  })

  it('returns an empty array when no candidates pass the dimension filter', () => {
    const queryVec = [1, 0, 0, 0]
    const candidates = [stubHint('a', [1, 0, 0]), stubHint('b', undefined)]

    const result = rankByCosine(queryVec, candidates, 5, 4)

    expect(result).toEqual([])
  })

  it('returns an empty array when the query vector dim does not match expected', () => {
    // Defends against env drift: if `HINT_EMBEDDING_DIMENSIONS` is
    // misconfigured or the provider returns an unexpected width, the
    // ranker fails closed rather than throwing or yielding nonsense
    // scores.
    const queryVec = [1, 0, 0]
    const candidates = [stubHint('a', [1, 0, 0, 0]), stubHint('b', [0, 1, 0, 0])]

    const result = rankByCosine(queryVec, candidates, 5, 4)

    expect(result).toEqual([])
  })
})
