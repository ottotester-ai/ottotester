/**
 * RRF fusion correctness tests.
 *
 * `rrfFuse` is the math that turns dense + lexical ranked lists into
 * the final candidate ordering. Pinning the behavior here so a
 * future change to the algorithm (different K, different weighting,
 * different tie-breaking) is detected at unit-test time rather than
 * surfaced as a quiet regression in planner-augmentation quality.
 *
 * Identical structure to `domain/hints/retrieval/`'s rrfFuse tests
 * (which we duplicated the fusion logic from) but typed against
 * `ScoredCandidateTest`. The two impls are intentionally
 * parallel — pinning both means a behavior drift in one isn't a
 * silent divergence.
 */
import { describe, it, expect } from 'vitest'
import { rrfFuse, RRF_DAMPENING_K } from '../HybridCandidateTestRetriever.js'
import type { ScoredCandidateTest } from '../types.js'
import type { ICandidateTest } from '@server/db/models/CandidateTest.js'

/** Builds a minimal `ICandidateTest` shape — only the fields the
 * fusion math reads (`_id`). Anything else is stubbed with a cast so
 * the test stays focused on fusion behavior. */
function fakeCandidate(id: string): ICandidateTest {
  return { _id: id } as ICandidateTest
}

/** Build a ranked list of scored candidates with sequential 1-indexed
 * ranks — the input shape the lexical and dense retrievers produce. */
function rank(...ids: string[]): ScoredCandidateTest[] {
  return ids.map((id, i) => ({
    candidate: fakeCandidate(id),
    denseScore: undefined,
    lexicalScore: null,
    finalScore: 0, // overwritten by rrfFuse anyway
    rank: i + 1,
  }))
}

describe('rrfFuse — basic correctness', () => {
  it('returns empty when both inputs are empty', () => {
    expect(rrfFuse([], [], 5)).toEqual([])
  })

  it('degrades to dense-only when lexical is empty', () => {
    const dense = rank('a', 'b', 'c')
    const out = rrfFuse(dense, [], 5)
    expect(out.map(r => r.candidate._id)).toEqual(['a', 'b', 'c'])
    // finalScore should be 1/(K+1), 1/(K+2), 1/(K+3) — descending.
    expect(out[0]!.finalScore).toBeCloseTo(1 / (RRF_DAMPENING_K + 1))
    expect(out[1]!.finalScore).toBeCloseTo(1 / (RRF_DAMPENING_K + 2))
    expect(out[0]!.finalScore).toBeGreaterThan(out[1]!.finalScore)
  })

  it('degrades to lexical-only when dense is empty', () => {
    const lexical = rank('x', 'y')
    const out = rrfFuse([], lexical, 5)
    expect(out.map(r => r.candidate._id)).toEqual(['x', 'y'])
  })

  it('merges entries appearing in BOTH lists (sums RRF contributions)', () => {
    const dense = rank('a', 'b')
    const lexical = rank('b', 'c')
    const out = rrfFuse(dense, lexical, 5)
    const byId = new Map(out.map(r => [r.candidate._id, r]))
    // `b` ranked 2 in dense + 1 in lexical → score = 1/(K+2) + 1/(K+1).
    expect(byId.get('b')?.finalScore).toBeCloseTo(
      1 / (RRF_DAMPENING_K + 2) + 1 / (RRF_DAMPENING_K + 1),
    )
    // `a` only in dense at rank 1.
    expect(byId.get('a')?.finalScore).toBeCloseTo(1 / (RRF_DAMPENING_K + 1))
    // `c` only in lexical at rank 2.
    expect(byId.get('c')?.finalScore).toBeCloseTo(1 / (RRF_DAMPENING_K + 2))
  })

  it("the merged candidate ranks first when it scores highest", () => {
    // `b` in both lists → highest fused score → rank 1.
    const dense = rank('a', 'b')
    const lexical = rank('b', 'c')
    const out = rrfFuse(dense, lexical, 5)
    expect(out[0]!.candidate._id).toBe('b')
    expect(out[0]!.rank).toBe(1)
  })

  it('respects the k cap (returns at most k items)', () => {
    const dense = rank('a', 'b', 'c', 'd', 'e')
    const lexical = rank('e', 'f', 'g', 'h', 'i')
    const out = rrfFuse(dense, lexical, 3)
    expect(out).toHaveLength(3)
  })

  it('outputs 1-indexed ranks in descending finalScore order', () => {
    const dense = rank('a', 'b', 'c')
    const out = rrfFuse(dense, [], 3)
    expect(out.map(r => r.rank)).toEqual([1, 2, 3])
    for (let i = 1; i < out.length; i++) {
      expect(out[i - 1]!.finalScore).toBeGreaterThanOrEqual(out[i]!.finalScore)
    }
  })
})

describe('rrfFuse — score preservation for both retrievers', () => {
  it('keeps both denseScore and lexicalScore on a doc that appears in both lists', () => {
    const dense: ScoredCandidateTest[] = [{
      candidate: fakeCandidate('a'),
      denseScore: 0.92,
      lexicalScore: null,
      finalScore: 0.92,
      rank: 1,
    }]
    const lexical: ScoredCandidateTest[] = [{
      candidate: fakeCandidate('a'),
      denseScore: undefined,
      lexicalScore: 5.1,
      finalScore: 5.1,
      rank: 1,
    }]
    const out = rrfFuse(dense, lexical, 5)
    expect(out[0]!.denseScore).toBe(0.92)
    expect(out[0]!.lexicalScore).toBe(5.1)
  })
})
