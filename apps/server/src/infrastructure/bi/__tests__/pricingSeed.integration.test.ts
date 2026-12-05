/**
 * The startup price seed, against REAL Mongoose.
 *
 * The seed file carries each model's details (reasoning, image input,
 * context size and the rest) next to its prices. The startup step once
 * copied only the prices, and nothing failed: the file was right, the
 * repository saved every field it was given, and the gap sat between the
 * two. On an install with no key the daily rate card covers, nothing else
 * writes those details, so the Frontier collection came out empty.
 *
 * Only a real write shows whether a field reached the database, so these
 * run the real startup step on the real shipped file and read the rows back.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-pricing-seed-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getMetricsRepository, seedModelPricingIfEmpty } = await import('@server/infrastructure/bi/index.js')
const { deriveFrontierSet, collectionsForRow, FRONTIER } = await import('@server/infrastructure/bi/curatedModels.js')
const { EXCLUDE_ADVERSARY_MODELS_ENV } = await import('@server/infrastructure/bi/originPolicyConfig.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const ModelPricing = () => getModelPricingModel()

type SeedRow = Record<string, unknown> & { namePattern: string; provider: string | null }

const here = path.dirname(fileURLToPath(import.meta.url))
const seedRows = (JSON.parse(
  readFileSync(path.resolve(here, '..', '..', '..', '..', 'data', 'model-prices-seed.json'), 'utf8'),
) as { rows: SeedRow[] }).rows

/** A flagship in the shipped file, and the name OttoCloud sells it under.
 * Taken from the file rather than named, because the file is refreshed and
 * today's flagship is not next year's. */
const FLAGSHIP = [...deriveFrontierSet(seedRows as unknown as Parameters<typeof deriveFrontierSet>[0])][0]
const OTTOCLOUD_COPY = FLAGSHIP ? `ottocloud:${FLAGSHIP.replace(':', '/')}` : 'ottocloud:none/none'

/** Every row this file writes. Cleanup is scoped to these, because a
 * cached connection can put another integration file in this database. */
const OWNED = [...seedRows.map(r => r.namePattern), OTTOCLOUD_COPY]

/** The saved row for a seed row. */
async function savedRow(row: SeedRow): Promise<Record<string, unknown> | null> {
  return ModelPricing().findOne({ namePattern: row.namePattern, provider: row.provider }).lean<Record<string, unknown>>()
}

beforeEach(async () => {
  // The origin policy refuses some inserts. Off, so every shipped row must
  // land and a missing one is a real failure, not an exclusion.
  vi.stubEnv(EXCLUDE_ADVERSARY_MODELS_ENV, 'false')
  if (!mongoReachable) return
  await ModelPricing().deleteMany({ namePattern: { $in: OWNED } })
})

afterEach(() => {
  // In place, never by replacing `process.env`: the integration files share
  // one process.
  vi.unstubAllEnvs()
})

afterAll(async () => {
  if (!mongoReachable) return
  await ModelPricing().deleteMany({ namePattern: { $in: OWNED } })
  await disconnectBiDB()
})

describe.skipIf(!mongoReachable)('the startup price seed', () => {
  it('saves every field the shipped file gives a row, details as well as prices', async () => {
    await seedModelPricingIfEmpty()

    for (const row of seedRows) {
      const saved = await savedRow(row)
      expect(saved, `${row.namePattern} was not saved`).not.toBeNull()
      for (const [field, value] of Object.entries(row)) {
        expect(saved![field], `${row.namePattern}.${field}`).toEqual(value)
      }
    }
    // And the file really carries the fields Frontier is built from.
    expect(seedRows.some(r => r.reasoning === true && r.imageInput === true && typeof r.maxInputTokens === 'number')).toBe(true)
  })

  it('marks the saved OttoCloud copy of a flagship as Frontier', async () => {
    expect(FLAGSHIP, 'the shipped file names no flagship').toBeDefined()
    await seedModelPricingIfEmpty()
    // An install with only an OttoCloud key has the reseller's copy, saved by
    // the OttoCloud price job. It is Frontier only by matching the maker's row.
    await getMetricsRepository().refreshModelPricingFromUpstream({
      namePattern: OTTOCLOUD_COPY,
      provider: null,
      inputCentsPer1M: 100,
      outputCentsPer1M: 500,
      _source: 'ottocloud',
    })

    // Read back as the catalog reads it: every live row, Frontier worked out
    // over all of them.
    const live = (await getMetricsRepository().listLiveModelPricing()).filter(r => OWNED.includes(r.namePattern))
    const frontier = deriveFrontierSet(live)
    expect(frontier).toContain(FLAGSHIP)
    const copy = live.find(r => r.namePattern === OTTOCLOUD_COPY)
    expect(copy, `${OTTOCLOUD_COPY} was not saved`).toBeDefined()
    expect(collectionsForRow(copy!.namePattern, frontier)).toContain(FRONTIER)
  })

  it('fills the details on a row an earlier version saved with prices only', async () => {
    const row = seedRows.find(r => r.reasoning === true)!
    await getMetricsRepository().refreshModelPricingFromUpstream({
      namePattern: row.namePattern,
      provider: row.provider,
      inputCentsPer1M: 1,
      outputCentsPer1M: 2,
      _source: 'litellm',
    })
    expect((await savedRow(row))?.reasoning).toBeUndefined()

    await seedModelPricingIfEmpty()

    expect((await savedRow(row))?.reasoning).toBe(true)
  })

  it('keeps a detail the daily refresh wrote that the shipped file leaves out', async () => {
    const row = seedRows.find(r => r.deprecationDate === undefined)!
    await seedModelPricingIfEmpty()
    await ModelPricing().updateOne(
      { namePattern: row.namePattern, provider: row.provider },
      { $set: { deprecationDate: '2099-01-01' } },
    )

    await seedModelPricingIfEmpty()

    expect((await savedRow(row))?.deprecationDate).toBe('2099-01-01')
  })
})
