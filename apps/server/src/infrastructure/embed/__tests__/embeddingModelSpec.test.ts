/**
 * The stored label and the pricing spec are two different things.
 *
 * They were one value until embeddings could be bought through the
 * aggregator. Keeping them apart is what lets a routing change price
 * correctly without orphaning every vector already stored: the dense
 * retriever filters on the label, and changing it makes retrieval return
 * nothing while reporting no error at all.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  __embeddingConfigForTest,
  __resetIgnoredEmbeddingSupplierWarning,
  assertEmbeddingSupplierCanEmbed,
  embeddingModelFor,
  resolveAggregatorModelId,
  resolveEmbeddingModel,
  resolveEmbeddingModelSpec,
  resolveEmbeddingSupplier,
} from '../index.js'

const saved = { ...process.env }
beforeEach(() => {
  delete process.env.EMBEDDING_PROVIDER
  process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
})
afterEach(() => {
  process.env = { ...saved }
})

describe('choosing the embedding supplier', () => {
  it('defaults to the direct provider, which is what every install had before', () => {
    expect(resolveEmbeddingSupplier()).toBe('openai')
  })

  it('switches on an explicit setting, never on a base URL', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingSupplier()).toBe('openrouter')
  })

  it('ignores a value it does not recognize rather than guessing', () => {
    process.env.EMBEDDING_PROVIDER = 'somethingelse'
    expect(resolveEmbeddingSupplier()).toBe('openai')
  })
})

describe('the label and the spec', () => {
  it('leaves the stored label alone when the supplier changes', () => {
    // This is the whole point. Every vector already stored carries this
    // string, and the dense retriever filters on it.
    expect(resolveEmbeddingModel()).toBe('text-embedding-3-small')
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingModel()).toBe('text-embedding-3-small')
  })

  it('prices through the aggregator under the fully qualified spec', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingModelSpec()).toBe('openrouter:openai/text-embedding-3-small')
  })

  it('leaves the direct spec bare, because an unprefixed name already reads as openai', () => {
    expect(resolveEmbeddingModelSpec()).toBe('text-embedding-3-small')
  })

  it('prefixes a direct label that has a colon, so the colon is not read as a provider', () => {
    process.env.EMBEDDING_MODEL = 'second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16'
    expect(resolveEmbeddingModelSpec()).toBe('openai:second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
    // The stored label is untouched; only the accounting spec changes.
    expect(resolveEmbeddingModel()).toBe('second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
  })

  it('they diverge only when the aggregator serves it', () => {
    expect(resolveEmbeddingModelSpec()).toBe(resolveEmbeddingModel())
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingModelSpec()).not.toBe(resolveEmbeddingModel())
  })
})

/**
 * The built-in model ignores EMBEDDING_PROVIDER, as `.env.example` says.
 * Reading it first stopped the boot for a supplier that cannot embed and
 * sent another supplier's client to the local container. The usual source
 * is an `.env` written before the local model became the default.
 */
describe('the built-in model ignores the supplier setting', () => {
  const BUILT_IN = 'second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16'
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    process.env.EMBEDDING_MODEL = BUILT_IN
    delete process.env.DEFAULT_EMBEDDING_BASE_URL
    delete process.env.OPENAI_EMBEDDING_BASE_URL
    __resetIgnoredEmbeddingSupplierWarning()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  const messages = (): string[] => (warn.mock.calls as unknown[][]).map(c => String(c[0]))
  const ignoredWarnings = () =>
    messages().filter(m => m.includes('EMBEDDING_PROVIDER is set but ignored'))

  it.each(['openrouter', 'anthropic', 'google', 'ottocloud', 'openai'])(
    'with %s named, the call uses the same client and address as with nothing named',
    (named) => {
      const unset = { supplier: resolveEmbeddingSupplier(), client: embeddingModelFor(BUILT_IN).provider }
      process.env.EMBEDDING_PROVIDER = named
      expect(resolveEmbeddingSupplier()).toBe(unset.supplier)
      expect(embeddingModelFor(BUILT_IN).provider).toBe(unset.client)
      expect(__embeddingConfigForTest(resolveEmbeddingSupplier()).baseURL).toBe('http://embeddings:80/v1')
    },
  )

  it('boots with a supplier named that cannot embed', () => {
    process.env.EMBEDDING_PROVIDER = 'anthropic'
    expect(() => assertEmbeddingSupplierCanEmbed()).not.toThrow()
  })

  it('warns once per process, in fixed words that do not repeat the value', () => {
    process.env.EMBEDDING_PROVIDER = 'Some-Typo-Value'
    resolveEmbeddingSupplier()
    resolveEmbeddingSupplier()
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    resolveEmbeddingSupplier()
    expect(ignoredWarnings()).toHaveLength(1)
    expect(messages().join('\n')).not.toContain('Some-Typo-Value')
  })

  it.each([['unset', undefined], ['empty', ''], ['whitespace', '   ']])(
    'says nothing when the setting is %s',
    (_label, value) => {
      if (value === undefined) delete process.env.EMBEDDING_PROVIDER
      else process.env.EMBEDDING_PROVIDER = value
      resolveEmbeddingSupplier()
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it('a bought model still follows the setting, and the boot check still refuses one that cannot embed', () => {
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingSupplier()).toBe('openrouter')
    process.env.EMBEDDING_PROVIDER = 'anthropic'
    expect(() => assertEmbeddingSupplierCanEmbed()).toThrow(/does not serve embeddings/)
    expect(ignoredWarnings()).toEqual([])
  })
})

/**
 * Which client actually gets called.
 *
 * The branch this whole change exists for, and the one a mutation showed
 * nothing was covering: everything else here asserts on strings, and a
 * string is not a network call. `provider` is what distinguishes the two
 * built models, `openai.embedding` against `openrouter`.
 */
describe('picking the client', () => {
  it('uses the direct provider by default', () => {
    expect(embeddingModelFor('text-embedding-3-small').provider).toBe('openai.embedding')
  })

  it('uses the aggregator when the setting says so', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(embeddingModelFor('text-embedding-3-small').provider).toBe('openrouter')
  })

  it('decides per call, so a setting change is not stuck behind a restart', () => {
    expect(embeddingModelFor('m').provider).toBe('openai.embedding')
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(embeddingModelFor('m').provider).toBe('openrouter')
    delete process.env.EMBEDDING_PROVIDER
    expect(embeddingModelFor('m').provider).toBe('openai.embedding')
  })

  it('sends the wire id to the aggregator, not the stored label', () => {
    // The label is 404 on the aggregator, which namespaces every model by
    // vendor. An earlier version of this test asserted the label reached
    // the wire, which locked in a call that could never have succeeded.
    expect(embeddingModelFor('text-embedding-3-small').modelId).toBe('text-embedding-3-small')
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(embeddingModelFor('text-embedding-3-small').modelId).toBe('openai/text-embedding-3-small')
  })
})

/**
 * Three strings, each with one job. The stored label is vector
 * identity, the wire id is what the aggregator accepts, and the spec is
 * how a pricing row is keyed. Confusing any two breaks something silently.
 */
describe('the wire id', () => {
  // The wire id is now the SERVING supplier's convention rather than the
  // aggregator's by assumption, so these set the supplier.
  it('qualifies a bare label with its vendor', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveAggregatorModelId()).toBe('openai/text-embedding-3-small')
  })

  it('leaves an already-qualified label alone, so other vendors work', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    process.env.EMBEDDING_MODEL = 'google/gemini-embedding-001'
    expect(resolveAggregatorModelId()).toBe('google/gemini-embedding-001')
  })

  it('leaves the label alone for a supplier that does not resell', () => {
    // The property that makes one helper safe on both lanes.
    process.env.EMBEDDING_PROVIDER = 'openai'
    expect(resolveAggregatorModelId()).toBe('text-embedding-3-small')
  })

  it('never becomes the stored label, which stays bare', () => {
    process.env.EMBEDDING_PROVIDER = 'openrouter'
    expect(resolveEmbeddingModel()).toBe('text-embedding-3-small')
    expect(resolveAggregatorModelId()).not.toBe(resolveEmbeddingModel())
  })
})
