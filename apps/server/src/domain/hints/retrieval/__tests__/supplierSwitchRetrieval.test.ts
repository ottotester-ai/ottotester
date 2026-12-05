/**
 * Vectors survive a change of embedding supplier.
 *
 * This is the criterion that fails silently if it fails at all. Dense
 * retrieval filters candidates on `embeddingModel`, matching the label
 * stored beside each vector. Change that label when the supplier changes
 * and every stored vector stops matching: `Hint.find` returns nothing,
 * the hybrid retriever falls back to lexical, and no error is raised
 * anywhere. You would notice as slightly worse hints, weeks later, with
 * nothing in a log to explain it.
 *
 * So the test writes a hint under today's label, flips the supplier, and
 * asserts the query still finds it. The provider boundary is mocked and
 * nothing else, because the point is which label the query filters on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const find = vi.fn()

vi.mock('@server/db/models/Hint.js', () => ({
  Hint: { find: (...args: unknown[]) => find(...args) },
}))

/** Override the only real network boundary and nothing else. The module
 * also re-exports the model resolvers the retriever reads, and replacing
 * it wholesale would take those with it — which would make this test pass
 * or fail for reasons unrelated to what it is checking. */
vi.mock('@server/domain/hints/retrieval/embed.js', async () => ({
  ...(await vi.importActual<Record<string, unknown>>(
    '@server/domain/hints/retrieval/embed.js',
  )),
  embedHint: async () => ({
    vector: VECTOR,
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: VECTOR.length,
    embeddedAt: new Date(),
  }),
}))

const { MongoHintRetriever } = await import(
  '@server/domain/hints/retrieval/MongoHintRetriever.js'
)

/** A hint embedded before anyone changed the supplier. Its label is the
 * bare model name, which is what every stored vector carries today. */
const STORED_LABEL = 'text-embedding-3-small'

/** Full-width so the ranker's dimension guard passes. It fails closed on
 * a mismatch, which is correct and which quietly returns nothing, so a
 * short fixture would look exactly like the bug this test exists to
 * catch. */
const VECTOR = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))

const saved = { ...process.env }

beforeEach(() => {
  find.mockReset()
  find.mockReturnValue({
    lean: () => ({
      exec: async () => [
        {
          _id: 'hint-1',
          variantId: 'v-1',
          pattern: 'a hint embedded before the switch',
          vector: VECTOR,
          embeddingModel: STORED_LABEL,
          active: true,
        },
      ],
    }),
  })
  process.env.EMBEDDING_MODEL = STORED_LABEL
  // Pinned alongside the label because the fixture vector is 1536 wide.
  // The default is 384, and the ranker fails closed on a
  // width mismatch, so without this the case returns nothing and looks
  // exactly like the bug it exists to catch.
  process.env.EMBEDDING_DIMENSIONS = '1536'
  delete process.env.EMBEDDING_PROVIDER
})

afterEach(() => {
  process.env = { ...saved }
})

/** The `embeddingModel` value the retriever filtered candidates on. */
function filteredLabel(): unknown {
  const query = find.mock.calls[0]?.[0] as Record<string, unknown> | undefined
  return query?.embeddingModel
}

describe('switching embedding supplier', () => {
  it('still finds vectors stored before the switch', async () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'

    const hits = await new MongoHintRetriever().query({
      variantId: 'v-1',
      queryText: 'something failed',
      k: 5,
    })

    expect(hits.length).toBeGreaterThan(0)
    expect(filteredLabel()).toBe(STORED_LABEL)
  })

  it('filters on the same label whether or not the supplier changed', async () => {
    await new MongoHintRetriever().query({ variantId: 'v-1', queryText: 'q', k: 5 })
    const direct = filteredLabel()

    find.mockClear()
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    await new MongoHintRetriever().query({ variantId: 'v-1', queryText: 'q', k: 5 })

    expect(filteredLabel()).toBe(direct)
  })

  it('never filters on the pricing spec, which would match nothing', async () => {
    // `openrouter:openai/text-embedding-3-small` is how the call is
    // priced. No stored vector carries it, so filtering on it would
    // return an empty set and look like "no relevant hints".
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    await new MongoHintRetriever().query({ variantId: 'v-1', queryText: 'q', k: 5 })

    expect(String(filteredLabel())).not.toContain('openrouter:')
    expect(String(filteredLabel())).not.toContain('/')
  })
})
