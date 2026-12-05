/**
 * Reading a supplier's own model list (`fetchSupplierModelIds`).
 *
 * Each supplier pages and names its list differently, and the adapter
 * table says how. These tests feed each one the shape its real endpoint
 * returns and check the ids that come out are the names the price catalog
 * stores, because a mismatch there marks a callable model unavailable.
 *
 * A failure must throw, never return a partial list: the caller clears the
 * date on every model a listing omits, so half a list would mark the other
 * half unavailable.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSupplierModelIds, supplierListingEnabled } from '../supplierLists.js'
import { KeyRejectedError } from '../rateCard.js'

const saved = { ...process.env }
const log = () => {}

/** Answer each request with the next body in line, recording the request. */
function serve(...bodies: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const queue = [...bodies]
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers })
    const next = queue.shift()
    if (!next) throw new Error('no more pages were expected')
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }))
  return calls
}

beforeEach(() => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('MODEL_API_KEY_') || k.startsWith('MODEL_BASE_URL_')) delete process.env[k]
  }
  delete process.env.OPENAI_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
})

afterEach(() => {
  vi.unstubAllGlobals()
  process.env = { ...saved }
})

describe('which suppliers list their own models', () => {
  it('needs both a list on the adapter and a key', () => {
    expect(supplierListingEnabled('openai')).toBe(false)
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    expect(supplierListingEnabled('openai')).toBe(true)
  })

  it('lists OpenRouter from its own per-account list when it has a key', () => {
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-test'
    expect(supplierListingEnabled('openrouter')).toBe(true)
  })

  it('leaves out a supplier whose list comes from its price catalog', () => {
    expect(supplierListingEnabled('ottocloud')).toBe(false)
  })
})

describe('one supplier per shape', () => {
  it('reads an unpaged list with a bearer key', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    const calls = serve({ body: { data: [{ id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }] } })

    const { ids, noFixedPrice } = await fetchSupplierModelIds('openai', log)

    expect(ids).toEqual(['openai:gpt-5.4', 'openai:gpt-5.4-mini'])
    expect(noFixedPrice).toEqual([])
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/models')
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-test')
  })

  it('follows pages by last id, and lists each dated model under its undated name too', async () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    const calls = serve(
      { body: { data: [{ id: 'claude-haiku-4-5-20251001' }], has_more: true, last_id: 'claude-haiku-4-5-20251001' } },
      { body: { data: [{ id: 'claude-opus-4-1-20250805' }], has_more: false } },
    )

    const { ids } = await fetchSupplierModelIds('anthropic', log)

    expect(ids.sort()).toEqual([
      'anthropic:claude-haiku-4-5',
      'anthropic:claude-haiku-4-5-20251001',
      'anthropic:claude-opus-4-1',
      'anthropic:claude-opus-4-1-20250805',
    ])
    expect(calls).toHaveLength(2)
    expect(calls[1]!.url).toContain('after_id=claude-haiku-4-5-20251001')
    expect(calls[0]!.headers['x-api-key']).toBe('sk-ant-test')
  })

  it('follows pages by token and drops the models/ prefix', async () => {
    process.env.MODEL_API_KEY_GOOGLE = 'g-test'
    const calls = serve(
      { body: { models: [{ name: 'models/gemini-2.5-flash' }], nextPageToken: 'p2' } },
      { body: { models: [{ name: 'models/gemini-2.5-pro' }] } },
    )

    const { ids } = await fetchSupplierModelIds('google', log)

    expect(ids).toEqual(['google:gemini-2.5-flash', 'google:gemini-2.5-pro'])
    expect(calls[1]!.url).toContain('pageToken=p2')
    expect(calls[0]!.headers['x-goog-api-key']).toBe('g-test')
  })

  it("reads OpenRouter's per-account list for every output type, and names its routers", async () => {
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-test'
    const calls = serve({
      body: {
        data: [
          { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: '0.000003', completion: '0.000015' } },
          { id: 'openai/text-embedding-3-small', pricing: { prompt: '0.00000002', completion: '0' } },
          { id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } },
        ],
      },
    })

    const { ids, noFixedPrice } = await fetchSupplierModelIds('openrouter', log)

    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/models/user?output_modalities=all')
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-or-test')
    // The embedding model stays listed, so the run check keeps allowing it.
    expect(ids).toEqual([
      'openrouter:anthropic/claude-sonnet-4.5',
      'openrouter:openai/text-embedding-3-small',
      'openrouter:openrouter/auto',
    ])
    expect(noFixedPrice).toEqual(['openrouter:openrouter/auto'])
  })

  it('reports a rejected OpenRouter key as rejected', async () => {
    process.env.MODEL_API_KEY_OPENROUTER = 'sk-or-test'
    serve({ status: 401, body: {} })
    await expect(fetchSupplierModelIds('openrouter', log)).rejects.toBeInstanceOf(KeyRejectedError)
  })

  it('uses the configured address instead of the default', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    process.env.MODEL_BASE_URL_OPENAI = 'https://proxy.example/v1/'
    const calls = serve({ body: { data: [] } })

    await fetchSupplierModelIds('openai', log)

    expect(calls[0]!.url).toBe('https://proxy.example/v1/models')
  })
})

describe('a listing that goes wrong throws instead of returning part of a list', () => {
  it('on a rejected key, naming the problem but never the key', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-secret-value'
    serve({ status: 401, body: { error: 'nope' } })

    const err = await fetchSupplierModelIds('openai', log).catch((e: Error) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('the key was rejected')
    expect((err as Error).message).not.toContain('sk-secret-value')
  })

  it('on a second page that fails after a good first one', async () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    serve(
      { body: { data: [{ id: 'claude-haiku-4-5-20251001' }], has_more: true, last_id: 'x' } },
      { status: 500, body: {} },
    )

    await expect(fetchSupplierModelIds('anthropic', log)).rejects.toThrow('answered 500')
  })

  it('on a page that says there is more but gives no cursor', async () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    serve({ body: { data: [{ id: 'claude-haiku-4-5-20251001' }], has_more: true } })

    await expect(fetchSupplierModelIds('anthropic', log)).rejects.toThrow('gives no cursor')
  })

  it('on a body in a shape it does not know', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    serve({ body: { models: [] } })

    await expect(fetchSupplierModelIds('openai', log)).rejects.toThrow('no data array')
  })

  it('on a host that cannot be reached', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    }))

    await expect(fetchSupplierModelIds('openai', log)).rejects.toThrow('ECONNREFUSED')
  })
})
