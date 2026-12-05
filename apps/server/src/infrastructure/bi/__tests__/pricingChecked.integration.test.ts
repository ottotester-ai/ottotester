/**
 * Nobody pins a price, and every checked row says when, against REAL
 * Mongoose.
 *
 * Every claim below lives in a Mongo query rather than in TypeScript, so a
 * mocked model would report success for a filter that never matched. That is
 * the whole exposure here: the change is the REMOVAL of a filter clause and
 * the ADDITION of an `updateMany`, and both are invisible to a mock.
 *
 * The migration is covered here too, and not with fabricated documents. It
 * unsets fields the schema no longer declares, and Mongoose will not write
 * those through a model, so the fixtures go in through the raw collection.
 * That is also how the real rows got there.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Per-file isolated DB on the test Mongo (27018), matching the convention
 * the other `*.integration.test.ts` files use. Deliberately outside
 * `PROTECTED_DATABASES` — a test database SHOULD be droppable by the orphan
 * sweep. */
const TEST_DB = 'ottotester-pricing-checked-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB, getBiConnection } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { releasePinnedModelPrices } = await import(
  '@server/db/migrations/releasePinnedModelPrices.js'
)

const mongoReachable = await probeBiMongo(TEST_BI_URI)
if (!mongoReachable) {
  console.warn(`[pricingChecked.integration] BI Mongo not reachable at ${TEST_BI_URI} — skipping`)
}

const ModelPricing = () => getModelPricingModel()
/** The raw collection, for writing shapes the schema no longer admits. */
const raw = () => getBiConnection().db!.collection('modelPricing')

const PATTERN = 'openrouter:test/checked-fixture'

/** Every name this file writes, so cleanup can name them.
 *
 * Scoped rather than `deleteMany({})`, and that is not tidiness.
 * `connectBiDB()` returns a cached connection, so when two integration files
 * land in the same worker the second one's `MONGODB_BI_URI` is ignored and it
 * shares the first one's database. An unscoped delete here then wipes the
 * OTHER file's fixtures mid-run, and that file fails with an error about its
 * own subject that has nothing to do with what broke it. Which is exactly
 * what happened: five failures in `modelPricingCapabilities.integration.test`
 * that CI could not see, because these tests skip when Mongo is unreachable.
 *
 * The sibling file scopes its cleanup to its one pattern for the same
 * reason. */
const OWNED = [
  PATTERN,
  'openrouter:anthropic/claude-haiku-4.5',
  'openai:gpt-5.4-mini',
  'openrouter:a/one',
  'openrouter:a/two',
  'discovered:unknown',
]

async function clearOwnRows(): Promise<void> {
  await ModelPricing().deleteMany({ namePattern: { $in: OWNED } })
}

beforeEach(async () => {
  if (!mongoReachable) return
  await clearOwnRows()
})

afterAll(async () => {
  if (!mongoReachable) return
  await clearOwnRows()
  await disconnectBiDB()
})

function entry(over: Record<string, unknown> = {}) {
  return {
    namePattern: PATTERN,
    provider: null,
    inputCentsPer1M: 10,
    outputCentsPer1M: 20,
    _source: 'openrouter' as const,
    ...over,
  }
}

describe.skipIf(!mongoReachable)('no row is exempt from its refresh', () => {
  it('updates a row that used to be pinned', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry())
    // The shape a pinned row had. The flag is gone from the schema, so it has
    // to be written raw: Mongoose would silently drop it and the test would
    // then prove nothing.
    await raw().updateOne({ namePattern: PATTERN }, { $set: { _override: true } })

    const outcome = await repo.refreshModelPricingFromUpstream(entry({ inputCentsPer1M: 999 }))

    expect(outcome).toBe('updated')
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.inputCentsPer1M).toBe(999)
  })

  it('still leaves the other source alone', async () => {
    // The `_source` gate is the one that survived, and removing the pin must
    // not have loosened it: the two catalogs own separate namespaces and
    // neither may write the other's rates.
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ _source: 'litellm' }))

    const outcome = await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'openrouter', inputCentsPer1M: 999 }),
    )

    expect(outcome).toBe('skipped')
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.inputCentsPer1M).toBe(10)
  })
})

describe.skipIf(!mongoReachable)('recording that a refresh checked a row', () => {
  it('stamps a row whose price did not move', async () => {
    // The reason the field exists. `updatedAt` cannot answer "is this rate
    // current", because a rate that is already correct never moves it.
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry())
    await ModelPricing().updateOne({ namePattern: PATTERN }, { $unset: { lastCheckedAt: '' } })

    const when = new Date('2026-08-28T00:00:00Z')
    const stamped = await repo.recordModelPricingChecked({
      namePatterns: [PATTERN],
      source: 'openrouter',
      when,
    })

    expect(stamped).toBe(1)
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.lastCheckedAt).toEqual(when)
  })

  it('stamps a row upstream listed without a price it could quote', async () => {
    // The case the per-write stamp cannot reach: no row is written at all,
    // because there is no rate to write. It was still checked, and the answer
    // was empty.
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry())
    const before = (await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.inputCentsPer1M

    const when = new Date('2026-08-28T00:00:00Z')
    await repo.recordModelPricingChecked({
      namePatterns: [PATTERN],
      source: 'openrouter',
      when,
    })

    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?.lastCheckedAt).toEqual(when)
    // The rate it already had is untouched: a check with an empty answer is
    // not a reason to forget the last real answer.
    expect(row?.inputCentsPer1M).toBe(before)
  })

  it('never stamps a row belonging to the other source', async () => {
    // A LiteLLM pass says nothing about an OpenRouter row. Stamping it would
    // claim a check that never happened, which is worse than no date at all:
    // the screen would report the catalog fresh while nothing was looking.
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ _source: 'openrouter' }))
    await ModelPricing().updateOne({ namePattern: PATTERN }, { $unset: { lastCheckedAt: '' } })

    const stamped = await repo.recordModelPricingChecked({
      namePatterns: [PATTERN],
      source: 'litellm',
      when: new Date('2026-08-28T00:00:00Z'),
    })

    expect(stamped).toBe(0)
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.lastCheckedAt).toBeUndefined()
  })

  it('does not stamp a row absent from the payload', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry())
    await ModelPricing().updateOne({ namePattern: PATTERN }, { $unset: { lastCheckedAt: '' } })

    await repo.recordModelPricingChecked({
      namePatterns: ['openrouter:some/other-model'],
      source: 'openrouter',
      when: new Date('2026-08-28T00:00:00Z'),
    })

    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.lastCheckedAt).toBeUndefined()
  })
})

describe.skipIf(!mongoReachable)('a vision correction survives a refresh', () => {
  it('keeps the correction while upstream keeps updating the row', async () => {
    // Why vision moved to the capability route rather than staying on a route
    // that pinned the row: a correction must not stop the refresh.
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ imageInput: false }))
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()

    await repo.setModelPricingCapabilityOverride(String(row!._id), 'imageInput', true)
    await repo.refreshModelPricingFromUpstream(
      entry({ imageInput: false, inputCentsPer1M: 55, _authoritativeCapabilities: true }),
    )

    const after = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    // Upstream still says no, the operator still says yes, and the rate moved.
    expect(after?.imageInput).toBe(false)
    expect(after?.imageInputOverride).toBe(true)
    expect(after?.inputCentsPer1M).toBe(55)
  })

  it('hands the field back to upstream when the correction is cleared', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ imageInput: false }))
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()

    await repo.setModelPricingCapabilityOverride(String(row!._id), 'imageInput', true)
    await repo.setModelPricingCapabilityOverride(String(row!._id), 'imageInput', null)

    // Absent, not `false`: a cleared correction means "upstream decides",
    // which is a different thing from "the operator says no".
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.imageInputOverride).toBeUndefined()
  })
})

describe.skipIf(!mongoReachable)('the migration', () => {
  /** Write a legacy row through the raw collection. The pin flag and the two
   * old date fields are gone from the schema, so a model write would drop
   * them and leave the migration nothing to find. */
  async function legacyRow(doc: Record<string, unknown>) {
    await raw().insertOne({
      provider: null,
      inputCentsPer1M: 10,
      outputCentsPer1M: 20,
      effectiveFrom: new Date('2026-05-16T00:00:00Z'),
      createdAt: new Date('2026-05-16T00:00:00Z'),
      updatedAt: new Date('2026-05-16T00:00:00Z'),
      ...doc,
    })
  }

  it('hands each pinned row to the source its name belongs to', async () => {
    await legacyRow({ namePattern: 'openrouter:anthropic/claude-haiku-4.5', _source: 'override', _override: true })
    await legacyRow({ namePattern: 'openai:gpt-5.4-mini', _source: 'override', _override: true })

    const result = await releasePinnedModelPrices()

    expect(result.released).toBe(2)
    expect((await raw().findOne({ namePattern: 'openrouter:anthropic/claude-haiku-4.5' }))?._source)
      .toBe('openrouter')
    expect((await raw().findOne({ namePattern: 'openai:gpt-5.4-mini' }))?._source)
      .toBe('litellm')
  })

  it('leaves a released row matchable by its refresh, which is the whole point', async () => {
    // Clearing the pin without remapping the source would leave the row at
    // `override`, matching no refresh at all: frozen forever at a hand-typed
    // number, which is the failure this migration exists to end.
    await legacyRow({ namePattern: 'openai:gpt-5.4-mini', _source: 'override', _override: true })
    await releasePinnedModelPrices()

    const outcome = await getMetricsRepository().refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-5.4-mini',
      provider: null,
      inputCentsPer1M: 42,
      outputCentsPer1M: 84,
      _source: 'litellm',
    })

    expect(outcome).toBe('updated')
    expect((await raw().findOne({ namePattern: 'openai:gpt-5.4-mini' }))?.inputCentsPer1M).toBe(42)
  })

  it('removes the flag from rows that carry it as false, not just the pinned ones', async () => {
    // 747 of the 751 rows hold `false`. A field no code reads, sitting on
    // almost every row, is a trap for whoever greps for it next.
    await legacyRow({ namePattern: 'openrouter:a/one', _source: 'openrouter', _override: false })
    await legacyRow({ namePattern: 'openrouter:a/two', _source: 'openrouter', _override: false })

    const result = await releasePinnedModelPrices()

    expect(result.unpinned).toBe(2)
    expect(await raw().countDocuments({
      namePattern: { $in: OWNED }, _override: { $exists: true },
    })).toBe(0)
  })

  it('carries the newer of the two old dates onto the one that replaced them', async () => {
    const older = new Date('2026-08-01T00:00:00Z')
    const newer = new Date('2026-08-20T00:00:00Z')
    await legacyRow({
      namePattern: 'openrouter:a/one',
      _source: 'openrouter',
      capabilitiesObservedAt: older,
      _lastSeenUpstream: newer,
    })

    const result = await releasePinnedModelPrices()

    expect(result.datesFolded).toBe(1)
    const row = await raw().findOne({ namePattern: 'openrouter:a/one' })
    expect(row?.lastCheckedAt).toEqual(newer)
    expect(row?.capabilitiesObservedAt).toBeUndefined()
    expect(row?._lastSeenUpstream).toBeUndefined()
  })

  it('invents no date for a row no refresh ever reached', async () => {
    await legacyRow({ namePattern: 'discovered:unknown', _source: 'discovery' })

    await releasePinnedModelPrices()

    expect((await raw().findOne({ namePattern: 'discovered:unknown' }))?.lastCheckedAt)
      .toBeUndefined()
  })

  it('writes nothing on a second run', async () => {
    await legacyRow({
      namePattern: 'openai:gpt-5.4-mini',
      _source: 'override',
      _override: true,
      capabilitiesObservedAt: new Date('2026-08-01T00:00:00Z'),
    })
    await releasePinnedModelPrices()

    const second = await releasePinnedModelPrices()

    expect(second).toEqual({ released: 0, unpinned: 0, datesFolded: 0 })
  })
})
