/**
 * The two outcomes a catalog refresh could not express before.
 *
 * **Not applicable is not a skip.** Most installs have no OttoCloud
 * account. Reporting that as a skip puts a warning in the daily job on
 * those installs forever, about a source that was never meant to run
 * there, and a warning that is always there is a warning nobody reads.
 * Reporting it as success is worse: the job metrics would show a healthy
 * source that fetched nothing.
 *
 * **An empty list is not a broken one.** Both produce zero rows, and they
 * mean opposite things. A fresh account with no models enabled is normal.
 * A payload we could not read, or one that listed models whose prices we
 * could not parse, is a real failure. Telling them apart is the whole
 * point: otherwise a gateway that started returning nonsense looks exactly
 * like a new customer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const repo = {
  upsertModelPricing: vi.fn(),
  refreshModelPricingFromUpstream: vi.fn(),
  setModelPricingPendingSwing: vi.fn(),
  getModelPricing: vi.fn(),
  listModelPricing: vi.fn(),
  ensureModelPricingChecked: vi.fn(),
}
vi.mock('../../mongoMetricsRepository.js', () => ({ getMetricsRepository: () => repo }))

const source = {
  id: 'ottocloud' as const,
  label: 'OttoCloud',
  address: 'http://localhost:4000/v1/models',
  jobId: 'ottocloudPricingRefresh',
  jobDisplayName: 'OttoCloud price list refresh',
  jobDescription: '',
  enabled: vi.fn(() => true),
  fetch: vi.fn(),
  convert: vi.fn(),
  swingGuard: false as const,
  retirement: false as const,
  authoritativeCapabilities: false,
  emptyListIsNormal: true,
}
vi.mock('../sources.js', async () => {
  const real = await vi.importActual<typeof import('../sources.js')>('../sources.js')
  return { ...real, catalogSource: () => source }
})

const { refreshCatalogSource } = await import('../refresh.js')

const noRows = { rows: [], listedIds: [], noFixedPrice: [], upstreamCount: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  source.enabled.mockReturnValue(true)
})

describe('a source that does not apply to this install', () => {
  it('says so, and does not fetch at all', async () => {
    source.enabled.mockReturnValue(false)
    const lines: [string, string][] = []

    const outcome = await refreshCatalogSource('ottocloud', (l, m) => void lines.push([l, m]))

    expect(outcome.status).toBe('not-applicable')
    expect(source.fetch).not.toHaveBeenCalled()
    expect(outcome.reason).toContain('not configured')
  })

  it('does not warn, because nothing is wrong', async () => {
    // The whole reason the outcome exists. A daily warning on every
    // install without an account teaches operators to ignore warnings.
    source.enabled.mockReturnValue(false)
    const lines: [string, string][] = []
    await refreshCatalogSource('ottocloud', (l, m) => void lines.push([l, m]))
    expect(lines.some(([level]) => level === 'warn')).toBe(false)
  })

  it('leaves a source with no predicate always applicable', async () => {
    // Every public catalog. Absent means always, so the two that shipped
    // before this behave exactly as they did.
    const { enabled, ...noPredicate } = source
    Object.assign(source, { enabled: undefined })
    source.fetch.mockResolvedValue({ object: 'list', data: [] })
    source.convert.mockReturnValue(noRows)

    const outcome = await refreshCatalogSource('ottocloud', () => {})
    expect(outcome.status).not.toBe('not-applicable')
    expect(source.fetch).toHaveBeenCalled()
    Object.assign(source, { enabled })
    void noPredicate
  })
})

describe('a gateway that returns no models', () => {
  it('reports an explicitly empty list as normal, not as a failure', async () => {
    source.fetch.mockResolvedValue({ object: 'list', data: [] })
    source.convert.mockReturnValue(noRows)
    const lines: [string, string][] = []

    const outcome = await refreshCatalogSource('ottocloud', (l, m) => void lines.push([l, m]))

    expect(outcome.status).toBe('applied')
    expect(lines.some(([level]) => level === 'warn')).toBe(false)
    expect(lines.some(([, m]) => m.includes('lists no models yet'))).toBe(true)
  })

  it('writes nothing when there is nothing to write', async () => {
    source.fetch.mockResolvedValue({ object: 'list', data: [] })
    source.convert.mockReturnValue(noRows)
    await refreshCatalogSource('ottocloud', () => {})
    expect(repo.refreshModelPricingFromUpstream).not.toHaveBeenCalled()
  })
})

describe('a payload we could not read', () => {
  it('keeps existing rates when data is missing entirely', async () => {
    // Not "no models yet". This is a shape we do not understand, and
    // calling it healthy is how a broken upstream goes unnoticed.
    source.fetch.mockResolvedValue({ object: 'list' })
    source.convert.mockReturnValue(noRows)
    const lines: [string, string][] = []

    const outcome = await refreshCatalogSource('ottocloud', (l, m) => void lines.push([l, m]))

    expect(outcome.status).toBe('skipped')
    expect(lines.some(([level]) => level === 'warn')).toBe(true)
  })

  it('keeps existing rates when data is not a list', async () => {
    source.fetch.mockResolvedValue({ object: 'list', data: { anthropic: {} } })
    source.convert.mockReturnValue(noRows)
    const outcome = await refreshCatalogSource('ottocloud', () => {})
    expect(outcome.status).toBe('skipped')
  })

  it('keeps existing rates when models were listed but none could be priced', async () => {
    // The case with the same row count as an empty list and the opposite
    // meaning: the gateway named twelve models and the price fields have
    // changed shape under us.
    source.fetch.mockResolvedValue({
      object: 'list',
      data: Array.from({ length: 12 }, (_, i) => ({ id: `maker/model-${i}` })),
    })
    source.convert.mockReturnValue({ ...noRows, upstreamCount: 12 })
    const lines: [string, string][] = []

    const outcome = await refreshCatalogSource('ottocloud', (l, m) => void lines.push([l, m]))

    expect(outcome.status).toBe('skipped')
    expect(outcome.reason).toContain('zero rows')
    expect(lines.some(([level]) => level === 'warn')).toBe(true)
  })

  it('keeps existing rates for a source where empty is NOT normal', async () => {
    // Criterion: the two existing catalogs behave exactly as before. An
    // empty bulk rate card is an upstream that broke, and must stay a
    // skip even though the row count matches the gateway's normal case.
    Object.assign(source, { emptyListIsNormal: false })
    source.fetch.mockResolvedValue({ object: 'list', data: [] })
    source.convert.mockReturnValue(noRows)

    const outcome = await refreshCatalogSource('ottocloud', () => {})
    expect(outcome.status).toBe('skipped')
    Object.assign(source, { emptyListIsNormal: true })
  })

  it('keeps existing rates when the payload is not an object at all', async () => {
    source.fetch.mockResolvedValue('a string, somehow')
    source.convert.mockReturnValue(noRows)
    const outcome = await refreshCatalogSource('ottocloud', () => {})
    expect(outcome.status).toBe('skipped')
  })
})

describe('what each real source declares', () => {
  // The tests above drive a stand-in source, so they say nothing about
  // what the shipped entries actually claim. These read the real table.
  // Without them, setting `emptyListIsNormal: true` on a public catalog
  // passes every other test in this file.
  it('lets only the per-account catalog call an empty list normal', async () => {
    const { CATALOG_SOURCES } = await vi.importActual<typeof import('../sources.js')>('../sources.js')
    const byId = Object.fromEntries(CATALOG_SOURCES.map((s) => [s.id, s]))
    expect(byId.litellm!.emptyListIsNormal).toBe(false)
    expect(byId.openrouter!.emptyListIsNormal).toBe(false)
    expect(byId.ottocloud!.emptyListIsNormal).toBe(true)
  })

  it('runs each public catalog only when a supplier it prices has a key', async () => {
    // No credential is needed to read them, but an install that cannot call
    // any model they price has no use for their prices.
    const { CATALOG_SOURCES } = await vi.importActual<typeof import('../sources.js')>('../sources.js')
    const byId = Object.fromEntries(CATALOG_SOURCES.map((s) => [s.id, s]))
    const { apiKeyNames } = await vi.importActual<typeof import('@server/infrastructure/llm/supplierSettings.js')>(
      '@server/infrastructure/llm/supplierSettings.js',
    )
    // Every name a key can come from, old names and embedding settings
    // included, so a developer's own credentials cannot leak in.
    const names = [
      ...(['openai', 'anthropic', 'google', 'openrouter'] as const)
        .flatMap(s => [apiKeyNames(s).canonical, ...apiKeyNames(s).legacy]),
      'DEFAULT_EMBEDDING_API_KEY', 'OPENAI_EMBEDDING_API_KEY', 'EMBEDDING_MODEL', 'EMBEDDING_PROVIDER',
    ]
    try {
      for (const k of names) vi.stubEnv(k, undefined)
      expect(byId.litellm!.enabled!()).toBe(false)
      expect(byId.openrouter!.enabled!()).toBe(false)

      // Any one direct key brings the rate card in; OpenRouter stays out.
      vi.stubEnv('MODEL_API_KEY_ANTHROPIC', 'test-key')
      expect(byId.litellm!.enabled!()).toBe(true)
      expect(byId.openrouter!.enabled!()).toBe(false)

      // OpenRouter's own key brings it in, and only it.
      vi.stubEnv('MODEL_API_KEY_ANTHROPIC', '')
      vi.stubEnv('MODEL_API_KEY_OPENROUTER', 'test-key')
      expect(byId.litellm!.enabled!()).toBe(false)
      expect(byId.openrouter!.enabled!()).toBe(true)

      // A hosted embedding model on an embedding-only key still needs its
      // supplier's prices, with no chat key for that supplier.
      vi.stubEnv('MODEL_API_KEY_OPENROUTER', undefined)
      vi.stubEnv('EMBEDDING_MODEL', 'openai/text-embedding-3-small')
      vi.stubEnv('EMBEDDING_PROVIDER', 'openrouter')
      vi.stubEnv('DEFAULT_EMBEDDING_API_KEY', 'test-key')
      expect(byId.openrouter!.enabled!()).toBe(true)
      expect(byId.litellm!.enabled!()).toBe(false)

      vi.stubEnv('EMBEDDING_MODEL', 'text-embedding-3-small')
      vi.stubEnv('EMBEDDING_PROVIDER', 'openai')
      expect(byId.litellm!.enabled!()).toBe(true)
      expect(byId.openrouter!.enabled!()).toBe(false)

      // The bundled model is free, so it brings neither in.
      vi.stubEnv('EMBEDDING_MODEL', undefined)
      vi.stubEnv('EMBEDDING_PROVIDER', undefined)
      expect(byId.litellm!.enabled!()).toBe(false)
      expect(byId.openrouter!.enabled!()).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(typeof byId.ottocloud!.enabled).toBe('function')
  })

  it('never retires a model for being absent from an account list', async () => {
    // GET /v1/models returns what the plan allows today, so absence means
    // "not enabled for you right now", never "delisted".
    const { CATALOG_SOURCES } = await vi.importActual<typeof import('../sources.js')>('../sources.js')
    const ottocloud = CATALOG_SOURCES.find((s) => s.id === 'ottocloud')!
    expect(ottocloud.retirement).toBe(false)
    expect(ottocloud.authoritativeCapabilities).toBe(false)
  })
})
