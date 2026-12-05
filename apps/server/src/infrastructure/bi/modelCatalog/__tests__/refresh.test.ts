/**
 * The runner does a source's optional steps only where it asked.
 *
 * The two sources differ in exactly three declared ways, and the runner has
 * no business knowing which source is which. What is worth pinning is that
 * a declaration actually changes what runs: a swing guard that quietly
 * applied to both would stash legitimate aggregator price cuts, which has
 * happened before; retirement running against the rate card would delete
 * rows on a catalog where absence means nothing.
 *
 * The repository and both sources' fetches are mocked. What is under test
 * is the sequence, not the network or Mongo.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The public catalogs skip themselves on an install with no key for any
// supplier they price, so these tests run as an install that has both kinds.
beforeEach(() => {
  vi.stubEnv('MODEL_API_KEY_OPENAI', 'test-key')
  vi.stubEnv('MODEL_API_KEY_OPENROUTER', 'test-key')
})
afterEach(() => {
  vi.unstubAllEnvs()
})


const repo = {
  refreshModelPricingFromUpstream: vi.fn(async () => 'inserted' as const),
  setModelPricingPendingSwing: vi.fn(async () => 'stashed' as const),
  recordModelPricingChecked: vi.fn(async () => 0),
  recordModelPricingListed: vi.fn(async () => 0),
  recordSupplierListing: vi.fn(async () => {}),
  listModelPricing: vi.fn(async () => [] as unknown[]),
}
vi.mock('@server/infrastructure/bi/mongoMetricsRepository.js', () => ({
  getMetricsRepository: () => repo,
}))

/** One entry each catalog's converter will accept. The rate card is a map
 * keyed by model name; the aggregator is `{ data: [...] }`. */
const rateCardPayload = {
  'gpt-5.4-mini': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.000001,
    output_cost_per_token: 0.000005,
  },
}
const aggregatorPayload = {
  data: [
    {
      id: 'anthropic/claude-haiku-4-5',
      pricing: { prompt: '0.0000008', completion: '0.000004' },
    },
  ],
}

const retire = vi.fn(
  async (_ctx: { ownedPrefix: string }) =>
    ({ status: 'reconciled' as const, wouldRetire: 0, retired: 0, restored: 0 }),
)

const fetches = {
  rateCard: vi.fn(async () => rateCardPayload as unknown),
  aggregator: vi.fn(async () => aggregatorPayload as unknown),
}
/** Lets one case make the converter THROW. Everything else runs the real
 * one, so the happy paths still exercise real conversion. */
const convertRateCard = vi.fn()
vi.mock('@server/infrastructure/bi/modelCatalog/rateCardConverter.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/bi/modelCatalog/rateCardConverter.js',
  )
  const real = actual.convertUpstreamToRows as (...a: unknown[]) => unknown
  convertRateCard.mockImplementation((...a: unknown[]) => real(...a))
  return { ...actual, convertUpstreamToRows: convertRateCard }
})
vi.mock('@server/infrastructure/bi/modelCatalog/rateCard.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/bi/modelCatalog/rateCard.js',
  )
  return { ...actual, fetchUpstreamRateCard: () => fetches.rateCard() }
})
vi.mock('@server/infrastructure/bi/modelCatalog/aggregator.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    '@server/infrastructure/bi/modelCatalog/aggregator.js',
  )
  return {
    ...actual,
    fetchAggregatorCatalog: () => fetches.aggregator(),
    reconcileRetirement: retire,
  }
})

const { refreshCatalogSource } = await import('../refresh.js')

const log = () => {}

beforeEach(() => {
  vi.clearAllMocks()
  repo.refreshModelPricingFromUpstream.mockResolvedValue('inserted')
  repo.setModelPricingPendingSwing.mockResolvedValue('stashed')
  repo.recordModelPricingChecked.mockResolvedValue(0)
  repo.listModelPricing.mockResolvedValue([])
  fetches.rateCard.mockResolvedValue(rateCardPayload)
  fetches.aggregator.mockResolvedValue(aggregatorPayload)
})

describe('the steps a source declares', () => {
  it('reads the current rates only for a source with a swing guard', async () => {
    // The detector is the only thing that needs them, so a source without
    // a guard should not pay for the read.
    await refreshCatalogSource('litellm', log)
    expect(repo.listModelPricing).toHaveBeenCalled()

    vi.clearAllMocks()
    repo.listModelPricing.mockResolvedValue([])
    await refreshCatalogSource('openrouter', log)
    expect(repo.listModelPricing).not.toHaveBeenCalled()
  })

  it('retires only for the source that publishes a whole catalog', async () => {
    await refreshCatalogSource('openrouter', log)
    expect(retire).toHaveBeenCalledTimes(1)

    retire.mockClear()
    await refreshCatalogSource('litellm', log)
    expect(retire).not.toHaveBeenCalled()
  })

  it('hands retirement the prefix its source owns', async () => {
    await refreshCatalogSource('openrouter', log)

    expect(retire.mock.calls[0]![0]).toMatchObject({ ownedPrefix: 'openrouter:' })
  })

  it('stamps every row it saw against its own source', async () => {
    // Scoped, so one catalog's pass never claims to have checked another's
    // rows.
    await refreshCatalogSource('litellm', log)

    expect(repo.recordModelPricingChecked).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'litellm' }),
    )
  })

  it('marks the rows it wrote with its own provenance', async () => {
    await refreshCatalogSource('openrouter', log)

    expect(repo.refreshModelPricingFromUpstream).toHaveBeenCalledWith(
      expect.objectContaining({ _source: 'openrouter' }),
    )
  })
})

describe('when things go wrong the rates stand', () => {
  it('fails on a failed fetch and writes nothing', async () => {
    fetches.rateCard.mockRejectedValueOnce(new Error('upstream fetch failed: down'))

    const outcome = await refreshCatalogSource('litellm', log)

    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('upstream fetch failed')
    expect(repo.refreshModelPricingFromUpstream).not.toHaveBeenCalled()
  })

  it('skips when the converter produces nothing, rather than emptying the catalog', async () => {
    // Schema drift upstream. Upserting an empty set over a live catalog
    // would be the worst possible reading of "no rows".
    fetches.rateCard.mockResolvedValueOnce({})

    const outcome = await refreshCatalogSource('litellm', log)

    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toContain('zero rows')
    expect(repo.refreshModelPricingFromUpstream).not.toHaveBeenCalled()
  })

  it('does not retire on a skipped pass', async () => {
    // A payload we could not read is not evidence that anything was
    // delisted.
    fetches.aggregator.mockRejectedValueOnce(new Error('OpenRouter fetch failed: down'))

    await refreshCatalogSource('openrouter', log)

    expect(retire).not.toHaveBeenCalled()
  })

  it('skips when the converter throws, rather than letting it escape', async () => {
    // The zero-rows guard covers a converter that returns nothing. A
    // payload shaped oddly enough to make one THROW is the same schema
    // drift and deserves the same answer, not an exception past callers
    // that assume this never throws.
    convertRateCard.mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of null (reading 'mode')")
    })

    const outcome = await refreshCatalogSource('litellm', log)

    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toContain('converter failed')
    expect(repo.refreshModelPricingFromUpstream).not.toHaveBeenCalled()
  })

  it('counts a row that failed to write and keeps going', async () => {
    repo.refreshModelPricingFromUpstream.mockRejectedValueOnce(new Error('mongo down'))

    const outcome = await refreshCatalogSource('litellm', log)

    expect(outcome.status).toBe('applied')
    expect(outcome.failed).toBe(1)
  })
})
