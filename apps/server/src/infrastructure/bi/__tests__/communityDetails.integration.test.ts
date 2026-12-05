/**
 * The community details job against real Mongo, run through its scheduled
 * job, with only the list's address stood in for.
 *
 * Real Mongo because what matters lives in queries: the write sets and
 * clears four fields and must touch nothing else, and an owner's later
 * refresh must not erase them. A mocked repository would pass either way.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const TEST_DB = 'ottotester-community-details-integration'
process.env.MONGODB_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { getModelCapabilities, invalidateModelCapabilitiesCache } = await import('@server/application/agents/getModelCapabilities.js')
const { getRegisteredJob } = await import('@server/application/scheduling/jobRegistry.js')
await import('@server/application/scheduling/jobs/modelPricingRefreshJob.js')
const { COMMUNITY_DETAILS_JOB_ID } = await import('@server/application/scheduling/modelPricingRefresh.js')

async function probe(): Promise<boolean> {
  try { await connectBiDB(); return true }
  catch { try { await disconnectBiDB() } catch { /* ignore */ } return false }
}
const reachable = await probe()

const SAMPLE = readFileSync(
  path.join(import.meta.dirname, '../modelCatalog/__tests__/fixtures/communityCatalogSample.json'),
  'utf8',
)

const ModelPricing = () => getModelPricingModel()

/** Answer the list's address with `body`. */
function serve(body: string): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })))
}

/** The sample without one model, as a later day's list. */
function sampleWithout(supplier: string, id: string): string {
  const p = JSON.parse(SAMPLE) as Record<string, { models: Record<string, unknown> }>
  delete p[supplier]!.models[id]
  return JSON.stringify(p)
}

/** Run the registered job the way the runner does. */
const logs: string[] = []
async function runJob(): Promise<{ metrics?: Record<string, unknown> }> {
  const job = getRegisteredJob(COMMUNITY_DETAILS_JOB_ID)
  if (!job) throw new Error('job not registered')
  const result = await job.run({ jobId: job.jobId, runId: 'r1', log: (_lvl, msg) => { logs.push(msg) }, abortSignal: new AbortController().signal })
  return result ?? {}
}

const row = (namePattern: string, extra: Record<string, unknown> = {}) => ({
  _id: `id-${namePattern}`,
  namePattern,
  provider: null,
  inputCentsPer1M: 10,
  outputCentsPer1M: 20,
  effectiveFrom: new Date('2026-01-01'),
  _source: 'litellm',
  ...extra,
})

const find = (namePattern: string) => ModelPricing().findOne({ namePattern }).lean()

describe.skipIf(!reachable)('community details job', () => {
  beforeEach(async () => {
    await ModelPricing().deleteMany({})
    await ModelPricing().collection.insertMany([
      row('openai:gpt-4o-2024-08-06'),
      row('anthropic:claude-haiku-4-5', { toolCallingUpstream: false }),
      row('google:gemini-2.5-pro', { toolCallingOverride: false }),
      row('openai:not-in-the-list'),
    ] as never[])
    invalidateModelCapabilitiesCache()
  })

  afterEach(() => { vi.unstubAllGlobals() })

  afterAll(async () => {
    if (!reachable) return
    await ModelPricing().db.dropDatabase()
    await disconnectBiDB()
  })

  it('fills gaps, keeps the row and admin values first, and creates no row', async () => {
    // Read once so the cache holds the old answer.
    expect((await getModelCapabilities('openai:gpt-4o-2024-08-06')).toolCalling).toBeUndefined()

    serve(SAMPLE)
    const result = await runJob()
    expect(result.metrics).toMatchObject({ status: 'ok', changed: 3 })
    // The sample's two entries under a supplier we do not read.
    expect(logs.some(l => l.includes('2 skipped'))).toBe(true)

    // The cache was dropped, so a run sees the change at once.
    expect(await getModelCapabilities('openai:gpt-4o-2024-08-06')).toMatchObject({
      toolCalling: true, imageInput: true, maxInputTokens: 128000,
    })
    // The row's own source and an admin override still win.
    expect((await getModelCapabilities('anthropic:claude-haiku-4-5')).toolCalling).toBe(false)
    expect((await getModelCapabilities('google:gemini-2.5-pro')).toolCalling).toBe(false)

    expect(await ModelPricing().countDocuments({})).toBe(4)
    const saved = await find('openai:gpt-4o-2024-08-06')
    expect(saved).toMatchObject({
      toolCallingCommunity: true, reasoningCommunity: false, imageInputCommunity: true,
      maxInputTokensCommunity: 128000, inputCentsPer1M: 10, outputCentsPer1M: 20, _source: 'litellm',
    })
    expect(saved?.toolCallingUpstream).toBeUndefined()
    expect(await find('openai:not-in-the-list')).not.toHaveProperty('toolCallingCommunity')
  })

  it("survives the owner's next refresh", async () => {
    serve(SAMPLE)
    await runJob()
    await getMetricsRepository().refreshModelPricingFromUpstream({
      namePattern: 'openai:gpt-4o-2024-08-06',
      provider: null,
      inputCentsPer1M: 11,
      outputCentsPer1M: 22,
      _source: 'litellm',
      _authoritativeCapabilities: true,
    } as never)
    expect(await find('openai:gpt-4o-2024-08-06')).toMatchObject({
      inputCentsPer1M: 11, toolCallingCommunity: true, maxInputTokensCommunity: 128000,
    })
  })

  it('reports zero changes for the same list, and clears a model the list drops', async () => {
    serve(SAMPLE)
    await runJob()
    expect((await runJob()).metrics).toMatchObject({ status: 'ok', changed: 0 })

    // Both copies of gpt-4o go, so nothing is left to say about it.
    const p = JSON.parse(sampleWithout('openai', 'gpt-4o-2024-08-06')) as Record<string, { models: Record<string, unknown> }>
    delete p.openrouter!.models['openai/gpt-4o-2024-08-06']
    serve(JSON.stringify(p))
    expect((await runJob()).metrics).toMatchObject({ status: 'ok', changed: 1 })
    const cleared = await find('openai:gpt-4o-2024-08-06')
    for (const f of ['toolCallingCommunity', 'reasoningCommunity', 'imageInputCommunity', 'maxInputTokensCommunity']) {
      expect(cleared).not.toHaveProperty(f)
    }
    expect(cleared).toMatchObject({ inputCentsPer1M: 10, _source: 'litellm' })
  })

  it.each([
    ['not JSON', '<html>oops</html>', 'not valid JSON'],
    ['a wrong-typed value', JSON.stringify({ ...JSON.parse(SAMPLE), openai: { models: { m: { id: 'm', tool_call: 'yes' } } } }), 'invalid tool-calling value'],
  ])('fails on %s and changes nothing', async (_label, body, reason) => {
    serve(SAMPLE)
    await runJob()
    const before = await find('openai:gpt-4o-2024-08-06')
    serve(body)
    await expect(runJob()).rejects.toThrow(reason)
    expect(await find('openai:gpt-4o-2024-08-06')).toEqual(before)
  })
})
