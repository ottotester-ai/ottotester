/**
 * Integration tests for the model capability write paths, against REAL
 * Mongoose.
 *
 * These specifically cannot be done with a mocked model. Every behavior
 * asserted here lives in a Mongo query, not in TypeScript:
 *
 *   - the refresh's `_source` gate, which decides whether a
 *     row is refreshed at all;
 *   - the `$unset` of capabilities the upstream dropped;
 *   - the `default: undefined` on each new schema field, which is what keeps
 *     "unknown" from being persisted as `false`.
 *
 * A mock would happily report success for a write that Mongo rejects or a
 * filter that never matched — which is the class of bug this slice is most
 * exposed to, since the whole point is that a capability override must NOT
 * pin the row.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** The pricing catalog lives on the BI connection, which is separate from the
 * OLTP one — so this connects `connectBiDB()` and reaches the collection via
 * `getModelPricingModel()`. Importing the model eagerly would throw ("BI
 * connection not initialized"), which is why the getter exists. */
/** Per-file isolated DB on the test Mongo (27018), matching the convention the
 * other `*.integration.test.ts` files use. Isolated so a parallel file cannot
 * see these rows, and unprotected by `PROTECTED_DATABASES` on purpose — a test
 * database SHOULD be droppable by the orphan sweep. */
const TEST_DB = 'ottotester-model-capabilities-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)
if (!mongoReachable) {
  console.warn(`[modelPricingCapabilities.integration] BI Mongo not reachable at ${TEST_BI_URI} — skipping`)
}

const PATTERN = 'openrouter:test/capability-fixture'

beforeEach(async () => {
  if (!mongoReachable) return
  await getModelPricingModel().deleteMany({ namePattern: PATTERN })
})

afterAll(async () => {
  if (!mongoReachable) return
  await getModelPricingModel().deleteMany({ namePattern: PATTERN })
  await disconnectBiDB()
})

/** Shorthand — the model getter is only valid after `connectBiDB()`. */
const ModelPricing = () => getModelPricingModel()

/** One upstream entry for the fixture row. */
function entry(caps: Record<string, unknown> = {}) {
  return {
    namePattern: PATTERN,
    provider: null,
    inputCentsPer1M: 10,
    outputCentsPer1M: 20,
    _source: 'openrouter' as const,
    ...caps,
  }
}

describe.skipIf(!mongoReachable)('capability persistence', () => {
  it('persists the new capability fields on insert and leaves unstated ones absent', async () => {
    const repo = getMetricsRepository()
    const outcome = await repo.refreshModelPricingFromUpstream(
      entry({ toolCallingUpstream: true, maxInputTokens: 262144 }),
    )
    expect(outcome).toBe('inserted')

    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?.toolCallingUpstream).toBe(true)
    expect(row?.maxInputTokens).toBe(262144)
    // The converter didn't state these, so they must be genuinely absent —
    // NOT persisted as `false` by a schema default. The agent capability gate
    // blocks on a positively-reported `false`, so a fabricated one would
    // block runs.
    expect(row?.structuredOutputUpstream).toBeUndefined()
    expect(row?.reasoningEffortReducibleUpstream).toBeUndefined()
  })

  it('persists a known-unsupported false, distinctly from absent', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: false }))
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    // `false` must survive the round trip. A truthiness-based write would
    // drop it and turn "known unsupported" into "unknown".
    expect(row?.toolCallingUpstream).toBe(false)
  })

  it('updates capabilities on a subsequent refresh of the same source', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: false }))
    const outcome = await repo.refreshModelPricingFromUpstream(
      entry({ toolCallingUpstream: true }),
    )
    expect(outcome).toBe('updated')
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?.toolCallingUpstream).toBe(true)
  })

  it('UNSETS a capability the authoritative upstream stops reporting', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'litellm', toolCallingUpstream: true, _authoritativeCapabilities: true }),
    )
    expect((await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.toolCallingUpstream).toBe(true)

    // Same authoritative source, now silent about tool calling. A stale `true`
    // must not linger — that is how a model stays wrongly classified.
    await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'litellm', _authoritativeCapabilities: true }),
    )
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?.toolCallingUpstream).toBeUndefined()
  })

  it('stamps lastCheckedAt on ANY refresh, from either source', async () => {
    const repo = getMetricsRepository()
    // Authoritative (LiteLLM) pass — set even though no individual flag was
    // stated, which is what distinguishes "never heard from upstream" from
    // "heard, and it stayed silent".
    await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'litellm', _authoritativeCapabilities: true }),
    )
    expect(
      (await ModelPricing().findOne({ namePattern: PATTERN }).lean())?.lastCheckedAt,
    ).toBeInstanceOf(Date)

    // NON-authoritative (OpenRouter) pass must stamp it too. Gating the stamp
    // on `_authoritativeCapabilities` once left every `openrouter:*` row
    // permanently unstamped — precisely the models this deployment runs —
    // which defeated the field's entire purpose.
    await ModelPricing().deleteMany({ namePattern: PATTERN })
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: true }))
    const orRow = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(orRow?._source).toBe('openrouter')
    expect(orRow?.lastCheckedAt).toBeInstanceOf(Date)
  })
})

describe.skipIf(!mongoReachable)('capability override is FIELD-level', () => {
  it('does not move the row to a source no refresh looks for', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: false }))
    const inserted = await ModelPricing().findOne({ namePattern: PATTERN }).lean()

    const updated = await repo.setModelPricingCapabilityOverride(inserted!._id, 'toolCalling', true)
    expect(updated?.toolCallingOverride).toBe(true)
    // The whole reason this write exists: a capability correction must not
    // change who owns the row. The danger used to be a row-level pin
    // that made every future refresh skip it; the pin is gone, and the
    // remaining way to strand a row is to move its source somewhere no
    // refresh looks. So the source is what this asserts.
    expect(updated?._source).toBe('openrouter')
  })

  it('leaves the override intact across a refresh, while upstream keeps updating', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: false }))
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    await repo.setModelPricingCapabilityOverride(row!._id, 'toolCalling', true)

    // A later refresh must update the upstream value and the freshness stamp
    // WITHOUT clearing the operator's assertion. Both halves of the contract
    // in one assertion, because they were mutually exclusive in the original
    // design (which routed the override through the row-level pin).
    const outcome = await repo.refreshModelPricingFromUpstream(
      entry({ toolCallingUpstream: false, maxInputTokens: 999 }),
    )
    expect(outcome).toBe('updated')

    const after = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(after?.toolCallingOverride).toBe(true)
    expect(after?.toolCallingUpstream).toBe(false)
    expect(after?.maxInputTokens).toBe(999)
  })

  it('an authoritative unset pass clears the upstream value but never the override', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'litellm', toolCallingUpstream: true, _authoritativeCapabilities: true }),
    )
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    await repo.setModelPricingCapabilityOverride(row!._id, 'toolCalling', false)

    await repo.refreshModelPricingFromUpstream(
      entry({ _source: 'litellm', _authoritativeCapabilities: true }),
    )
    const after = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(after?.toolCallingUpstream).toBeUndefined()
    // An override of `false` is a real assertion and must survive the unset
    // sweep — it is not an upstream field.
    expect(after?.toolCallingOverride).toBe(false)
  })

  it('clears the override when passed null, falling back to upstream', async () => {
    const repo = getMetricsRepository()
    await repo.refreshModelPricingFromUpstream(entry({ toolCallingUpstream: true }))
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    await repo.setModelPricingCapabilityOverride(row!._id, 'toolCalling', false)
    const cleared = await repo.setModelPricingCapabilityOverride(row!._id, 'toolCalling', null)
    // Unset, not stored as `false` — otherwise "operator cleared it" would be
    // indistinguishable from "operator said no".
    expect(cleared?.toolCallingOverride).toBeUndefined()
    expect(cleared?.toolCallingUpstream).toBe(true)
  })
})

describe.skipIf(!mongoReachable)('a placeholder that never got a price', () => {
  /** What discovery writes for a model in use with no price. */
  async function placeholder(extra: Record<string, unknown> = {}) {
    await ModelPricing().create({
      _id: `test-${Math.random().toString(36).slice(2)}`, namePattern: PATTERN, provider: null,
      inputCentsPer1M: 0, outputCentsPer1M: 0, effectiveFrom: new Date(), _source: 'discovery', _unpriced: true, ...extra,
    })
  }

  it('is filled in by the first source that prices the model', async () => {
    await placeholder()
    const outcome = await getMetricsRepository().refreshModelPricingFromUpstream(entry())
    expect(outcome).toBe('updated')
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?._unpriced).toBe(false)
    expect(row?._source).toBe('openrouter')
    expect(row?.inputCentsPer1M).toBe(10)
  })

  it('is left alone once it carries a price, like any other source\x27s row', async () => {
    await placeholder({ _unpriced: false, inputCentsPer1M: 7, outputCentsPer1M: 9 })
    const outcome = await getMetricsRepository().refreshModelPricingFromUpstream(entry())
    expect(outcome).toBe('skipped')
    const row = await ModelPricing().findOne({ namePattern: PATTERN }).lean()
    expect(row?.inputCentsPer1M).toBe(7)
  })
})
