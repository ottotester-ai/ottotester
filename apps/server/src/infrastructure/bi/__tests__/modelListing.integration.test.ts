/**
 * Recording which models a supplier lists to this install
 * (`listedBySupplierAt`), against REAL Mongoose.
 *
 * The stamp and the clear are two `updateMany` filters, one by name and one
 * by prefix with a `$nin`. A mocked model reports success for a filter that
 * never matched, so the only honest check is a real query.
 *
 * Covers the three paths that write the field: the repository call itself,
 * a direct supplier's listing (`refreshSupplierListing`), and a price
 * catalog that is also a supplier's list (OttoCloud's empty list). And the
 * one that must not: a failed listing leaves every date as it was.
 *
 * Also the placeholders the listing step makes for a model listed before
 * anyone priced it, and the ones it must not make: a router, a retired
 * model, a model the origin policy excludes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-model-listing-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getSupplierListingModel } = await import('@server/db/biModels/SupplierListing.js')
const {
  getMetricsRepository,
  refreshCatalogSource,
  refreshSupplierListing,
} = await import('@server/infrastructure/bi/index.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const ModelPricing = () => getModelPricingModel()

/** Every row this file writes. Cleanup is scoped to these, because a
 * cached connection can put another integration file in this database. */
const OWNED = [
  'openai:zz-list-a',
  'openai:zz-list-b',
  'google:zz-list-c',
  'ottocloud:zz/list-d',
  'ottocloud:zz/list-e',
  'ottocloud:zz/unpriced-f',
  'ottocloud:zz/unpriced-g',
  'openai:zz-gpt-9',
  'openai:zz-retired',
  'openrouter:zz/allowed',
  'openrouter:zz/blocked',
  'openrouter:openrouter/zz-auto',
  'openrouter:deepseek/zz-chat',
]

async function seed(namePattern: string, source: 'litellm' | 'openrouter' | 'ottocloud' = 'litellm') {
  await getMetricsRepository().refreshModelPricingFromUpstream({
    namePattern,
    provider: null,
    inputCentsPer1M: 10,
    outputCentsPer1M: 20,
    _source: source,
  })
}

const rowsFor = (namePattern: string) => ModelPricing().find({ namePattern }).lean()

async function listedAt(namePattern: string): Promise<Date | undefined> {
  const row = await ModelPricing().findOne({ namePattern }).lean()
  return (row as { listedBySupplierAt?: Date } | null)?.listedBySupplierAt
}

beforeEach(async () => {
  if (!mongoReachable) return
  await ModelPricing().deleteMany({ namePattern: { $in: OWNED } })
  // Only this file writes supplier records, so clearing them all is safe.
  await getSupplierListingModel().deleteMany({})
  for (const p of OWNED.slice(0, 3)) await seed(p)
  await seed('ottocloud:zz/list-d', 'ottocloud')
})

afterEach(() => {
  vi.unstubAllGlobals()
  // In place, never by replacing `process.env`: the integration files share
  // one process, and a module that captured the old object would stop
  // seeing changes (it broke provisionPersonalOrg in the same shard).
  vi.unstubAllEnvs()
})

afterAll(async () => {
  if (!mongoReachable) return
  await ModelPricing().deleteMany({ namePattern: { $in: OWNED } })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('recording one supplier listing', () => {
  it('stamps what was listed, clears what was not, and leaves other suppliers alone', async () => {
    const repo = getMetricsRepository()
    const first = new Date('2026-10-01T00:00:00Z')
    await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: ['openai:zz-list-a', 'openai:zz-list-b'], when: first })
    await repo.recordModelPricingListed({ prefix: 'google:', namePatterns: ['google:zz-list-c'], when: first })

    const second = new Date('2026-10-02T00:00:00Z')
    const listed = await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: ['openai:zz-list-a'], when: second })

    expect(listed).toBe(1)
    expect(await listedAt('openai:zz-list-a')).toEqual(second)
    expect(await listedAt('openai:zz-list-b')).toBeUndefined()
    expect(await listedAt('google:zz-list-c')).toEqual(first)
  })

  it('clears every row under the prefix on an empty listing', async () => {
    const repo = getMetricsRepository()
    await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: ['openai:zz-list-a'], when: new Date() })
    expect(await listedAt('openai:zz-list-a')).toBeInstanceOf(Date)

    await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: [], when: new Date() })

    expect(await listedAt('openai:zz-list-a')).toBeUndefined()
  })

  it('refuses a prefix that is not a supplier id and a colon', async () => {
    await expect(
      getMetricsRepository().recordModelPricingListed({ prefix: '.*', namePatterns: [], when: new Date() }),
    ).rejects.toThrow('not a supplier prefix')
  })
})

describe.skipIf(!mongoReachable)('carrying over listings made before supplier records existed', () => {
  it('builds a record from the listing dates, once, and never over a real one', async () => {
    const repo = getMetricsRepository()
    const when = new Date('2026-10-21T06:00:00Z')
    await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: ['openai:zz-list-a', 'openai:zz-list-b'], when })
    await repo.recordModelPricingListed({ prefix: 'google:', namePatterns: ['google:zz-list-c'], when })
    // Google already has a record of its own, which must win.
    await repo.recordSupplierListing({ supplier: 'google', outcome: 'keyRejected', at: when })

    expect(await repo.backfillSupplierListingsFromDates()).toBe(1)
    expect(await repo.backfillSupplierListingsFromDates()).toBe(0)

    const records = Object.fromEntries((await repo.listSupplierListings()).map(r => [r._id, r]))
    expect(records.openai).toMatchObject({ outcome: 'listed', listedCount: 2, listedAt: when })
    expect([...records.openai!.ids].sort()).toEqual(['openai:zz-list-a', 'openai:zz-list-b'])
    expect(records.google).toMatchObject({ outcome: 'keyRejected' })
  })
})

describe.skipIf(!mongoReachable)('a direct supplier listing', () => {
  it('stamps the models the supplier lists, then keeps them when a later listing fails', async () => {
    vi.stubEnv('MODEL_API_KEY_OPENAI', 'sk-test')
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'zz-list-a' }] }), { status: 200 })))

    const ok = await refreshSupplierListing('openai')
    expect(ok.status).toBe('applied')
    const stamped = await listedAt('openai:zz-list-a')
    expect(stamped).toBeInstanceOf(Date)
    expect(await listedAt('openai:zz-list-b')).toBeUndefined()

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })))
    const failed = await refreshSupplierListing('openai')

    expect(failed.status).toBe('failed')
    expect(await listedAt('openai:zz-list-a')).toEqual(stamped)
  })

  it('records the supplier as key rejected, keeping its last good list', async () => {
    vi.stubEnv('MODEL_API_KEY_OPENAI', 'sk-test')
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'zz-list-a' }] }), { status: 200 })))
    await refreshSupplierListing('openai')

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    await refreshSupplierListing('openai')

    const record = (await getMetricsRepository().listSupplierListings()).find(r => r._id === 'openai')
    expect(record).toMatchObject({ outcome: 'keyRejected', listedCount: 1, ids: ['openai:zz-list-a'] })
    expect(record?.listedAt).toBeInstanceOf(Date)
  })

  it('does nothing for a supplier with no key', async () => {
    vi.stubEnv('MODEL_API_KEY_GOOGLE', undefined)
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', undefined)

    expect((await refreshSupplierListing('google')).status).toBe('not-applicable')
  })
})

describe.skipIf(!mongoReachable)('a price catalog that is also a supplier list', () => {
  it('clears every OttoCloud date when the account lists no models', async () => {
    await getMetricsRepository().recordModelPricingListed({
      prefix: 'ottocloud:', namePatterns: ['ottocloud:zz/list-d'], when: new Date(),
    })
    vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'occ_test')
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'https://gw.example/v1')
    vi.stubEnv('ACCOUNT_SCOPE', undefined)
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 })))

    const outcome = await refreshCatalogSource('ottocloud')

    expect(outcome.status).toBe('applied')
    expect(await listedAt('ottocloud:zz/list-d')).toBeUndefined()
  })

  it('counts a model listed without a price as listed', async () => {
    vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'occ_test')
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'https://gw.example/v1')
    vi.stubEnv('ACCOUNT_SCOPE', undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'zz/list-e', pricing: { prompt: '0.000001', completion: '0.000002' } },
        // The existing row, listed this time with no price block at all.
        { id: 'zz/list-d' },
      ],
    }), { status: 200 })))

    const outcome = await refreshCatalogSource('ottocloud')

    expect(outcome.status).toBe('applied')
    expect(await listedAt('ottocloud:zz/list-d')).toBeInstanceOf(Date)
  })

  it('records a failed run and keeps the dates when OttoCloud cannot be reached', async () => {
    await getMetricsRepository().recordModelPricingListed({
      prefix: 'ottocloud:', namePatterns: ['ottocloud:zz/list-d'], when: new Date(),
    })
    vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'occ_test')
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'http://localhost:1/v1')
    vi.stubEnv('ACCOUNT_SCOPE', undefined)
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    }))

    const outcome = await refreshCatalogSource('ottocloud')

    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('ECONNREFUSED')
    expect(await listedAt('ottocloud:zz/list-d')).toBeInstanceOf(Date)
  })
})

describe.skipIf(!mongoReachable)('placeholders for a listed model nobody has priced', () => {
  it('makes one unpriced, dated row for a new id, and none for a router or a retired model', async () => {
    const repo = getMetricsRepository()
    await seed('openai:zz-retired')
    await ModelPricing().updateOne({ namePattern: 'openai:zz-retired' }, { $set: { _retiredAt: new Date() } })

    await repo.recordModelPricingListed({
      prefix: 'openai:',
      namePatterns: ['openai:zz-gpt-9', 'openai:zz-retired', 'openai:zz-list-a'],
      noFixedPrice: [],
      when: new Date(),
    })
    await repo.recordModelPricingListed({
      prefix: 'openrouter:',
      namePatterns: ['openrouter:openrouter/zz-auto'],
      noFixedPrice: ['openrouter:openrouter/zz-auto'],
      when: new Date(),
    })

    const made = await rowsFor('openai:zz-gpt-9')
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ _source: 'discovery', _unpriced: true, inputCentsPer1M: 0, discoveredSource: 'supplierListing' })
    expect((made[0] as { listedBySupplierAt?: Date }).listedBySupplierAt).toBeInstanceOf(Date)
    expect(await rowsFor('openai:zz-retired')).toHaveLength(1)
    expect(await rowsFor('openrouter:openrouter/zz-auto')).toHaveLength(0)
    // The priced row it already had is untouched apart from its date.
    expect((await rowsFor('openai:zz-list-a'))[0]).toMatchObject({ _source: 'litellm', inputCentsPer1M: 10 })
  })

  it('takes a real price when one arrives', async () => {
    const repo = getMetricsRepository()
    await repo.recordModelPricingListed({ prefix: 'openai:', namePatterns: ['openai:zz-gpt-9'], when: new Date() })
    await repo.refreshModelPricingFromUpstream({
      namePattern: 'openai:zz-gpt-9', provider: null, inputCentsPer1M: 30, outputCentsPer1M: 60, _source: 'litellm',
    })
    const rows = await rowsFor('openai:zz-gpt-9')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ _source: 'litellm', _unpriced: false, inputCentsPer1M: 30 })
  })

  it('makes none for a model the origin policy excludes', async () => {
    vi.stubEnv('EXCLUDE_FOREIGN_ADVERSARY_MODELS', 'true')
    await getMetricsRepository().recordModelPricingListed({
      prefix: 'openrouter:', namePatterns: ['openrouter:deepseek/zz-chat'], when: new Date(),
    })
    expect(await rowsFor('openrouter:deepseek/zz-chat')).toHaveLength(0)
  })
})

describe.skipIf(!mongoReachable)("OpenRouter's per-account list", () => {
  it('lists only what the key may call, and makes no row for a router on a fresh install', async () => {
    await seed('openrouter:zz/allowed', 'openrouter')
    await seed('openrouter:zz/blocked', 'openrouter')
    await getMetricsRepository().recordModelPricingListed({
      prefix: 'openrouter:', namePatterns: ['openrouter:zz/allowed', 'openrouter:zz/blocked'], when: new Date(),
    })
    vi.stubEnv('MODEL_API_KEY_OPENROUTER', 'sk-or-test')
    // This key's settings block `zz/blocked`, so its own list leaves it out.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: 'zz/allowed', pricing: { prompt: '0.000001', completion: '0.000002' } },
        { id: 'openrouter/zz-auto', pricing: { prompt: '-1', completion: '-1' } },
      ],
    }), { status: 200 })))

    expect((await refreshSupplierListing('openrouter')).status).toBe('applied')

    expect(await listedAt('openrouter:zz/allowed')).toBeInstanceOf(Date)
    expect(await listedAt('openrouter:zz/blocked')).toBeUndefined()
    expect(await rowsFor('openrouter:openrouter/zz-auto')).toHaveLength(0)
  })
})

describe.skipIf(!mongoReachable)('an OttoCloud list with no prices yet', () => {
  it('records the listing and makes placeholders, and still prices nothing', async () => {
    vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'occ_test')
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'https://gw.example/v1')
    vi.stubEnv('ACCOUNT_SCOPE', undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: 'zz/unpriced-f' }, { id: 'zz/unpriced-g' }],
    }), { status: 200 })))

    const outcome = await refreshCatalogSource('ottocloud')

    // The price safeguard holds: nothing priced, so the price pass skips.
    expect(outcome.status).toBe('skipped')
    for (const name of ['ottocloud:zz/unpriced-f', 'ottocloud:zz/unpriced-g']) {
      const rows = await rowsFor(name)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ _unpriced: true, inputCentsPer1M: 0 })
      expect(await listedAt(name)).toBeInstanceOf(Date)
    }
  })

  it('keeps the previous listing when the answer cannot be read', async () => {
    await getMetricsRepository().recordModelPricingListed({
      prefix: 'ottocloud:', namePatterns: ['ottocloud:zz/list-d'], when: new Date(),
    })
    const before = await listedAt('ottocloud:zz/list-d')
    vi.stubEnv('MODEL_API_KEY_OTTOCLOUD', 'occ_test')
    vi.stubEnv('MODEL_BASE_URL_OTTOCLOUD', 'https://gw.example/v1')
    vi.stubEnv('ACCOUNT_SCOPE', undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: 'nope' }), { status: 200 })))

    const outcome = await refreshCatalogSource('ottocloud')

    expect(outcome.status).not.toBe('applied')
    expect(await listedAt('ottocloud:zz/list-d')).toEqual(before)
  })
})
