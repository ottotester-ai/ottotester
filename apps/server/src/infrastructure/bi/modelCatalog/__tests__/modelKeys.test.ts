/**
 * Every source's names reach the same model key.
 *
 * The rows are built the way a refresh builds them: each catalog's own
 * converter, then `toPricingRow`. The direct suppliers' ids come from their
 * real list readers. A source that starts naming models differently then
 * fails here, rather than quietly splitting one model into unrelated rows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { convertUpstreamToRows } from '../rateCardConverter.js'
import { convertAggregatorToRows } from '../aggregatorConverter.js'
import { toPricingRow } from '../pricingRow.js'
import { fetchSupplierModelIds } from '../supplierLists.js'
import { modelKeyOfRow } from '@server/application/agents/getModelCapabilities.js'

const keyOf = (namePattern: string) => modelKeyOfRow({ namePattern })

describe('catalog rows', () => {
  it('litellm rows get the maker key', () => {
    const rows = convertUpstreamToRows({
      'gemini/gemini-2.5-pro': { litellm_provider: 'gemini', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-5 },
      'claude-sonnet-4-5': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
      'gpt-4o': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5 },
    }).map(r => toPricingRow(r, { source: 'litellm', authoritativeCapabilities: true }))
    expect(rows.map(r => keyOf(r.namePattern)).sort()).toEqual([
      'anthropic:claude-sonnet-4-5',
      'google:gemini-2-5-pro',
      'openai:gpt-4o',
    ])
  })

  it.each(['openrouter', 'ottocloud'] as const)('%s rows get the maker key', (namespace) => {
    const { rows } = convertAggregatorToRows({
      data: [
        { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: '0.000003', completion: '0.000015' } },
        { id: 'google/gemini-2.5-pro', pricing: { prompt: '0.000001', completion: '0.00001' } },
        { id: 'openai/gpt-4o', pricing: { prompt: '0.0000025', completion: '0.00001' } },
      ],
    }, namespace)
    const built = rows.map(r => toPricingRow(r, { source: namespace, authoritativeCapabilities: true }))
    expect(built.map(r => keyOf(r.namePattern)).sort()).toEqual([
      'anthropic:claude-sonnet-4-5',
      'google:gemini-2-5-pro',
      'openai:gpt-4o',
    ])
  })
})

describe('direct supplier listings', () => {
  const saved = { ...process.env }
  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith('MODEL_API_KEY_')) delete process.env[k]
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = { ...saved }
  })
  const serve = (body: unknown) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })))
  const log = () => {}

  it('OpenAI ids get the maker key', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    serve({ data: [{ id: 'gpt-4o' }] })
    expect((await fetchSupplierModelIds('openai', log)).ids.map(keyOf)).toEqual(['openai:gpt-4o'])
  })

  it('Anthropic ids get the maker key, dated and undated apart', async () => {
    process.env.MODEL_API_KEY_ANTHROPIC = 'sk-ant-test'
    serve({ data: [{ id: 'claude-sonnet-4-5-20250929' }], has_more: false })
    expect((await fetchSupplierModelIds('anthropic', log)).ids.map(keyOf).sort()).toEqual([
      'anthropic:claude-sonnet-4-5',
      'anthropic:claude-sonnet-4-5-20250929',
    ])
  })

  it('Google ids get the maker key', async () => {
    process.env.MODEL_API_KEY_GOOGLE = 'g-test'
    serve({ models: [{ name: 'models/gemini-2.5-pro' }] })
    expect((await fetchSupplierModelIds('google', log)).ids.map(keyOf)).toEqual(['google:gemini-2-5-pro'])
  })
})
