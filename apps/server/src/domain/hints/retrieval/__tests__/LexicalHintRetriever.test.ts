/**
 * LexicalHintRetriever tests.
 *
 * Pins the standalone behavior of the BM25-style `$text` retriever
 * lifted out of `HybridHintRetriever.queryLexical`. Covers the
 * hyphen-stripping cleanup, the empty-query short-circuit, the
 * `$text` failure fallback (returns [] + log warn), the filter shape
 * passed to `Hint.find`, and the per-hit result shape (lexicalScore +
 * rank populated, finalScore mirrors lexicalScore when used standalone).
 *
 * `Hint.find` is mocked at the module level so the test runs without
 * a database — same pattern the legacy HybridHintRetriever tests used.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@server/db/models/Hint.js', () => ({
  Hint: { find: vi.fn() },
}))

import { Hint } from '@server/db/models/Hint.js'
import { LexicalHintRetriever } from '@server/domain/hints/retrieval/LexicalHintRetriever.js'
import type { IHint } from '@server/db/models/Hint.js'

/** Stub `Hint.find(...)` to return the given lean docs through the
 * `find(...).sort(...).limit(...).lean().exec()` chain. */
function stubLexicalDocs(docs: Array<Partial<IHint> & { _id: string; score?: number }>) {
  const chain = {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    lean: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(docs),
  }
  vi.mocked(Hint.find).mockReturnValueOnce(chain as never)
  return chain
}

/** Stub `Hint.find(...)` to reject with a thrown error. */
function stubLexicalFailure(err: Error) {
  const chain = {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    lean: vi.fn().mockReturnThis(),
    exec: vi.fn().mockRejectedValue(err),
  }
  vi.mocked(Hint.find).mockReturnValueOnce(chain as never)
  return chain
}

beforeEach(() => {
  vi.mocked(Hint.find).mockReset()
})

describe('LexicalHintRetriever — happy path', () => {
  it('returns ScoredHints with lexicalScore, finalScore, and 1-indexed rank populated', async () => {
    stubLexicalDocs([
      { _id: 'A', score: 7.5 },
      { _id: 'B', score: 5.0 },
      { _id: 'C', score: 2.3 },
    ])

    const retriever = new LexicalHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: 'login', k: 10 })

    expect(result.map(s => s.hint._id)).toEqual(['A', 'B', 'C'])
    expect(result.map(s => s.lexicalScore)).toEqual([7.5, 5.0, 2.3])
    expect(result.map(s => s.finalScore)).toEqual([7.5, 5.0, 2.3])
    expect(result.map(s => s.rank)).toEqual([1, 2, 3])
  })

  it('respects k as the Mongo limit (no internal overfetch)', async () => {
    // Standalone callers ask for exactly k — overfetch is a fusion
    // concern that lives in HybridHintRetriever, not here.
    const chain = stubLexicalDocs([])

    const retriever = new LexicalHintRetriever()
    await retriever.query({ variantId: 'v1', queryText: 'query', k: 5 })

    expect(chain.limit).toHaveBeenCalledWith(5)
  })

  it('filters lexical query to {variantId, active: true, $text}', async () => {
    stubLexicalDocs([])

    const retriever = new LexicalHintRetriever()
    await retriever.query({ variantId: 'v-xyz', queryText: 'query', k: 10 })

    const filter = vi.mocked(Hint.find).mock.calls[0]![0] as unknown as {
      variantId: string
      active: boolean
      $text: { $search: string }
    }
    expect(filter.variantId).toBe('v-xyz')
    expect(filter.active).toBe(true)
    expect(filter.$text.$search).toBe('query')
  })

  it('projects textScore via $meta so the score field is populated', async () => {
    stubLexicalDocs([])

    const retriever = new LexicalHintRetriever()
    await retriever.query({ variantId: 'v1', queryText: 'query', k: 10 })

    const projection = vi.mocked(Hint.find).mock.calls[0]![1] as unknown as {
      score: { $meta: string }
    }
    expect(projection.score).toEqual({ $meta: 'textScore' })
  })
})

describe('LexicalHintRetriever — edge cases', () => {
  it('returns [] without calling Hint.find when the cleaned query is empty', async () => {
    const retriever = new LexicalHintRetriever()
    // Hyphens-only collapses to whitespace after cleanup → skip $text.
    const result = await retriever.query({ variantId: 'v1', queryText: '---', k: 10 })

    expect(result).toEqual([])
    expect(Hint.find).not.toHaveBeenCalled()
  })

  it('returns [] without calling Hint.find for a pure-whitespace query', async () => {
    const retriever = new LexicalHintRetriever()
    const result = await retriever.query({ variantId: 'v1', queryText: '   ', k: 10 })

    expect(result).toEqual([])
    expect(Hint.find).not.toHaveBeenCalled()
  })

  it('strips hyphens before passing the query to $text (avoids NOT-operator interpretation)', async () => {
    stubLexicalDocs([])

    const retriever = new LexicalHintRetriever()
    await retriever.query({ variantId: 'v1', queryText: 'login-btn-form', k: 10 })

    const filter = vi.mocked(Hint.find).mock.calls[0]![0] as unknown as {
      $text: { $search: string }
    }
    expect(filter.$text.$search).toBe('login btn form')
  })

  it('returns [] and logs a warning when $text query throws', async () => {
    stubLexicalFailure(new Error('text index missing'))
    const log = vi.fn()

    const retriever = new LexicalHintRetriever({ log })
    const result = await retriever.query({ variantId: 'v1', queryText: 'query', k: 10 })

    expect(result).toEqual([])
    expect(log).toHaveBeenCalledWith('debug', expect.stringContaining('$text query failed'), expect.stringContaining('text index missing'))
  })

  it('returns [] silently when $text throws and no log option supplied', async () => {
    stubLexicalFailure(new Error('any failure'))

    const retriever = new LexicalHintRetriever() // no log
    const result = await retriever.query({ variantId: 'v1', queryText: 'query', k: 10 })

    expect(result).toEqual([])
  })
})
