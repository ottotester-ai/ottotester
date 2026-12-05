/**
 * Which models this install can use (`modelAvailability`), and the two
 * refusals built on it: a run resolving to one (`resolveAgentConfig`) and a
 * save naming one (`validateAgentModelsInput`).
 *
 * The listings come from a stubbed repository; the suppliers from real
 * settings, because "set up" is read from the same environment the client
 * factory reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let listings: Array<Record<string, unknown>> = []
let readFails = false
let prices: Array<Record<string, unknown>> = []
vi.mock('@server/infrastructure/bi/index.js', async (orig) => ({
  ...(await orig<object>()),
  getMetricsRepository: () => ({
    listSupplierListings: async () => {
      if (readFails) throw new Error('analytics database down')
      return listings
    },
    backfillSupplierListingsFromDates: async () => 0,
    listModelPricing: async () => prices,
    // resolveAgentConfig's pricing discovery; not under test here.
    ensureModelPriced: async () => undefined,
  }),
}))

const {
  loadAvailability,
  modelAvailability,
  supplierStatuses,
  __resetAvailability,
} = await import('../availability.js')
const { resolveAgentConfig } = await import('@server/application/agents/resolveAgentConfig.js')
const { validateAgentModelsInput } = await import('@server/routes/admin/agentModelsAdmin.js')

const saved = { ...process.env }
const day = new Date('2026-10-22T06:00:00Z')

beforeEach(() => {
  __resetAvailability()
  listings = []
  readFails = false
  prices = []
  for (const k of Object.keys(process.env)) {
    if (/^(MODEL_API_KEY_|MODEL_BASE_URL_|ACCOUNT_)/.test(k) || /_MODEL$/.test(k)) delete process.env[k]
  }
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY']) {
    delete process.env[k]
  }
})

afterEach(() => {
  process.env = { ...saved }
})

function ottoCloudSetUp() {
  process.env.MODEL_API_KEY_OTTOCLOUD = 'occ_test'
  process.env.MODEL_BASE_URL_OTTOCLOUD = 'https://gw.example/v1'
}

describe('which models are available', () => {
  it('refuses nothing until the listings have been read', () => {
    expect(modelAvailability('openrouter:openai/gpt-5.6-luna')).toEqual({ available: true })
  })

  it('refuses a model whose supplier has no key', async () => {
    ottoCloudSetUp()
    await loadAvailability()

    expect(modelAvailability('openrouter:openai/gpt-5.6-luna'))
      .toEqual({ available: false, reason: 'noKey', supplier: 'openrouter' })
  })

  it('refuses every model of a supplier whose key was rejected', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-placeholder'
    listings = [{ _id: 'openai', outcome: 'keyRejected', at: day, listedCount: 3, listedAt: day, ids: ['openai:gpt-5.4'] }]
    await loadAvailability()

    expect(modelAvailability('openai:gpt-5.4'))
      .toEqual({ available: false, reason: 'keyRejected', supplier: 'openai' })
  })

  it('offers what the last good listing named, and nothing else from that supplier', async () => {
    ottoCloudSetUp()
    listings = [{ _id: 'ottocloud', outcome: 'listed', at: day, listedCount: 1, listedAt: day, ids: ['ottocloud:anthropic/claude-haiku-4-5'] }]
    await loadAvailability()

    expect(modelAvailability('ottocloud:anthropic/claude-haiku-4-5')).toEqual({ available: true })
    expect(modelAvailability('ottocloud:anthropic/claude-haiku-4.5'))
      .toEqual({ available: false, reason: 'notListed', supplier: 'ottocloud' })
  })

  it('keeps the last good list when a later listing could not reach the supplier', async () => {
    ottoCloudSetUp()
    listings = [{ _id: 'ottocloud', outcome: 'failed', at: day, listedCount: 1, listedAt: day, ids: ['ottocloud:openai/gpt-5-6-luna'] }]
    await loadAvailability()

    expect(modelAvailability('ottocloud:openai/gpt-5-6-luna')).toEqual({ available: true })
  })

  it('does not filter a set-up supplier that has never been listed', async () => {
    process.env.MODEL_API_KEY_GOOGLE = 'g-test'
    await loadAvailability()

    expect(modelAvailability('google:gemini-2.5-flash')).toEqual({ available: true })
  })

  it('still applies the key checks when the listings could not be read', async () => {
    ottoCloudSetUp()
    readFails = true
    await loadAvailability()

    expect(modelAvailability('openrouter:openai/gpt-5.6-luna')).toMatchObject({ available: false, reason: 'noKey' })
    expect(modelAvailability('ottocloud:anthropic/claude-haiku-4-5')).toEqual({ available: true })
  })

  it('marks a model under a prefix no supplier serves as unsupported, for the picker and the save', async () => {
    ottoCloudSetUp()
    await loadAvailability()

    expect(modelAvailability('mistral:mistral-large')).toMatchObject({ available: false, reason: 'unsupported' })
    expect(validateAgentModelsInput({ planner: { model: 'mistral:mistral-large' } }).ok).toBe(false)
  })

  it('refuses a model that only has a placeholder price, for the picker, the save and the run', async () => {
    ottoCloudSetUp()
    listings = [{ _id: 'ottocloud', outcome: 'listed', at: day, listedCount: 2, listedAt: day, ids: ['ottocloud:anthropic/claude-haiku-4.5', 'ottocloud:openai/gpt-5-6-luna'] }]
    prices = [
      { namePattern: 'ottocloud:anthropic/claude-haiku-4.5', provider: null, inputCentsPer1M: 0, outputCentsPer1M: 0, _unpriced: true },
      { namePattern: 'ottocloud:openai/gpt-5-6-luna', provider: null, inputCentsPer1M: 100, outputCentsPer1M: 400, _unpriced: false },
    ]
    await loadAvailability()

    expect(modelAvailability('ottocloud:anthropic/claude-haiku-4.5'))
      .toEqual({ available: false, reason: 'noPrice', supplier: 'ottocloud' })
    expect(modelAvailability('ottocloud:openai/gpt-5-6-luna')).toEqual({ available: true })
    expect(validateAgentModelsInput({ planner: { model: 'ottocloud:anthropic/claude-haiku-4.5' } }).ok).toBe(false)
    process.env.PLANNER_MODEL = 'ottocloud:anthropic/claude-haiku-4.5'
    expect(() => resolveAgentConfig('planner', {})).toThrow(/isn't available on this install/)
  })

  it('offers a model priced under another row of the same name', async () => {
    ottoCloudSetUp()
    prices = [
      { namePattern: 'ottocloud:anthropic/claude-haiku-4.5', provider: null, _unpriced: true },
      { namePattern: 'ottocloud:anthropic/claude-haiku-4.5', provider: 'ottocloud', inputCentsPer1M: 100, outputCentsPer1M: 500, _unpriced: false },
    ]
    await loadAvailability()

    expect(modelAvailability('ottocloud:anthropic/claude-haiku-4.5')).toEqual({ available: true })
  })

  it('reads a bare model name as its default supplier', async () => {
    ottoCloudSetUp()
    await loadAvailability()

    expect(modelAvailability('gpt-5.4-mini')).toMatchObject({ available: false, supplier: 'openai' })
  })
})

describe('the supplier list the Models screen shows', () => {
  it('says ready, key rejected or no key, and names the setting', async () => {
    ottoCloudSetUp()
    process.env.MODEL_API_KEY_OPENAI = 'sk-placeholder'
    listings = [
      { _id: 'ottocloud', outcome: 'listed', at: day, listedCount: 396, listedAt: day, ids: [] },
      { _id: 'openai', outcome: 'keyRejected', at: day, listedCount: 0, ids: [] },
    ]
    await loadAvailability()

    const byId = Object.fromEntries(supplierStatuses().map(s => [s.supplier, s]))
    expect(byId.ottocloud).toMatchObject({ state: 'ready', listedCount: 396, keySetting: 'MODEL_API_KEY_OTTOCLOUD' })
    expect(byId.openai).toMatchObject({ state: 'keyRejected', keySetting: 'MODEL_API_KEY_OPENAI' })
    expect(byId.openrouter).toMatchObject({ state: 'noKey', keySetting: 'MODEL_API_KEY_OPENROUTER' })
  })
})

describe('the two refusals', () => {
  it('stops an agent whose model is not available, naming the agent and the screen', async () => {
    ottoCloudSetUp()
    process.env.PLANNER_MODEL = 'openrouter:openai/gpt-5.6-luna'
    await loadAvailability()

    expect(() => resolveAgentConfig('planner', {})).toThrow(
      "The planner's model, openrouter:openai/gpt-5.6-luna, isn't available on this install. " +
      'Pick another under Global Admin > AI Models > Assignments.',
    )
  })

  it('refuses to save an unavailable model, and saves an available one', async () => {
    ottoCloudSetUp()
    listings = [{ _id: 'ottocloud', outcome: 'listed', at: day, listedCount: 1, listedAt: day, ids: ['ottocloud:openai/gpt-5-6-luna'] }]
    await loadAvailability()

    const refused = validateAgentModelsInput({ planner: { provider: 'openrouter', model: 'openai/gpt-5.6-luna' } })
    expect(refused.ok).toBe(false)
    expect(!refused.ok && refused.error).toContain('OpenRouter has no key on this install')

    expect(validateAgentModelsInput({ planner: { provider: 'ottocloud', model: 'openai/gpt-5-6-luna' } }).ok).toBe(true)
  })
})

describe('the run check with no network', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('answers from the saved listings and makes no outgoing request', async () => {
    process.env.MODEL_API_KEY_OPENAI = 'sk-test'
    listings = [{ _id: 'openai', outcome: 'listed', ids: ['openai:gpt-5'], listedCount: 1, listedAt: day, at: day }]
    const outgoing = vi.fn(async () => { throw new TypeError('network blocked by the test') })
    vi.stubGlobal('fetch', outgoing)

    await loadAvailability()
    process.env.PLANNER_MODEL = 'openai:gpt-5'
    expect(() => resolveAgentConfig('planner', {})).not.toThrow()
    process.env.PLANNER_MODEL = 'openai:gpt-4'
    expect(() => resolveAgentConfig('planner', {})).toThrow("isn't available on this install")

    expect(outgoing).not.toHaveBeenCalled()
  })
})
