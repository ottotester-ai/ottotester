/**
 * Sink-threading test for the in-run dense retriever.
 *
 * Proves the query-time embed's tokens flow all the way through every
 * hop: `query` → `embedCandidate` → `embedText` →
 * the run's `TokenTracker` sink. The query embed happens BEFORE the
 * corpus lookup, so an empty (mocked) candidate pool still exercises
 * the embed + accounting path while keeping the test off a real Mongo.
 *
 * `ai` is mocked (ESM namespace — `vi.mock` passthrough idiom) to
 * control `embed`; the `CandidateTest` model is mocked so `find` needs
 * no database and the module's Mongoose registration side effect is
 * skipped.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return { ...actual, embed: vi.fn() }
})

vi.mock('@server/db/models/CandidateTest.js', () => ({
  CandidateTest: {
    // Query embeds first, then loads the corpus; an empty pool short-
    // circuits ranking but the embed (and its accounting) already ran.
    find: vi.fn(() => ({ lean: () => ({ exec: () => Promise.resolve([]) }) })),
  },
}))

import { embed } from 'ai'
import { MongoCandidateTestRetriever } from '@server/domain/candidateTests/retrieval/MongoCandidateTestRetriever.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'

beforeEach(() => {
  // Pinned rather than read through to the default: this case is about
  // usage accounting, not about which model is default, and the default
  // has moved before.
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
  process.env.EMBEDDING_DIMENSIONS = '1536'

  vi.mocked(embed).mockReset()
})

describe('MongoCandidateTestRetriever — usage sink threading', () => {
  it('records the query embed tokens into the run tracker byModel', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1, 0.2], usage: { tokens: 77 } } as never)
    const tracker = new TokenTracker()
    const retriever = new MongoCandidateTestRetriever()

    const results = await retriever.query({
      applicationId: 'app-1',
      queryText: 'sign in and reach the dashboard',
      k: 5,
      usageSink: tracker.asUsageSink(),
    })

    // Empty (mocked) corpus → no scored candidates...
    expect(results).toEqual([])
    // ...but the query embed's tokens were still accounted.
    const byModel = tracker.getByModel()
    expect(byModel['text-embedding-3-small']?.promptTokens).toBe(77)
    expect(byModel['text-embedding-3-small']?.totalTokens).toBe(77)
  })

  it('does not throw and records nothing when no sink is passed', async () => {
    vi.mocked(embed).mockResolvedValue({ embedding: [0.1], usage: { tokens: 9 } } as never)
    const retriever = new MongoCandidateTestRetriever()

    const results = await retriever.query({
      applicationId: 'app-1',
      queryText: 'anything',
      k: 3,
    })

    expect(results).toEqual([])
  })
})
