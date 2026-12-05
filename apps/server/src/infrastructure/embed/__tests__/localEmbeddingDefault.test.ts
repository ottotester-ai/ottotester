/**
 * The local embedding model is the default, and the local address wins
 * (ADR 0035).
 *
 * Both cases here are failures that were found by running the thing, not
 * by reading it, and both would ship green without a test: they produce
 * working-looking behavior that is quietly pointed at the wrong place.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'

const KEYS = [
  'EMBEDDING_MODEL', 'EMBEDDING_DIMENSIONS', 'EMBEDDING_PROVIDER',
  'DEFAULT_EMBEDDING_BASE_URL', 'DEFAULT_EMBEDDING_API_KEY',
  'MODEL_API_KEY_OPENAI', 'MODEL_API_KEY_OPENROUTER',
  'OPENAI_API_KEY', 'OPENROUTER_API_KEY',
] as const
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k] }
})
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('the default embedding model', () => {
  it('is the local one, so an install with no key still embeds', async () => {
    // The whole point of the local default. Two of the four suppliers
    // cannot embed at all, so before this an install holding only an
    // Anthropic or Google key produced no vectors and was never told.
    const e = await import('../index.js')

    expect(e.resolveEmbeddingModel()).toBe('second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
    expect(e.resolveEmbeddingDimensions()).toBe(384)
  })

  it('still lets a hosted model be chosen', async () => {
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    process.env.EMBEDDING_DIMENSIONS = '1536'
    const e = await import('../index.js')

    expect(e.resolveEmbeddingModel()).toBe('text-embedding-3-small')
    expect(e.resolveEmbeddingDimensions()).toBe(1536)
  })
})

describe('which supplier serves embeddings', () => {
  it('follows an explicit setting even when another key exists', async () => {
    // `.env.example` pins EMBEDDING_PROVIDER for exactly this reason.
    process.env.EMBEDDING_PROVIDER = 'openai'
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-anything'
    const e = await import('../index.js')

    expect(e.resolveEmbeddingSupplier()).toBe('openai')
  })

  it('does not let a chat key drag the bundled model to a supplier cloud', () => {
    // This used to be the trap, and pinning EMBEDDING_PROVIDER in
    // .env.example was the only thing stopping it: with the setting
    // unset, the keys chose the supplier, and an install holding an
    // aggregator key resolved to the aggregator, which does not read an
    // embedding address at all. It ignored the local server and sent the
    // text to its own cloud, silently.
    //
    // The bundled model now pins its own supplier, so a missing setting
    // cannot cause it.
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-anything'
    return import('../index.js').then(async (e) => {
      expect(e.resolveEmbeddingSupplier()).toBe('openai')

      const { embeddingReadsBaseUrl } = await import('@server/infrastructure/llm/modelClients.js')
      expect(embeddingReadsBaseUrl('openrouter')).toBe(false)
      expect(embeddingReadsBaseUrl('openai')).toBe(true)
    })
  })
})

describe('a per-model number', () => {
  it('uses the value measured for the configured model', async () => {
    process.env.EMBEDDING_MODEL = 'model-a'
    const e = await import('../index.js')

    expect(e.perModelValue({ 'model-a': 0.5, 'model-b': 0.9 }, 0.95, 'thing')).toBe(0.5)
  })

  it('errs high for a model nobody has measured, and says so once', async () => {
    process.env.EMBEDDING_MODEL = 'never-measured'
    const e = await import('../index.js')
    e.__resetPerModelWarnings()

    const warnings: string[] = []
    const original = console.warn
    console.warn = (m: string) => { warnings.push(String(m)) }
    try {
      expect(e.perModelValue({ 'model-a': 0.5 }, 0.95, 'thing')).toBe(0.95)
      expect(e.perModelValue({ 'model-a': 0.5 }, 0.95, 'thing')).toBe(0.95)
    } finally {
      console.warn = original
    }

    // Said once, however many times it is read.
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('never-measured')
  })
})

describe('an install that upgraded and never edited its .env', () => {
  it('sends the bundled model to the bundled server, not to a supplier', async () => {
    // The defect this exists to stop, and it shipped once. Changing the
    // default model left the default ADDRESS pointing at whichever
    // supplier the keys resolved to, so an existing install asked OpenAI
    // for a sentence-transformers model and got a 404 on every embedding
    // call. `.env.example` gained the right address; nobody's `.env` did.
    process.env.MODEL_API_KEY_OPENAI = 'sk-a-real-chat-key'

    const e = await import('../index.js')
    const cfg = e.__embeddingConfigForTest(e.resolveEmbeddingSupplier())

    expect(e.resolveEmbeddingModel()).toBe('second-state/All-MiniLM-L6-v2-Embedding-GGUF:F16')
    expect(cfg.baseURL).toBe('http://embeddings:80/v1')
    expect(cfg.baseURL).not.toContain('openai.com')
    expect(cfg.apiKey).toBeTruthy()
  })

  it('does the same for an install whose only key is an aggregator one', async () => {
    // The case the first fix missed. Letting the keys
    // pick the supplier sent the aggregator's own client at the local
    // server: a different wire shape, and a model id it would rewrite.
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-a-real-chat-key'

    const e = await import('../index.js')

    expect(e.resolveEmbeddingSupplier()).toBe('openai')
    expect(e.__embeddingConfigForTest(e.resolveEmbeddingSupplier()).baseURL)
      .toBe('http://embeddings:80/v1')
  })

  it('never hands a real supplier key to the local server', async () => {
    // It ignores the key, so sending a live secret buys nothing and
    // risks something.
    process.env.MODEL_API_KEY_OPENAI = 'sk-a-real-chat-key'
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-a-real-chat-key'

    const e = await import('../index.js')
    const cfg = e.__embeddingConfigForTest(e.resolveEmbeddingSupplier())

    expect(cfg.apiKey).not.toContain('sk-')
    expect(cfg.apiKey).toBeTruthy()
  })

  it('still lets an explicit address win', async () => {
    process.env.DEFAULT_EMBEDDING_BASE_URL = 'https://somewhere.else/v1'
    const e = await import('../index.js')

    expect(e.__embeddingConfigForTest(e.resolveEmbeddingSupplier()).baseURL)
      .toBe('https://somewhere.else/v1')
  })

  it('leaves a hosted model pointed at its supplier', async () => {
    process.env.EMBEDDING_MODEL = 'text-embedding-3-small'
    process.env.MODEL_API_KEY_OPENAI = 'sk-a-real-chat-key'
    const e = await import('../index.js')

    expect(e.__embeddingConfigForTest(e.resolveEmbeddingSupplier()).baseURL)
      .toBe('https://api.openai.com/v1')
  })
})
