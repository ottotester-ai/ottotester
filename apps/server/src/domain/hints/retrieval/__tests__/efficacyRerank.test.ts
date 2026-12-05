/**
 * Efficacy re-rank stage tests.
 *
 * `applyEfficacyRerank` is the post-fusion stage that multiplies a
 * retriever's `finalScore` by a bounded efficacy multiplier and
 * re-sorts. Two behaviors are load-bearing and locked here:
 *
 *   - SHADOW MODE (flag off, the default): an exact pass-through. The
 *     SAME array reference comes back — same elements, same order,
 *     same scores, same ranks. This is the shadow-mode guarantee that
 *     keeps the re-rank inert by default.
 *   - FLAG ON: the list is re-ranked by `finalScore × efficacyMultiplier`,
 *     a fresh 1-indexed `rank` is stamped, and the input is not mutated.
 *
 * The stage is a pure function over `ScoredHint[]` — no Mongo, no
 * retriever plumbing — so these tests construct `ScoredHint` stubs
 * directly and only toggle `HINT_EFFICACY_RERANK`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { IHint } from '@server/db/models/Hint.js'
import type { ScoredHint } from '@server/domain/hints/retrieval/types.js'
import { applyEfficacyRerank } from '@server/domain/hints/retrieval/efficacyRerank.js'

/** Build a minimal IHint stub carrying just the efficacy counters the
 * re-rank reads. */
function makeHint(
  id: string,
  counts: { effectiveCount?: number; adoptedCount?: number } = {},
): IHint {
  return { _id: id, ...counts } as unknown as IHint
}

/** Build a ScoredHint with a given final score; `denseScore` /
 * `lexicalScore` are set so we can assert they pass through verbatim. */
function makeScored(
  id: string,
  finalScore: number,
  rank: number,
  counts: { effectiveCount?: number; adoptedCount?: number } = {},
): ScoredHint {
  return {
    hint: makeHint(id, counts),
    denseScore: finalScore,
    lexicalScore: null,
    finalScore,
    rank,
  }
}

const FLAG = 'HINT_EFFICACY_RERANK'

describe('applyEfficacyRerank', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env[FLAG]
  })

  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG]
    else process.env[FLAG] = saved
  })

  describe('shadow mode — flag OFF (default)', () => {
    it('returns the input array UNTOUCHED (same reference) when the flag is unset', () => {
      delete process.env[FLAG]
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }), // proven-ineffective
        makeScored('B', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }), // proven-effective
      ]
      const result = applyEfficacyRerank(input)

      // Same reference — proves zero work was done.
      expect(result).toBe(input)
    })

    it('preserves order, scores, and ranks exactly with the flag off', () => {
      delete process.env[FLAG]
      // B is proven-effective and A proven-ineffective — flag-ON this
      // would reorder them; flag-OFF it must NOT.
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScored('B', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]
      const result = applyEfficacyRerank(input)

      expect(result.map(s => s.hint._id)).toEqual(['A', 'B'])
      expect(result.map(s => s.finalScore)).toEqual([0.9, 0.5])
      expect(result.map(s => s.rank)).toEqual([1, 2])
    })

    it('is a pass-through for an explicit falsy flag value', () => {
      process.env[FLAG] = 'false'
      const input = [makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 })]
      expect(applyEfficacyRerank(input)).toBe(input)
    })

    it('returns [] unchanged for an empty input', () => {
      delete process.env[FLAG]
      const input: ScoredHint[] = []
      expect(applyEfficacyRerank(input)).toBe(input)
    })
  })

  describe('flag ON — efficacy re-rank', () => {
    it('reorders so a proven-effective hint overtakes a proven-ineffective one', () => {
      process.env[FLAG] = 'true'
      // A: finalScore 0.9, proven-INEFFECTIVE (0/100) → multiplier ≈ 0.514
      //    → 0.9 × 0.514 ≈ 0.463
      // B: finalScore 0.5, proven-EFFECTIVE (100/100) → multiplier ≈ 1.485
      //    → 0.5 × 1.485 ≈ 0.742
      // B should now rank above A despite a lower raw finalScore.
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScored('B', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]
      const result = applyEfficacyRerank(input)

      expect(result.map(s => s.hint._id)).toEqual(['B', 'A'])
      expect(result.map(s => s.rank)).toEqual([1, 2])
    })

    it('multiplies finalScore by the efficacy multiplier (0.5 + efficacyWeight)', () => {
      process.env[FLAG] = 'true'
      // Neutral cold-start hint (0/0) → efficacyWeight 0.5 → multiplier 1.0.
      // A no-op on the score itself.
      const input = [makeScored('A', 0.8, 1, { effectiveCount: 0, adoptedCount: 0 })]
      const [a] = applyEfficacyRerank(input)
      expect(a!.finalScore).toBeCloseTo(0.8, 10)
    })

    it('leaves a neutral cold-start hint at the same score (multiplier 1.0)', () => {
      process.env[FLAG] = 'true'
      // Both hints unrated → multiplier 1.0 each → order unchanged.
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 0 }),
        makeScored('B', 0.6, 2, { effectiveCount: 0, adoptedCount: 0 }),
      ]
      const result = applyEfficacyRerank(input)
      expect(result.map(s => s.hint._id)).toEqual(['A', 'B'])
      expect(result[0]!.finalScore).toBeCloseTo(0.9, 10)
      expect(result[1]!.finalScore).toBeCloseTo(0.6, 10)
    })

    it('stamps fresh 1-indexed ranks reflecting the new order', () => {
      process.env[FLAG] = 'true'
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScored('B', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]
      const result = applyEfficacyRerank(input)
      expect(result.map(s => s.rank)).toEqual([1, 2])
      // and the rank matches the new sorted position
      expect(result[0]!.hint._id).toBe('B')
      expect(result[1]!.hint._id).toBe('A')
    })

    it('passes denseScore / lexicalScore / hint through verbatim', () => {
      process.env[FLAG] = 'true'
      const input: ScoredHint[] = [
        {
          hint: makeHint('A', { effectiveCount: 5, adoptedCount: 5 }),
          denseScore: 0.71,
          lexicalScore: 4.2,
          finalScore: 0.6,
          rank: 1,
        },
      ]
      const [a] = applyEfficacyRerank(input)
      expect(a!.denseScore).toBe(0.71)
      expect(a!.lexicalScore).toBe(4.2)
      expect(a!.hint._id).toBe('A')
    })

    it('does not mutate the input array or its entries', () => {
      process.env[FLAG] = 'true'
      const input = [
        makeScored('A', 0.9, 1, { effectiveCount: 0, adoptedCount: 100 }),
        makeScored('B', 0.5, 2, { effectiveCount: 100, adoptedCount: 100 }),
      ]
      const snapshotIds = input.map(s => s.hint._id)
      const snapshotScores = input.map(s => s.finalScore)
      const snapshotRanks = input.map(s => s.rank)

      const result = applyEfficacyRerank(input)

      // A new array, not the input.
      expect(result).not.toBe(input)
      // Input untouched.
      expect(input.map(s => s.hint._id)).toEqual(snapshotIds)
      expect(input.map(s => s.finalScore)).toEqual(snapshotScores)
      expect(input.map(s => s.rank)).toEqual(snapshotRanks)
    })

    it('keeps the retriever order for hints with equal efficacy-weighted scores', () => {
      process.env[FLAG] = 'true'
      // Both hints are unrated (multiplier 1.0) and share the same
      // finalScore — the original relative order must survive.
      const input = [
        makeScored('A', 0.5, 1, { effectiveCount: 0, adoptedCount: 0 }),
        makeScored('B', 0.5, 2, { effectiveCount: 0, adoptedCount: 0 }),
      ]
      const result = applyEfficacyRerank(input)
      expect(result.map(s => s.hint._id)).toEqual(['A', 'B'])
    })
  })
})

/**
 * Negative scores must still move the right way.
 *
 * Plain multiplication reverses the stage below zero: a proven hint's
 * multiplier above 1 makes a negative score more negative and sinks it,
 * while a proven-bad hint's multiplier below 1 floats it up. The dense
 * retriever sets `finalScore` to raw cosine, which lives in [-1, 1], so
 * this is reachable — the hybrid default uses RRF and never goes
 * negative, which is why it went unnoticed.
 */
describe('applyEfficacyRerank — scores below zero', () => {
  const proven = { adoptedCount: 20, effectiveCount: 20 }
  const unproven = { adoptedCount: 0, effectiveCount: 0 }

  /** Equal scores, so the multiplier alone decides. A proven hint that
   * starts materially behind is NOT expected to overtake — the stage
   * nudges order, it does not override the retriever. */
  function scoredPair(): Array<Record<string, unknown>> {
    return [
      { hint: { _id: 'unproven', ...unproven }, denseScore: -0.20, lexicalScore: null, finalScore: -0.20, rank: 1 },
      { hint: { _id: 'proven', ...proven }, denseScore: -0.20, lexicalScore: null, finalScore: -0.20, rank: 2 },
    ]
  }

  it('lifts a proven hint above an equally scored unproven one when both are negative', () => {
    process.env.HINT_EFFICACY_RERANK = 'true'
    const out = applyEfficacyRerank(scoredPair() as never) as unknown as Array<{ hint: { _id: string } }>
    expect(out[0]!.hint._id).toBe('proven')
    delete process.env.HINT_EFFICACY_RERANK
  })

  it('does not make a proven hint more negative', () => {
    process.env.HINT_EFFICACY_RERANK = 'true'
    const out = applyEfficacyRerank([
      { hint: { _id: 'proven', ...proven }, denseScore: -0.20, lexicalScore: null, finalScore: -0.20, rank: 1 },
    ] as never) as unknown as Array<{ finalScore: number }>
    expect(out[0]!.finalScore).toBeGreaterThan(-0.20)
    delete process.env.HINT_EFFICACY_RERANK
  })

  it('still raises a proven hint when scores are positive', () => {
    // The ordinary path, unchanged — the guard must not alter it.
    process.env.HINT_EFFICACY_RERANK = 'true'
    const out = applyEfficacyRerank([
      { hint: { _id: 'unproven', ...unproven }, denseScore: 0.50, lexicalScore: null, finalScore: 0.50, rank: 1 },
      { hint: { _id: 'proven', ...proven }, denseScore: 0.45, lexicalScore: null, finalScore: 0.45, rank: 2 },
    ] as never) as unknown as Array<{ hint: { _id: string } }>
    expect(out[0]!.hint._id).toBe('proven')
    delete process.env.HINT_EFFICACY_RERANK
  })
})
