/**
 * The cost `materializeRunMetrics` hands back is the cost it saved (ADR
 * 0039), against REAL Mongoose.
 *
 * A finished run's cost is saved once, on its `RunMetrics`, and every other
 * reader (the customer's credits line, the in-memory progress, billing's
 * fallback) takes the figure this function returns. If the two ever came
 * apart, the run log would show one number and the bill another, which is
 * the failure the ADR exists to end. A mocked repository cannot catch that,
 * because the saved figure is whatever the real write and read return.
 *
 * The main-database reads (`TestRun`, `RunExecutionSummary`) are stubbed:
 * they supply test outcomes and dedup counters, not cost.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

/** Lets one test make the test-results read fail. */
const reads = vi.hoisted(() => ({ failTestResults: false }))

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({
      lean: () => ({
        exec: async () => {
          if (reads.failTestResults) throw new Error('test results unavailable')
          return null
        },
      }),
    }),
  },
}))
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: { findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }) },
}))
vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({ summary: { testCount: 0, tqi: 0, perDimension: {} } }),
}))

/** Per-file isolated DB on the test Mongo (27018), matching the other
 * `*.integration.test.ts` files. Outside `PROTECTED_DATABASES` on purpose. */
const TEST_DB = 'ottotester-materialization-saved-cost-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getRunMetricsModel } = await import('@server/db/biModels/RunMetrics.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { materializeRunMetrics } = await import('../materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)
if (!mongoReachable) {
  console.warn(`[materializationSavedCost.integration] BI Mongo not reachable at ${TEST_BI_URI} — skipping`)
}

const MODEL = 'openrouter:test/saved-cost-fixture'
const RUN_IDS = ['run-saved-cost-1', 'run-saved-cost-2']

/** Scoped cleanup: `connectBiDB()` caches its connection, so a sibling file
 * in the same worker can share this database. Delete only what we own. */
async function clearOwnRows(): Promise<void> {
  await getModelPricingModel().deleteMany({ namePattern: MODEL })
  await getRunMetricsModel().deleteMany({ runId: { $in: RUN_IDS } })
}

/** A tracker holding one call that read 800k of its 1M prompt tokens from
 * the cache. At 300¢ per million input: 200k fresh is 60¢, 800k cached at
 * a tenth of that is 24¢, so 84¢. Charged at full rate it would be 300¢. */
function cachedRunTracker() {
  const tracker = new TokenTracker()
  tracker.record(
    1,
    {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      total_tokens: 1_000_000,
      prompt_tokens_details: { cached_tokens: 800_000 },
    },
    { agent: 'planner', model: MODEL },
  )
  return tracker
}

const inputs = (runId: string, tokenTracker: InstanceType<typeof TokenTracker>) => ({
  runId,
  workspaceId: 'ws-saved-cost',
  orgId: 'org-saved-cost',
  startedAt: new Date(0),
  completedAt: new Date(1_000),
  tokenTracker,
  log: () => {},
})

describe.skipIf(!mongoReachable)('materializeRunMetrics returns the cost it saved', () => {
  beforeEach(async () => {
    await clearOwnRows()
    await getModelPricingModel().create({
      _id: 'saved-cost-fixture',
      namePattern: MODEL,
      provider: null,
      inputCentsPer1M: 300,
      outputCentsPer1M: 1500,
      effectiveFrom: new Date(0),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    reads.failTestResults = false
  })

  afterAll(async () => {
    if (!mongoReachable) return
    await clearOwnRows()
    await disconnectBiDB()
  })

  it("saves the run's trace id and tracing tool, and reads them back", async () => {
    // Real Mongoose: its strict mode drops a field the schema does not
    // list, silently, so only a real write proves `traceTool` lands.
    await materializeRunMetrics({
      ...inputs(RUN_IDS[1]!, cachedRunTracker()),
      phoenixTraceId: '0af7651916cd43dd8448eb211c80319c',
      traceTool: 'langfuse',
    })
    const saved = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[1]!)
    expect(saved?.phoenixTraceId).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(saved?.traceTool).toBe('langfuse')
    const [listed] = await getMetricsRepository().findRunMetrics({ runIds: [RUN_IDS[1]!] })
    expect(listed?.traceTool).toBe('langfuse')
  })

  it("saves every call, answered with our counts and ids, given up on with none, and reads them back", async () => {
    // Real Mongoose again: `calls` must be on the schema, or strict mode
    // drops it on the write without a word.
    const tracker = new TokenTracker()
    tracker.recordCall(
      1,
      { promptTokens: 1000, completionTokens: 20, totalTokens: 1020, inputTokens: 1000, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0, reasoningTokens: 5, reportedCostCents: 0.31 },
      { agent: 'healer', model: MODEL, callId: 'ours-1', supplierCallId: 'gen-1' },
    )
    tracker.asUsageSink().recordAbandoned?.({ callIds: ['ours-2'], agent: 'agent:healer', modelSpec: MODEL, abandonedAt: new Date() })

    await materializeRunMetrics(inputs(RUN_IDS[1]!, tracker))

    const saved = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[1]!)
    expect(saved?.calls).toEqual([
      {
        agent: 'healer', modelSpec: MODEL, at: expect.any(Date), callId: 'ours-1', supplierCallId: 'gen-1',
        counts: { input: 1000, output: 20, cacheRead: 900, cacheWrite: 0, reasoning: 5 }, reportedCostCents: 0.31,
      },
      { agent: 'healer', modelSpec: MODEL, at: expect.any(Date), callId: 'ours-2', gaveUp: true },
    ])
  })

  it("saves a replay's heal calls, and an empty list for a replay that made none", async () => {
    // A replay goes through the same finalize as a generation run; the
    // healer's calls land on the run's tracker like any agent's.
    const healed = new TokenTracker()
    healed.recordCall(
      1,
      { promptTokens: 5000, completionTokens: 300, totalTokens: 5300, inputTokens: 5000, outputTokens: 300, cacheReadTokens: 4000, cacheWriteTokens: 600, reasoningTokens: 0 },
      { agent: 'healer', model: MODEL, callId: 'heal-1' },
    )
    await materializeRunMetrics({ ...inputs(RUN_IDS[0]!, healed), runType: 'replay' })
    const replay = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[0]!)
    expect(replay?.runType).toBe('replay')
    expect(replay?.calls).toEqual([expect.objectContaining({ agent: 'healer', callId: 'heal-1', counts: expect.objectContaining({ input: 5000, cacheWrite: 600 }) })])

    // Every test passed, so nothing called a model: saved as empty, which
    // the check tells apart from a run saved before calls were kept.
    await materializeRunMetrics({ ...inputs(RUN_IDS[1]!, new TokenTracker()), runType: 'replay' })
    expect((await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[1]!))?.calls).toEqual([])
  })

  it('returns exactly the total on the saved RunMetrics, priced at the cache rate', async () => {
    const returned = await materializeRunMetrics(inputs(RUN_IDS[0]!, cachedRunTracker()))
    const saved = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[0]!)
    expect(saved?.totalCostCents).toBe(84)
    expect(returned).toBe(saved?.totalCostCents)
  })

  it("agrees with the tracker's own summary for the same run", async () => {
    // Out-of-run spend and the in-progress figure come from the tracker.
    // One calculation means the same calls cost the same there too.
    const tracker = cachedRunTracker()
    const returned = await materializeRunMetrics(inputs(RUN_IDS[0]!, tracker))
    const pricing = await getMetricsRepository().listModelPricing()
    expect(tracker.summarize(pricing).totalCostCents).toBe(returned)
  })

  it('rounds a model used by two agents the same way in both summaries', async () => {
    // Each agent's 2,000 tokens cost 0.6¢ and round to 1¢, so 2¢ in all.
    // Pricing the model as one lump would give 1.2¢, rounded to 1¢. One of
    // the second agent's calls reported a cost and the other did not, so
    // that agent is priced from the rate card, not from half a real figure.
    const tracker = new TokenTracker()
    const usage = (promptTokens: number, reportedCostCents?: number) => ({
      promptTokens, completionTokens: 0, totalTokens: promptTokens,
      inputTokens: promptTokens, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      ...(reportedCostCents !== undefined ? { reportedCostCents } : {}),
    })
    tracker.recordCall(1, usage(2_000), { agent: 'planner', model: MODEL })
    tracker.recordCall(2, usage(1_000), { agent: 'generator', model: MODEL })
    tracker.recordCall(3, usage(1_000, 0.5), { agent: 'generator', model: MODEL })
    const returned = await materializeRunMetrics(inputs(RUN_IDS[0]!, tracker))
    const saved = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[0]!)
    const pricing = await getMetricsRepository().listModelPricing()
    expect(saved?.totalCostCents).toBe(2)
    expect(returned).toBe(2)
    expect(tracker.summarize(pricing).totalCostCents).toBe(2)
  })

  it('still saves and returns the cost when the test results cannot be read', async () => {
    // Test results are not cost. Their read used to sit before pricing, and
    // its failure took the whole record with it.
    reads.failTestResults = true
    const returned = await materializeRunMetrics(inputs(RUN_IDS[1]!, cachedRunTracker()))
    const saved = await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[1]!)
    expect(returned).toBe(84)
    expect(saved?.totalCostCents).toBe(84)
  })

  it('still returns the computed cost when the save fails', async () => {
    // Billing falls back to this figure when it cannot read the record
    // back, so a failed write must not take the number with it.
    vi.spyOn(getMetricsRepository(), 'writeRunMetrics').mockRejectedValueOnce(new Error('write failed'))
    const returned = await materializeRunMetrics(inputs(RUN_IDS[1]!, cachedRunTracker()))
    expect(returned).toBe(84)
    expect(await getMetricsRepository().findRunMetricsByRunId(RUN_IDS[1]!)).toBeNull()
  })
})
