/**
 * Which supplier serves embeddings when nobody said.
 *
 * **These cases all name a hosted model, and that is the point.**
 * Letting the keys choose a supplier only applies when the model is one
 * a supplier serves. The default model now runs on this machine, and it
 * speaks one protocol, so it pins its own supplier and the keys have no
 * say. Every case below is about the other world: somebody chose a
 * hosted model, and we have to work out who to buy it from.
 *
 * The first aggregator support for embeddings left the
 * default pointing at the direct provider, so a fresh clone holding one
 * aggregator key still needed a second key before it could embed. The two
 * risks in fixing that pull opposite ways, and both are tested here:
 * a new install with one key must work, and an existing install must not
 * silently move to a different supplier under a deploy.
 *
 * Environment only. `resolveEmbeddingSupplier` reads `process.env` and
 * returns a string, so there is nothing to mock.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'

const { resolveEmbeddingSupplier, assertEmbeddingSupplierCanEmbed } = await import(
  '@server/infrastructure/embed/index.js'
)

const saved = { ...process.env }

/** Clear every variable the resolver reads, so each case states its own
 * world completely rather than inheriting the developer's shell. */
beforeEach(() => {
  delete process.env.EMBEDDING_PROVIDER
  delete process.env.DEFAULT_EMBEDDING_API_KEY
  delete process.env.OPENAI_EMBEDDING_API_KEY
  delete process.env.OPENAI_API_KEY
  delete process.env.OPENROUTER_API_KEY
  // See the note above: key inference is the hosted-model path.
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
})

afterAll(() => {
  process.env = { ...saved }
})

describe('an explicit setting', () => {
  it('sends embeddings to the aggregator when asked', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    process.env.OPENAI_API_KEY = 'sk-direct'

    // Set even though a direct key is present: the whole point of the
    // variable is to override what the keys imply.
    expect(resolveEmbeddingSupplier()).toBe('openrouter')
  })

  it('sends them direct when asked, even with only an aggregator key', () => {
    process.env.EMBEDDING_PROVIDER = 'openai'
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('is read case- and space-insensitively, as it always was', () => {
    process.env.EMBEDDING_PROVIDER = '  OpenRouter  '

    expect(resolveEmbeddingSupplier()).toBe('openrouter')
  })
})

describe('with nothing set', () => {
  it('uses the aggregator when that is the only key there is', () => {
    // The clone case, and the reason this changed. One key should be
    // enough to run the product.
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveEmbeddingSupplier()).toBe('openrouter')
  })

  it('keeps using the direct provider when a direct key exists', () => {
    // The regression this guards. An install that has been embedding
    // against the direct provider must not move suppliers because a
    // deploy changed a default. Moving would strand every stored vector:
    // retrieval filters on the label of the model that produced them.
    process.env.OPENAI_API_KEY = 'sk-direct'

    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('still prefers the direct provider when BOTH keys exist', () => {
    // Most existing deployments look exactly like this, having added an
    // aggregator key for chat while embeddings stayed where they were.
    process.env.OPENAI_API_KEY = 'sk-direct'
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('honors the neutral embedding key as a direct key', () => {
    // `DEFAULT_EMBEDDING_API_KEY` is the canonical name for the direct
    // side; an install using it has chosen a direct supplier just as
    // deliberately as one using the vendor-specific name.
    process.env.DEFAULT_EMBEDDING_API_KEY = 'sk-neutral'

    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('falls back to direct when there is no key at all', () => {
    // Nothing can serve. The call fails either way, and failing on the
    // path every install used before this is the less surprising of two
    // bad answers.
    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('ignores a key that is only whitespace', () => {
    // An empty value in a compose file or a `.env` is absence dressed up,
    // and treating it as a real key would route to a supplier that cannot
    // authenticate.
    process.env.OPENAI_API_KEY = '   '
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveEmbeddingSupplier()).toBe('openrouter')
  })
})

describe('the aggregator lane and the superseded embedding key', () => {
  it('uses the old embedding key name when that is what is set', async () => {
    // The promise the rename makes is that an old name keeps working. This
    // lane read the canonical name only, so a deployment that had never
    // renamed lost its embedding key the moment it pointed embeddings at
    // the aggregator, and fell back to the chat credential instead.
    const { resolveAggregatorEmbeddingApiKeyForTest } = await import(
      '@server/infrastructure/embed/index.js'
    )
    process.env.OPENAI_EMBEDDING_API_KEY = 'sk-legacy-embedding'
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveAggregatorEmbeddingApiKeyForTest()).toBe('sk-legacy-embedding')
  })

  it('falls through to the aggregator key when no embedding key is set', async () => {
    const { resolveAggregatorEmbeddingApiKeyForTest } = await import(
      '@server/infrastructure/embed/index.js'
    )
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(resolveAggregatorEmbeddingApiKeyForTest()).toBe('sk-aggregator')
  })
})

describe('a setting naming a supplier the build does not know', () => {
  it('falls back to the keys, and says so exactly once', () => {
    // Two assertions in one case on purpose: the warning fires once per
    // process, so a second case could never see it and would be asserting
    // on test order rather than on behavior.
    //
    // Falling back matters because a deployment carrying a typo kept
    // working before this slice and has to keep working through it.
    // Recognizing supplier names is a new capability, not a new way to
    // fail. Warning matters because silence would leave someone believing
    // a setting is in force while it is being ignored.
    const seen: string[] = []
    const original = console.warn
    console.warn = (msg: string) => { seen.push(msg) }
    let supplier: string
    try {
      process.env.EMBEDDING_PROVIDER = 'not-a-supplier'
      process.env.OPENROUTER_API_KEY = 'sk-aggregator'
      supplier = resolveEmbeddingSupplier()
      resolveEmbeddingSupplier()
      resolveEmbeddingSupplier()
    } finally {
      console.warn = original
    }

    expect(supplier).toBe('openrouter')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('not-a-supplier')
  })
})

describe('the boot check on the embedding supplier', () => {
  it('passes on the direct lane', () => {
    process.env.OPENAI_API_KEY = 'sk-direct'

    expect(() => assertEmbeddingSupplierCanEmbed()).not.toThrow()
  })

  it('passes on the aggregator lane', () => {
    process.env.OPENROUTER_API_KEY = 'sk-aggregator'

    expect(() => assertEmbeddingSupplierCanEmbed()).not.toThrow()
  })

  it('stops the boot when the setting names a supplier that cannot embed', () => {
    // The main case this check exists for. Before, the setting
    // silently meant the direct provider for any value but one, so asking
    // for a chat-only supplier embedded against a different one instead
    // of saying anything.
    process.env.EMBEDDING_PROVIDER = 'anthropic'

    expect(() => assertEmbeddingSupplierCanEmbed()).toThrow(/does not serve embeddings/)
  })

  it('names the setting to change, not just the problem', () => {
    process.env.EMBEDDING_PROVIDER = 'google'

    expect(() => assertEmbeddingSupplierCanEmbed()).toThrow(/EMBEDDING_PROVIDER/)
  })
})
