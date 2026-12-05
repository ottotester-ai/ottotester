/**
 * A late charge lands once, on the run and on the organization's spend,
 * against REAL Mongoose.
 *
 * Real on both databases: the lookup queue and `OrgUsage` on the main one,
 * `RunMetrics` on the BI one. The cases that matter are the ones a mock
 * cannot reach: a retry reading a doc that already lists the call, two
 * charges racing for one doc, and a rewrite of the doc after a charge.
 *
 * Only the supplier is stubbed: `lookUpCallCharge` returns whatever the
 * test sets. Scores are stubbed as in the other materialization tests.
 */
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallChargeAnswer } from '@server/infrastructure/llm/index.js'

const supplier = vi.hoisted(() => ({ answer: { state: 'not_charged' } as CallChargeAnswer }))
vi.mock('@server/infrastructure/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/llm/index.js')>()),
  lookUpCallCharge: vi.fn(async () => supplier.answer),
}))
vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({ summary: { testCount: 0, tqi: 0, perDimension: {} } }),
}))

/** Outside `PROTECTED_DATABASES` on purpose, one per database. */
const MAIN_URI = 'mongodb://localhost:27018/ottotester-call-charge-lookup-integration'
const BI_URI = 'mongodb://localhost:27018/ottotester-call-charge-lookup-bi-integration'

const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
const { getModelPricingModel } = await import('@server/db/biModels/ModelPricing.js')
const { getRunMetricsModel } = await import('@server/db/biModels/RunMetrics.js')
const { OrgUsage } = await import('@server/db/models/OrgUsage.js')
const { CallChargeLookupOutbox } = await import('@server/db/models/CallChargeLookupOutbox.js')
const { materializeRunMetrics, addLateChargeToCostFields } = await import('@server/application/bi/materialization.js')
const { getMetricsRepository } = await import('@server/infrastructure/bi/index.js')
const { hardDeleteWorkspaceCascade } = await import('@server/domain/workspaces/workspaceRepository.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { queueCallChargeLookups, callChargeLookupTransport, CALL_CHARGE_LOOKUP_DEADLINE_MS } = await import('../callChargeLookup.js')

async function probe(): Promise<boolean> {
  process.env.MONGODB_BI_URI = BI_URI
  try {
    await mongoose.connect(MAIN_URI, { serverSelectionTimeoutMS: 1500 })
    await connectBiDB()
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    try { await disconnectBiDB() } catch { /* ignore */ }
    return false
  }
}
const reachable = await probe()
if (!reachable) console.warn('[callChargeLookup.integration] Mongo not reachable at 27018, skipping')

const MODEL = 'ottocloud:test/late-charge-fixture'
const RUN = 'run-late-charge'
const ORG = 'org-late-charge'
const USER = 'user-late-charge'
const COMPLETED = new Date('2026-11-03T12:00:00Z')
const PERIOD = '2026-11'

/** A run whose planner made one call through OttoCloud, which reported 10
 * cents, so its rows start out `reported`. */
function trackerWithOneReportedCall() {
  const tracker = new TokenTracker()
  tracker.recordCall(1, {
    promptTokens: 100, completionTokens: 10, totalTokens: 110, inputTokens: 100, outputTokens: 10,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, reportedCostCents: 10,
  }, { agent: 'planner', model: MODEL })
  return tracker
}

const materialize = (tracker = trackerWithOneReportedCall()) => materializeRunMetrics({
  runId: RUN,
  workspaceId: 'ws-late-charge',
  orgId: ORG,
  triggeredByUserId: USER,
  startedAt: new Date(COMPLETED.getTime() - 60_000),
  completedAt: COMPLETED,
  tokenTracker: tracker,
  log: () => {},
})

/** Queue one lookup and hand back its stored row, as the dispatcher would. */
async function queued(callId: string, agent = 'planner', modelSpec = MODEL) {
  await queueCallChargeLookups({
    runId: RUN, workspaceId: 'ws-late-charge', orgId: ORG, completedAt: COMPLETED, triggeredByUserId: USER,
    calls: [{ callId, agent, modelSpec, abandonedAt: new Date() }],
  })
  return (await CallChargeLookupOutbox.findOne({ callId }).lean().exec())!
}

const runMetrics = async () => (await getRunMetricsModel().findOne({ runId: RUN }).lean().exec())!
const spend = async () => OrgUsage.findOne({ orgId: ORG, period: PERIOD }).lean().exec()

describe.skipIf(!reachable)('an answer from OttoCloud that does not parse, in a run', () => {
  const env = ['MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD'] as const
  const saved: Record<string, string | undefined> = {}
  beforeEach(async () => {
    for (const k of env) saved[k] = process.env[k]
    process.env.MODEL_BASE_URL_OTTOCLOUD = 'http://gateway.test/v1'
    process.env.MODEL_API_KEY_OTTOCLOUD = 'occ-test-key'
    const { __resetModelClients } = await import('@server/infrastructure/llm/modelClients.js')
    __resetModelClients()
    await getRunMetricsModel().deleteMany({ runId: RUN })
    await CallChargeLookupOutbox.deleteMany({ runId: RUN })
  })
  afterEach(() => {
    for (const k of env) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
    vi.unstubAllGlobals()
  })

  it("adds the supplier's charge to the run's cost once, through the gate, and queues no lookup for it", async () => {
    // A 200 that the structured-output parser rejects, with the charge on
    // OttoCloud's header.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'gen-unparsed', object: 'chat.completion', created: 0, model: 'test/late-charge-fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: 'not json' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    }), { status: 200, headers: { 'content-type': 'application/json', 'X-OttoCloud-Charge-Cents': '7' } })))
    const { callLlm } = await import('@server/infrastructure/llm/index.js')
    const { z } = await import('zod')
    const tracker = new TokenTracker()
    await expect(callLlm({
      model: MODEL, systemPrompt: 's', userPrompt: 'u', agent: 'agent:planner', billing: { orgId: ORG },
      schema: z.object({ verdict: z.string() }), usageSink: tracker.asUsageSink(),
    })).rejects.toBeDefined()

    // Finalize, as the run does: the answered call is in the run's cost,
    // and nothing is left to look up, so it can't be added a second time.
    expect(await materialize(tracker)).toBe(7)
    expect(tracker.getAbandonedCalls()).toEqual([])
    expect(await queueCallChargeLookups({ runId: RUN, workspaceId: 'ws-late-charge', orgId: ORG, completedAt: COMPLETED, calls: tracker.getAbandonedCalls() })).toBe(0)
    expect((await runMetrics()).totalCostCents).toBe(7)
  })
})

describe.skipIf(!reachable)('a late charge from OttoCloud', () => {
  beforeEach(async () => {
    await getRunMetricsModel().deleteMany({ runId: RUN })
    await getModelPricingModel().deleteMany({ namePattern: MODEL })
    await OrgUsage.deleteMany({ orgId: ORG })
    await CallChargeLookupOutbox.deleteMany({ runId: RUN })
    supplier.answer = { state: 'not_charged' }
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (!reachable) return
    await getRunMetricsModel().deleteMany({ runId: RUN })
    await OrgUsage.deleteMany({ orgId: ORG })
    await CallChargeLookupOutbox.deleteMany({ runId: RUN })
    await mongoose.disconnect()
    await disconnectBiDB()
  })

  it('adds the charge to the run total, its agent and model rows, and the organization spend', async () => {
    expect(await materialize()).toBe(10)
    supplier.answer = { state: 'charged', chargeCents: 1.79 }

    const outcome = await callChargeLookupTransport.dispatch(await queued('call-1'))

    expect(outcome).toEqual({ kind: 'sent' })
    const doc = await runMetrics()
    // 1.79 rounds to 2, once, as a group's cost does.
    expect(doc.totalCostCents).toBe(12)
    expect(doc.byAgent.planner!.costCents).toBe(12)
    expect(doc.byModel[MODEL]!.costCents).toBe(12)
    // Its other call was reported, and so is the charge.
    expect(doc.byAgent.planner!.costSource).toBe('reported')
    expect(doc.byModel[MODEL]!.costSource).toBe('reported')
    expect(doc.lateCharges?.map((c) => c.callId)).toEqual(['call-1'])
    const usage = await spend()
    expect(usage?.agentCostCents).toBe(2)
    expect((usage as unknown as { byUser: Record<string, { costCents: number }> }).byUser[USER]!.costCents).toBe(2)
  })

  it('adds nothing a second time when the same lookup runs again', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 5 }
    const row = await queued('call-1')

    await callChargeLookupTransport.dispatch(row)
    await callChargeLookupTransport.dispatch(row)

    expect((await runMetrics()).totalCostCents).toBe(15)
    expect((await spend())?.agentCostCents).toBe(5)
  })

  it('keeps both of two charges for one run that land at the same moment', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 5 }
    const [a, b] = [await queued('call-a'), await queued('call-b')]

    await Promise.all([callChargeLookupTransport.dispatch(a), callChargeLookupTransport.dispatch(b)])

    const doc = await runMetrics()
    expect(doc.totalCostCents).toBe(20)
    expect(doc.lateCharges?.map((c) => c.callId).sort()).toEqual(['call-a', 'call-b'])
    expect((await spend())?.agentCostCents).toBe(10)
  })

  it('makes a new agent and model row, marked reported, for a pair with no other calls', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 3 }

    await callChargeLookupTransport.dispatch(await queued('call-1', 'healer', 'ottocloud:other/model'))

    const doc = await runMetrics()
    expect(doc.byAgent.healer).toMatchObject({ costCents: 3, costSource: 'reported', iters: 0, durationMs: 0 })
    expect(doc.byModel['ottocloud:other/model']).toMatchObject({ costCents: 3, costSource: 'reported' })
    expect(doc.runAgents).toContain('healer')
    expect(doc.modelSpecs).toContain('ottocloud:other/model')
    expect(doc.totalCostCents).toBe(13)
  })

  it('still counts the charge after the run record is written again', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 5 }
    await callChargeLookupTransport.dispatch(await queued('call-1'))

    // The same run written again, from the same calls.
    expect(await materialize()).toBe(15)

    const doc = await runMetrics()
    expect(doc.totalCostCents).toBe(15)
    expect(doc.byAgent.planner!.costCents).toBe(15)
    expect(doc.byModel[MODEL]!.costCents).toBe(15)
    expect(doc.lateCharges).toHaveLength(1)
  })

  it('leaves the stored record alone when a rewrite cannot read its stored charges', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 5 }
    await callChargeLookupTransport.dispatch(await queued('call-1'))
    vi.spyOn(getRunMetricsModel(), 'findOne').mockImplementationOnce(() => { throw new Error('read failed') })

    // The write is refused, so the figure handed back is the calls alone.
    expect(await materialize()).toBe(10)

    const doc = await runMetrics()
    expect(doc.totalCostCents).toBe(15)
    expect(doc.byAgent.planner!.costCents).toBe(15)
    expect(doc.lateCharges).toHaveLength(1)
  })

  it('keeps a charge that lands while the record is being written again', async () => {
    await materialize()
    supplier.answer = { state: 'charged', chargeCents: 5 }
    await callChargeLookupTransport.dispatch(await queued('call-1'))
    // A second charge lands after the rewrite has read the record and
    // before it writes.
    const RunMetrics = getRunMetricsModel()
    const realUpdateOne = RunMetrics.updateOne.bind(RunMetrics)
    const late = { callId: 'call-2', agent: 'planner', modelSpec: MODEL, chargeCents: 3, chargedAt: new Date() }
    vi.spyOn(RunMetrics, 'updateOne').mockImplementationOnce(((...args: Parameters<typeof realUpdateOne>) => (async () => {
      expect(await getMetricsRepository().addRunMetricsLateCharge(RUN, late, (d) => addLateChargeToCostFields(d, late))).toBe('added')
      return realUpdateOne(...args)
    })()) as unknown as typeof RunMetrics.updateOne)

    expect(await materialize()).toBe(18)

    const doc = await runMetrics()
    expect(doc.totalCostCents).toBe(18)
    expect(doc.byAgent.planner!.costCents).toBe(18)
    expect(doc.byModel[MODEL]!.costCents).toBe(18)
    expect(doc.lateCharges?.map((c) => c.callId).sort()).toEqual(['call-1', 'call-2'])
  })

  it('removes queued lookups when their workspace is deleted', async () => {
    await queued('call-1')

    await hardDeleteWorkspaceCascade('ws-late-charge')

    expect(await CallChargeLookupOutbox.countDocuments({ callId: 'call-1' })).toBe(0)
  })

  it('adds nothing when the supplier says the call was not charged', async () => {
    await materialize()
    supplier.answer = { state: 'not_charged' }

    expect(await callChargeLookupTransport.dispatch(await queued('call-1'))).toEqual({ kind: 'sent' })

    expect((await runMetrics()).totalCostCents).toBe(10)
    expect(await spend()).toBeNull()
  })

  it('asks again later about a call that is not final, and stops after 30 minutes', async () => {
    await materialize()
    supplier.answer = { state: 'pending' }
    const row = await queued('call-1')

    expect((await callChargeLookupTransport.dispatch(row)).kind).toBe('deferred')

    const stale = { ...row, createdAt: new Date(Date.now() - CALL_CHARGE_LOOKUP_DEADLINE_MS - 1_000) }
    const outcome = await callChargeLookupTransport.dispatch(stale)
    expect(outcome).toMatchObject({ kind: 'dead', reason: expect.stringMatching(/^charge unknown/) })
    expect((await runMetrics()).totalCostCents).toBe(10)
  })

  it('still adds the spend for a run whose record was never written', async () => {
    supplier.answer = { state: 'charged', chargeCents: 4 }

    expect(await callChargeLookupTransport.dispatch(await queued('call-1'))).toEqual({ kind: 'sent' })

    expect(await getRunMetricsModel().findOne({ runId: RUN }).lean().exec()).toBeNull()
    const usage = await spend()
    expect(usage?.agentCostCents).toBe(4)
    expect((usage as unknown as { byUser: Record<string, { costCents: number }> }).byUser[USER]!.costCents).toBe(4)
  })

  it('queues a call id once', async () => {
    const call = { callId: 'call-1', agent: 'planner', modelSpec: MODEL, abandonedAt: new Date() }
    const input = { runId: RUN, workspaceId: 'ws-late-charge', orgId: ORG, completedAt: COMPLETED, calls: [call] }

    expect(await queueCallChargeLookups(input)).toBe(1)
    expect(await queueCallChargeLookups(input)).toBe(0)
    expect(await CallChargeLookupOutbox.countDocuments({ callId: 'call-1' })).toBe(1)
  })
})

