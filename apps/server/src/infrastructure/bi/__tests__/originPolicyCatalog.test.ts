/**
 * The origin policy keeps excluded models out of the catalog.
 *
 * The catalog is what the model pickers offer, so "excluded" has to mean "not
 * in the catalog" — hiding a row leaves it one config change from being
 * selectable. Two halves are tested here: nothing excluded gets written, and
 * anything already there is removed at boot.
 *
 * The Mongoose model is mocked rather than hit for real: every assertion is
 * about which calls the repository makes, and a real collection would add a
 * DB dependency without testing anything extra. The purge's classification is
 * a pure name lookup, so it needs no storage either.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const create = vi.fn(async () => undefined)
const deleteMany = vi.fn(() => ({ exec: async () => ({ deletedCount: 0 }) }))
const exists = vi.fn(async () => null as unknown)
const updateOne = vi.fn(() => ({ exec: async () => ({ matchedCount: 0, modifiedCount: 0 }) }))
let catalogRows: Array<{ _id: string; namePattern: string }> = []

vi.mock('@server/db/biModels/ModelPricing.js', () => ({
  getModelPricingModel: () => ({
    create,
    deleteMany,
    exists,
    updateOne,
    find: () => ({ lean: () => ({ exec: async () => catalogRows }) }),
  }),
}))

const { getMetricsRepository } = await import('../mongoMetricsRepository.js')

const ORIGIN_ENV = 'EXCLUDE_FOREIGN_ADVERSARY_MODELS'
/** A DeepSeek model — Chinese maker, so excluded under the one policy. */
const EXCLUDED = 'openrouter:deepseek/deepseek-chat'
/** An OpenAI model — US maker, so allowed. */
const ALLOWED = 'openai:gpt-4o-mini'
/** A spec no alias in the map matches, so its country reads unknown. */
const UNPLACEABLE = 'openrouter:acme-labs/mystery-1'

function policyOn(): void {
  process.env[ORIGIN_ENV] = 'true'
}

beforeEach(() => {
  delete process.env[ORIGIN_ENV]
  create.mockClear()
  deleteMany.mockClear()
  exists.mockClear()
  updateOne.mockClear()
  catalogRows = []
})

afterEach(() => {
  delete process.env[ORIGIN_ENV]
})

describe('excluded models never enter the catalog', () => {
  it('refuses the discovery insert when the policy is on', async () => {
    policyOn()
    const outcome = await getMetricsRepository().ensureModelPricingDiscovered({
      namePattern: EXCLUDED,
      provider: 'openrouter',
      discoveredSource: 'test',
    })
    expect(outcome).toBe('refused')
    expect(create).not.toHaveBeenCalled()
  })

  it('refuses a maker it cannot place, not just a designated country', async () => {
    // Unknown fails closed, matching the runtime refusal. A maker nobody has
    // classified is not evidence of safety.
    policyOn()
    const outcome = await getMetricsRepository().ensureModelPricingDiscovered({
      namePattern: UNPLACEABLE,
      provider: 'openrouter',
      discoveredSource: 'test',
    })
    expect(outcome).toBe('refused')
    expect(create).not.toHaveBeenCalled()
  })

  it('still writes an allowed model with the policy on', async () => {
    policyOn()
    await getMetricsRepository().ensureModelPricingDiscovered({
      namePattern: ALLOWED,
      provider: 'openai',
      discoveredSource: 'test',
    })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('writes an excluded model when NO policy is set', async () => {
    // The default for every existing deployment. Nothing changes for them.
    await getMetricsRepository().ensureModelPricingDiscovered({
      namePattern: EXCLUDED,
      provider: 'openrouter',
      discoveredSource: 'test',
    })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('refuses the upstream-refresh insert but leaves its update arm alone', async () => {
    // A row that survived the purge is by definition allowed, so the update
    // half must keep working — only the insert half is blocked.
    policyOn()
    const outcome = await getMetricsRepository().refreshModelPricingFromUpstream({
      namePattern: EXCLUDED,
      provider: 'openrouter',
      inputCentsPer1M: 10,
      outputCentsPer1M: 20,
    })
    expect(create).not.toHaveBeenCalled()
    // Falls through to the conditional update, which matches nothing when the
    // row is absent — so the honest answer is 'skipped', not 'inserted'.
    expect(updateOne).toHaveBeenCalledTimes(1)
    expect(outcome).toBe('skipped')
  })

  it('refuses the plain upsert only when no row exists yet', async () => {
    policyOn()
    exists.mockResolvedValueOnce(null)
    await getMetricsRepository().upsertModelPricing({
      namePattern: EXCLUDED,
      provider: 'openrouter',
      inputCentsPer1M: 10,
      outputCentsPer1M: 20,
    })
    expect(updateOne).not.toHaveBeenCalled()

    // Same call, but a row is already there — it stays updatable.
    exists.mockResolvedValueOnce({ _id: 'x' })
    await getMetricsRepository().upsertModelPricing({
      namePattern: EXCLUDED,
      provider: 'openrouter',
      inputCentsPer1M: 10,
      outputCentsPer1M: 20,
    })
    expect(updateOne).toHaveBeenCalledTimes(1)
  })
})

describe('the boot purge', () => {
  it('removes excluded and unplaceable rows, keeps allowed ones, and counts them apart', async () => {
    policyOn()
    catalogRows = [
      { _id: 'a', namePattern: EXCLUDED },
      { _id: 'b', namePattern: ALLOWED },
      { _id: 'c', namePattern: UNPLACEABLE },
    ]
    const result = await getMetricsRepository().purgeExcludedOriginModelPricing()

    expect(result.removedExcludedCountry).toBe(1)
    expect(result.removedUnknownOrigin).toBe(1)
    // The two reasons are reported apart because they call for different
    // follow-up: one is the policy working, the other may mean the alias map
    // is behind and a legitimate model is being kept out.
    expect(deleteMany).toHaveBeenCalledTimes(1)
    const [filter] = deleteMany.mock.calls[0] as unknown as [{ _id: { $in: string[] } }]
    expect(filter._id.$in.sort()).toEqual(['a', 'c'])
    expect(result.sample).toContain(EXCLUDED)
  })

  it('does nothing at all when no policy is set', async () => {
    catalogRows = [{ _id: 'a', namePattern: EXCLUDED }]
    const result = await getMetricsRepository().purgeExcludedOriginModelPricing()
    expect(result).toEqual({ removedExcludedCountry: 0, removedUnknownOrigin: 0, sample: [] })
    expect(deleteMany).not.toHaveBeenCalled()
  })

  it('deletes nothing on a second boot', async () => {
    // Idempotent: the first pass empties the catalog of excluded rows, so the
    // second finds none and must not issue a delete at all.
    policyOn()
    catalogRows = [{ _id: 'a', namePattern: EXCLUDED }]
    await getMetricsRepository().purgeExcludedOriginModelPricing()
    deleteMany.mockClear()

    catalogRows = [{ _id: 'b', namePattern: ALLOWED }]
    const second = await getMetricsRepository().purgeExcludedOriginModelPricing()
    expect(second.removedExcludedCountry).toBe(0)
    expect(second.removedUnknownOrigin).toBe(0)
    expect(deleteMany).not.toHaveBeenCalled()
  })

  it('bounds the sample rather than naming every row', async () => {
    policyOn()
    catalogRows = Array.from({ length: 25 }, (_, i) => ({
      _id: `id-${i}`,
      namePattern: `openrouter:deepseek/model-${i}`,
    }))
    const result = await getMetricsRepository().purgeExcludedOriginModelPricing()
    expect(result.removedExcludedCountry).toBe(25)
    expect(result.sample.length).toBeLessThanOrEqual(10)
  })
})

/**
 * The boot line is the operator's only evidence the purge ran.
 *
 * A silent boot cannot be told apart from one where the purge never happened,
 * which is why the zero case is logged too.
 */
describe('what the second boot reports', () => {
  it('returns zero counts and an empty sample when there is nothing to remove', async () => {
    policyOn()
    catalogRows = [{ _id: 'a', namePattern: ALLOWED }]
    const result = await getMetricsRepository().purgeExcludedOriginModelPricing()
    expect(result).toEqual({ removedExcludedCountry: 0, removedUnknownOrigin: 0, sample: [] })
    // Distinguishable from the policy-off case only by the caller, which knows
    // whether the policy is on — hence the log branch in `startServer`.
    expect(deleteMany).not.toHaveBeenCalled()
  })
})
