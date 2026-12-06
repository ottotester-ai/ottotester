/**
 * The one place that builds a model client.
 *
 * Three things are worth a test here, and they are the three the old
 * shape got wrong.
 *
 * **The call shape per supplier.** Two suppliers need `.chat(...)` and two
 * are plain callables. That used to be a four-case switch in
 * `resolveModel`; getting it wrong is not a type error and shows up as a
 * runtime "Failed to parse URL from /responses" deep inside an agent.
 *
 * **Reuse.** The aggregator's embedding client was rebuilt on every embed,
 * which a backfill does hundreds of times a pass. A cache that silently
 * stops working is invisible without an assertion on construction count.
 *
 * **The capability answer.** It has to come from the adapter table, not a
 * second list, or the two drift and the boot check passes on a supplier
 * that cannot embed.
 *
 * The SDK constructors are mocked, and nothing else. What is under test is
 * the table and the cache, not whether the AI SDK works.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupplierId } from '../modelClients.js'

/** Counts constructions so the reuse test can assert on them, and returns
 * a stand-in whose shape says which builder made it and how it was called. */
const built = { openai: 0, anthropic: 0, google: 0, openrouter: 0 }
/** The settings the aggregator's client was last built with, so a test can
 * see which address a wrapped model will call. */
const lastAggregatorConfig: { baseURL?: string } = {}

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: (config: { apiKey?: string; baseURL?: string }) => {
    built.openai++
    return {
      chat: (m: string) => `openai.chat:${m}@${config.baseURL}`,
      embedding: (m: string) => `openai.embedding:${m}`,
    }
  },
}))
vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: (config: { baseURL?: string }) => {
    built.anthropic++
    return (m: string) => `anthropic.call:${m}@${config.baseURL ?? 'sdk-default'}`
  },
}))
vi.mock('@ai-sdk/google', () => ({
  createGoogle: (config: { baseURL?: string }) => {
    built.google++
    return (m: string) => `google.call:${m}@${config.baseURL ?? 'sdk-default'}`
  },
}))
vi.mock('@openrouter/ai-sdk-provider', () => ({
  createOpenRouter: (config: { baseURL?: string }) => {
    built.openrouter++
    lastAggregatorConfig.baseURL = config.baseURL
    return {
      // A minimal model, because the engine wraps OpenRouter's chat model
      // (see reasoningReplay) and the wrapper reads these fields.
      chat: (m: string) => ({
        specificationVersion: 'v2',
        provider: 'openrouter.chat',
        modelId: m,
        supportedUrls: {},
        // Answers one short reply, so a test can make a whole call.
        doGenerate: async () => ({
          content: [{ type: 'text', text: 'ok' }],
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        }),
        doStream: async () => { throw new Error('not called') },
      }),
      textEmbeddingModel: (m: string) => `openrouter.embedding:${m}`,
    }
  },
}))

const {
  chatModel,
  embeddingModel,
  supplierCanEmbed,
  knownSuppliers,
  assertSupplierCanEmbed,
  __resetModelClients,
  OPENAI_DEFAULT_BASE_URL,
} = await import('../modelClients.js')

beforeEach(() => {
  __resetModelClients()
  built.openai = 0
  built.anthropic = 0
  built.google = 0
  built.openrouter = 0
})

describe('the call shape each supplier needs', () => {
  it('sends OpenAI through chat, never the bare callable', () => {
    // The bare callable defaults to the Responses API, which our
    // chat-shaped prompts and many proxies do not speak.
    expect(chatModel('openai', 'gpt-5.4-mini', { baseURL: OPENAI_DEFAULT_BASE_URL })).toBe(
      `openai.chat:gpt-5.4-mini@${OPENAI_DEFAULT_BASE_URL}`,
    )
  })

  it('sends the aggregator through chat too, for the same reason', () => {
    // Wrapped (see reasoningReplay), so read what the wrapper wraps.
    const model = chatModel('openrouter', 'anthropic/claude-haiku-4-5', {}) as { provider: string; modelId: string }
    expect(model.provider).toBe('openrouter.chat')
    expect(model.modelId).toBe('anthropic/claude-haiku-4-5')
  })

  it('calls Anthropic as a plain function', () => {
    expect(chatModel('anthropic', 'claude-haiku-4-5', {})).toBe(
      'anthropic.call:claude-haiku-4-5@sdk-default',
    )
  })

  it('calls Google as a plain function', () => {
    expect(chatModel('google', 'gemini-2.0-flash', {})).toBe(
      'google.call:gemini-2.0-flash@sdk-default',
    )
  })

  it('passes a base URL through when one is given', () => {
    expect(chatModel('anthropic', 'claude-haiku-4-5', { baseURL: 'https://proxy/v1' })).toBe(
      'anthropic.call:claude-haiku-4-5@https://proxy/v1',
    )
  })

  it('sends OttoCloud through the aggregator\'s chat client, at the configured gateway', () => {
    // The aggregator's client, because it is the one that can send a
    // thinking budget and send a model's signed reasoning back.
    const model = chatModel('ottocloud', 'anthropic/claude-sonnet-4', {
      apiKey: 'occ_secret',
      baseURL: 'https://gw.example/v1',
    }) as { provider: string; modelId: string }
    expect(model.provider).toBe('ottocloud.chat')
    expect(model.modelId).toBe('anthropic/claude-sonnet-4')
    expect(lastAggregatorConfig.baseURL).toBe('https://gw.example/v1')
    expect(built.openai).toBe(0)
  })

  it('refuses to build OttoCloud with no address, so a call cannot leak the credential to another service', () => {
    // Security, not ergonomics: the client with no base URL defaults to the
    // aggregator's host, which would send the prompt there and hand the
    // OttoCloud credential to a third party as a bearer token.
    expect(() =>
      chatModel('ottocloud', 'anthropic/claude-sonnet-4', { apiKey: 'occ_secret' }),
    ).toThrow(/no gateway address configured.*MODEL_BASE_URL_OTTOCLOUD/)
  })
})

describe('keeping the built client', () => {
  it('builds once and reuses for the same supplier and settings', () => {
    chatModel('openai', 'a', { apiKey: 'k' })
    chatModel('openai', 'b', { apiKey: 'k' })
    chatModel('openai', 'c', { apiKey: 'k' })

    expect(built.openai).toBe(1)
  })

  it('rebuilds when the settings change', () => {
    // A cache that ignored this would hand back a client pointed at the
    // old key after a config reload, which is worse than not caching.
    chatModel('openai', 'a', { apiKey: 'first' })
    chatModel('openai', 'a', { apiKey: 'second' })

    expect(built.openai).toBe(2)
  })

  it('keeps a supplier chat client separate from its embedding client', () => {
    // They read different settings on purpose, so one slot for both would
    // hand the embedding key to a chat call.
    chatModel('openai', 'gpt-5.4-mini', { apiKey: 'chat-key' })
    embeddingModel('openai', 'text-embedding-3-small', { apiKey: 'embed-key' })

    expect(built.openai).toBe(2)
  })

  it('builds each supplier separately', () => {
    chatModel('openai', 'a', {})
    chatModel('anthropic', 'b', {})

    expect(built.openai).toBe(1)
    expect(built.anthropic).toBe(1)
  })
})

describe('which suppliers can embed', () => {
  it('says yes for the two that serve embeddings', () => {
    expect(supplierCanEmbed('openai')).toBe(true)
    expect(supplierCanEmbed('openrouter')).toBe(true)
  })

  it('says no for the three that do not', () => {
    expect(supplierCanEmbed('anthropic')).toBe(false)
    expect(supplierCanEmbed('google')).toBe(false)
    expect(supplierCanEmbed('ottocloud')).toBe(false)
  })

  it('resolves an embedding model for a supplier that can', () => {
    expect(embeddingModel('openrouter', 'openai/text-embedding-3-small', {})).toBe(
      'openrouter.embedding:openai/text-embedding-3-small',
    )
  })

  it('throws rather than returning something uncallable', () => {
    // The second seam. A caller naming a supplier from somewhere other
    // than the setting never reaches the boot check.
    expect(() => embeddingModel('anthropic', 'whatever', {})).toThrow(/does not serve embeddings/)
  })

  it('lists every supplier the table holds', () => {
    expect(knownSuppliers().sort()).toEqual([
      'anthropic',
      'google',
      'openai',
      'openrouter',
      'ottocloud',
    ])
  })

  it('answers without building a client', () => {
    // The boot check calls this, and building a throwaway client there,
    // with empty settings, would undo the lazy construction the rest of
    // this module exists for. Caught in review.
    for (const supplier of knownSuppliers()) supplierCanEmbed(supplier)

    expect(built).toEqual({ openai: 0, anthropic: 0, google: 0, openrouter: 0 })
  })

  it('says the same thing the built client does, for every supplier', () => {
    // The capability is stated on the adapter now rather than discovered
    // from a client, so the two could drift: an entry claiming to embed
    // while `build` returns no `embedding` method would pass the boot
    // check and then throw at the first search. This is what stops that.
    for (const supplier of knownSuppliers()) {
      const embeds = supplierCanEmbed(supplier)
      const attempt = () => embeddingModel(supplier, 'any-model', {})
      if (embeds) expect(attempt, supplier).not.toThrow()
      else expect(attempt, supplier).toThrow(/does not serve embeddings/)
    }
  })
})

describe('the boot check', () => {
  it('passes silently for a supplier that can embed', () => {
    expect(() => assertSupplierCanEmbed('openai', 'EMBEDDING_PROVIDER')).not.toThrow()
  })

  it('names the setting to change and what to change it to', () => {
    // A boot failure that says only "wrong" costs the reader a search.
    let message = ''
    try {
      assertSupplierCanEmbed('google', 'EMBEDDING_PROVIDER')
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }

    expect(message).toContain('EMBEDDING_PROVIDER')
    expect(message).toContain('google')
    expect(message).toContain('openai')
    expect(message).toContain('openrouter')
    expect(message).not.toContain('anthropic')
  })
})

describe('the supplier a trace records', () => {
  // A trace names the supplier from the name the model reports for itself.
  // OttoCloud reuses the aggregator's client, so without its own name every
  // OttoCloud call read as an aggregator call.
  async function supplierRecordedFor(supplier: SupplierId, config: Record<string, string>) {
    const { generateText } = await import('ai')
    let recorded: string | undefined
    await generateText({
      model: chatModel(supplier, 'anthropic/claude-haiku-4-5', config) as Parameters<typeof generateText>[0]['model'],
      prompt: 'hi',
      onLanguageModelCallStart: (event: { provider: string }) => { recorded = event.provider },
    })
    return recorded
  }

  it('names OttoCloud for a call through OttoCloud', async () => {
    expect(await supplierRecordedFor('ottocloud', { apiKey: 'occ_test', baseURL: 'https://gw.example/v1' }))
      .toBe('ottocloud.chat')
  })

  it('still names the aggregator for a call through the aggregator', async () => {
    expect(await supplierRecordedFor('openrouter', {})).toBe('openrouter.chat')
  })
})
