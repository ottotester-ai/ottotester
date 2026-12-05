/**
 * HybridHintRetriever tests.
 *
 * Covers RRF fusion arithmetic, the dense-failure-propagates contract,
 * and the lexical-overfetch wiring. Lexical *mechanics* (hyphen
 * cleanup, empty-query short-circuit, $text failure handling) are
 * covered by `LexicalHintRetriever.test.ts` — Hybrid composes that
 * retriever and trusts its contract.
 *
 * Both composed retrievers (MongoHintRetriever for dense, the new
 * LexicalHintRetriever for lexical) are mocked at the module level so
 * we control their `query` output to isolate the fusion logic from
 * Mongo plumbing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/domain/hints/retrieval/MongoHintRetriever.js', () => ({
  MongoHintRetriever: vi.fn(),
}))
vi.mock('@server/domain/hints/retrieval/LexicalHintRetriever.js', () => ({
  LexicalHintRetriever: vi.fn(),
}))

import { MongoHintRetriever } from '@server/domain/hints/retrieval/MongoHintRetriever.js'
import { LexicalHintRetriever } from '@server/domain/hints/retrieval/LexicalHintRetriever.js'
import { HybridHintRetriever } from '@server/domain/hints/retrieval/HybridHintRetriever.js'
import type { IHint } from '@server/db/models/Hint.js'
import type { ScoredHint, HintQueryOpts } from '@server/domain/hints/retrieval/types.js'

/** Build a minimal IHint stub — only the fields the retriever and
 * fusion logic actually read. */
function makeHint(id: string, overrides: Partial<IHint> = {}): IHint {
  return { _id: id, ...overrides } as unknown as IHint
}

function makeScored(id: string, denseScore: number, rank: number): ScoredHint {
  return {
    hint: makeHint(id),
    denseScore,
    lexicalScore: null,
    finalScore: denseScore,
    rank,
  }
}

function makeLexScored(id: string, lexScore: number, rank: number): ScoredHint {
  return {
    hint: makeHint(id),
    lexicalScore: lexScore,
    finalScore: lexScore,
    rank,
  }
}

/** Stub the dense `query` method on the next-constructed Mongo
 * retriever instance. Each Hybrid constructor invocation creates a new
 * `MongoHintRetriever`; this controls what that instance's `query`
 * returns. Uses a regular function (not arrow) so vitest can `new` it
 * — arrow functions aren't constructors and the Hybrid retriever calls
 * `new MongoHintRetriever(...)` in its constructor. */
function stubDenseResults(scored: ScoredHint[] | Error) {
  const queryFn = vi.fn()
  if (scored instanceof Error) queryFn.mockRejectedValue(scored)
  else queryFn.mockResolvedValue(scored)
  vi.mocked(MongoHintRetriever).mockImplementationOnce(
    function MockMongoHintRetriever(this: MongoHintRetriever) {
      ;(this as unknown as { query: typeof queryFn }).query = queryFn
    } as unknown as new () => MongoHintRetriever,
  )
  return queryFn
}

/** Same pattern as the dense stub, for the new composed lexical
 * retriever. Returns the `query` mock so individual tests can assert
 * on the arguments Hybrid passed in (overfetched k, etc.). */
function stubLexicalResults(scored: ScoredHint[] | Error) {
  const queryFn = vi.fn<(opts: HintQueryOpts) => Promise<ScoredHint[]>>()
  if (scored instanceof Error) queryFn.mockRejectedValue(scored)
  else queryFn.mockResolvedValue(scored)
  vi.mocked(LexicalHintRetriever).mockImplementationOnce(
    function MockLexicalHintRetriever(this: LexicalHintRetriever) {
      ;(this as unknown as { query: typeof queryFn }).query = queryFn
    } as unknown as new () => LexicalHintRetriever,
  )
  return queryFn
}

beforeEach(() => {
  vi.mocked(MongoHintRetriever).mockReset()
  vi.mocked(LexicalHintRetriever).mockReset()
})

describe('HybridHintRetriever — RRF fusion', () => {
  it('fuses dense + lexical via 1/(k+rank) and sorts desc', async () => {
    // Hint A: rank 1 in dense, rank 3 in lexical → 1/61 + 1/63 ≈ 0.03224
    // Hint B: rank 2 in dense only                → 1/62             ≈ 0.01613
    // Hint C: rank 1 in lexical only              → 1/61             ≈ 0.01639
    // Hint D: rank 3 in dense, rank 2 in lexical  → 1/63 + 1/62      ≈ 0.03200
    // Sorted desc: A, D, C, B.
    stubDenseResults([
      makeScored('A', 0.9, 1),
      makeScored('B', 0.8, 2),
      makeScored('D', 0.7, 3),
    ])
    stubLexicalResults([
      makeLexScored('C', 5.0, 1),
      makeLexScored('D', 4.0, 2),
      makeLexScored('A', 3.0, 3),
    ])

    const retriever = new HybridHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'login', k: 10 })

    expect(result.map(s => s.hint._id)).toEqual(['A', 'D', 'C', 'B'])

    const [a, d, c, b] = result
    expect(a!.finalScore).toBeCloseTo(1 / 61 + 1 / 63, 6)
    expect(d!.finalScore).toBeCloseTo(1 / 63 + 1 / 62, 6)
    expect(c!.finalScore).toBeCloseTo(1 / 61, 6)
    expect(b!.finalScore).toBeCloseTo(1 / 62, 6)
    expect(a!.rank).toBe(1)
    expect(b!.rank).toBe(4)
  })

  it('verifies the specific A-vs-B arithmetic from the design brief', async () => {
    // A: rank 1 in dense, rank 3 in lexical → 1/61 + 1/63 ≈ 0.03224
    // B: rank 2 in dense, absent from lexical → 1/62      ≈ 0.01613
    stubDenseResults([makeScored('A', 0.9, 1), makeScored('B', 0.8, 2)])
    stubLexicalResults([
      makeLexScored('X', 5.0, 1), // rank 1 lexical, not in dense (filler)
      makeLexScored('Y', 4.0, 2), // rank 2 lexical, not in dense (filler)
      makeLexScored('A', 3.0, 3), // rank 3 lexical
    ])

    const retriever = new HybridHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    const a = result.find(s => s.hint._id === 'A')!
    const b = result.find(s => s.hint._id === 'B')!
    expect(a.finalScore).toBeCloseTo(1 / 61 + 1 / 63, 6)
    expect(b.finalScore).toBeCloseTo(1 / 62, 6)
    expect(a.finalScore).toBeGreaterThan(b.finalScore)
  })

  it('merges denseScore + lexicalScore when a hint appears in both lists', async () => {
    stubDenseResults([makeScored('A', 0.92, 1)])
    stubLexicalResults([makeLexScored('A', 7.5, 1)])

    const retriever = new HybridHintRetriever()
    const [result] = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    expect(result!.hint._id).toBe('A')
    expect(result!.denseScore).toBe(0.92)
    expect(result!.lexicalScore).toBe(7.5)
  })

  it('keeps lexicalScore: null on dense-only hits (mirrors v1 convention)', async () => {
    stubDenseResults([makeScored('A', 0.5, 1)])
    stubLexicalResults([])

    const retriever = new HybridHintRetriever()
    const [result] = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    expect(result!.hint._id).toBe('A')
    expect(result!.denseScore).toBe(0.5)
    expect(result!.lexicalScore).toBeNull()
  })

  it('leaves denseScore undefined on lexical-only hits', async () => {
    stubDenseResults([])
    stubLexicalResults([makeLexScored('A', 4.2, 1)])

    const retriever = new HybridHintRetriever()
    const [result] = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    expect(result!.hint._id).toBe('A')
    expect(result!.denseScore).toBeUndefined()
    expect(result!.lexicalScore).toBe(4.2)
  })

  it('slices to top k after fusion + rank-stamping', async () => {
    stubDenseResults([
      makeScored('A', 0.9, 1),
      makeScored('B', 0.8, 2),
      makeScored('C', 0.7, 3),
    ])
    stubLexicalResults([])

    const retriever = new HybridHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'q', k: 2 })

    expect(result).toHaveLength(2)
    expect(result.map(s => s.hint._id)).toEqual(['A', 'B'])
    expect(result.map(s => s.rank)).toEqual([1, 2])
  })
})

describe('HybridHintRetriever — composition contract', () => {
  it('over-fetches lexical by 4x to give RRF re-ranking headroom', async () => {
    stubDenseResults([])
    const lexicalQuery = stubLexicalResults([])

    const retriever = new HybridHintRetriever()
    await retriever.query({ variantId: 'v1', queryText: 'q', k: 5 })

    // Hybrid forwards everything in queryOpts but multiplies k by
    // LEXICAL_OVERFETCH (4) so the composed lexical retriever returns
    // enough candidates for RRF to re-rank.
    expect(lexicalQuery).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v1', queryText: 'q', k: 20 }),
    )
  })

  it('propagates dense failures (matches MongoHintRetriever contract)', async () => {
    stubDenseResults(new Error('embedding api down'))
    // Lexical would succeed if it ran, but the dense throw must
    // propagate without being swallowed.
    stubLexicalResults([makeLexScored('A', 2.0, 1)])

    const retriever = new HybridHintRetriever()
    await expect(
      retriever.query({ variantId: 'v1', queryText: 'q', k: 10 }),
    ).rejects.toThrow('embedding api down')
  })

  it('returns [] when both dense and lexical are empty', async () => {
    stubDenseResults([])
    stubLexicalResults([])

    const retriever = new HybridHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    expect(result).toEqual([])
  })

  it('degrades to dense-only when lexical returns [] (e.g. $text index missing)', async () => {
    // LexicalHintRetriever's own contract is to return [] + log warn
    // on $text failure (covered in its own test). Here we just verify
    // Hybrid handles an empty lexical result cleanly — same behavior
    // as before the refactor, just expressed through composition.
    stubDenseResults([makeScored('A', 0.7, 1), makeScored('B', 0.6, 2)])
    stubLexicalResults([])

    const retriever = new HybridHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'q', k: 10 })

    expect(result.map(s => s.hint._id)).toEqual(['A', 'B'])
    expect(result.every(s => s.lexicalScore === null)).toBe(true)
  })
})
