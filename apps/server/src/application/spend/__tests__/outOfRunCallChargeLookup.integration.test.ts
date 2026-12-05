/**
 * Late charges for calls given up outside a run, against real Mongoose:
 * queued by `recordOutOfRunSpend` whatever its accounting did, added by the
 * lookup to the out-of-run ledger and the organization's spend once, in the
 * month the call started, through retries and interruptions. The lookup
 * queue's two target shapes, and the startup workspace backfill leaving an
 * organization's row alone.
 *
 * Mocked: the supplier's answer, and the BI seam's prices and run rollups
 * (no run is involved). Everything that stores the charge is real.
 *
 * Skips when Mongo isn't reachable on the dev port; CI runs it.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CallChargeAnswer } from '@server/infrastructure/llm/index.js'

const supplier = vi.hoisted(() => ({ answer: { state: 'charged', chargeCents: 130 } as CallChargeAnswer }))
vi.mock('@server/infrastructure/llm/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/infrastructure/llm/index.js')>()),
  lookUpCallCharge: vi.fn(async () => supplier.answer),
}))
const bi = vi.hoisted(() => ({ listModelPricing: vi.fn(), findRunMetrics: vi.fn() }))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({ listModelPricing: bi.listModelPricing, findRunMetrics: bi.findRunMetrics }),
}))

const URI = 'mongodb://localhost:27018/ottotester-out-of-run-late-charge-integration'

const { OrgUsage } = await import('@server/db/models/OrgUsage.js')
const { OutOfRunSpend } = await import('@server/db/models/OutOfRunSpend.js')
const { CallChargeLookupOutbox } = await import('@server/db/models/CallChargeLookupOutbox.js')
const { Workspace, MIGRATION_WORKSPACE_NAME } = await import('@server/db/models/Workspace.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { recordOutOfRunSpend } = await import('../recordOutOfRunSpend.js')
const { recomputeOrgPeriodUsage } = await import('../recomputeUsage.js')
const { callChargeLookupTransport } = await import('../callChargeLookup.js')
const { recordLateOutOfRunCharge } = await import('@server/domain/spend/outOfRunSpendRepository.js')
const { migrateDefaultWorkspace } = await import('@server/db/migrations/defaultWorkspace.js')

async function reachable(): Promise<boolean> {
  try {
    await mongoose.connect(URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    await mongoose.disconnect().catch(() => {})
    return false
  }
}
const suite = (await reachable()) ? describe : describe.skip

const ORG = 'org-oor'
const MODEL = 'ottocloud:test/late-charge-fixture'

/** A tracker holding one given-up call, started at `startedAt`. */
function trackerWithGivenUpCall(callId: string, startedAt: Date, answered = false) {
  const tracker = new TokenTracker()
  const sink = tracker.asUsageSink()
  if (answered) {
    sink.record({ usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110, inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, reportedCostCents: 20 }, agent: 'agent:scanner:call1', modelSpec: MODEL })
  }
  sink.recordAbandoned!({ callIds: [callId], agent: 'agent:scanner:call2', modelSpec: MODEL, startedAt, abandonedAt: new Date(startedAt.getTime() + 5_000) })
  return tracker
}

async function queueOne(callId: string, startedAt = new Date('2026-11-12T10:00:00Z')) {
  await recordOutOfRunSpend({ orgId: ORG, source: 'scanner', userId: 'user-7', tokenTracker: trackerWithGivenUpCall(callId, startedAt), log: () => {} })
  return CallChargeLookupOutbox.findOne({ callId }).lean()
}

suite('late charges for calls given up outside a run (real Mongoose)', () => {
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    await Promise.all([OrgUsage.deleteMany({}), OutOfRunSpend.deleteMany({}), CallChargeLookupOutbox.deleteMany({}), Workspace.deleteMany({})])
    await Promise.all([OutOfRunSpend.init(), CallChargeLookupOutbox.init()])
    bi.listModelPricing.mockReset().mockResolvedValue([])
    bi.findRunMetrics.mockReset().mockResolvedValue([])
    supplier.answer = { state: 'charged', chargeCents: 130 }
  })

  describe('queueing', () => {
    it('queues an organization lookup when the only call was given up, at the time it started', async () => {
      const startedAt = new Date('2026-11-12T10:00:00Z')
      const row = await queueOne('call-only', startedAt)
      expect(row).toMatchObject({ target: 'org', orgId: ORG, source: 'scanner', triggeredByUserId: 'user-7', calledAt: startedAt, modelSpec: MODEL })
      expect(row).not.toHaveProperty('runId')
      expect(row).not.toHaveProperty('workspaceId')
    })

    it('queues it beside answered calls, and when pricing or the spend write fails', async () => {
      await recordOutOfRunSpend({ orgId: ORG, source: 'scanner', tokenTracker: trackerWithGivenUpCall('call-mixed', new Date(), true), log: () => {} })
      bi.listModelPricing.mockRejectedValueOnce(new Error('pricing down'))
      await recordOutOfRunSpend({ orgId: ORG, source: 'scanner', tokenTracker: trackerWithGivenUpCall('call-pricing', new Date(), true), log: () => {} })
      const write = vi.spyOn(OrgUsage, 'updateOne').mockRejectedValueOnce(new Error('write failed'))
      await recordOutOfRunSpend({ orgId: ORG, source: 'scanner', tokenTracker: trackerWithGivenUpCall('call-write', new Date(), true), log: () => {} })
      // The spend write was attempted and failed.
      expect(write).toHaveBeenCalled()
      write.mockRestore()
      const ids = (await CallChargeLookupOutbox.find({ target: 'org' }).lean()).map(r => r.callId).sort()
      expect(ids).toEqual(['call-mixed', 'call-pricing', 'call-write'])
    })
  })

  describe('adding the charge', () => {
    it('writes one ledger row and one increment, by source and user, with no run counted', async () => {
      const row = await queueOne('call-add')
      expect(await callChargeLookupTransport.dispatch(row as never)).toEqual({ kind: 'sent' })
      const ledger = await OutOfRunSpend.find({ orgId: ORG }).lean()
      expect(ledger).toHaveLength(1)
      expect(ledger[0]).toMatchObject({ source: 'scanner', userId: 'user-7', costCents: 130, period: '2026-11', lateChargeCallId: 'call-add' })
      expect(ledger[0]!.byModel![MODEL]).toMatchObject({ costCents: 130, costSource: 'reported', totalTokens: 0 })
      const usage = await OrgUsage.findOne({ orgId: ORG, period: '2026-11' }).lean()
      expect(usage).toMatchObject({ agentCostCents: 130, bySource: { scanner: { costCents: 130 } }, byUser: { 'user-7': { costCents: 130 } } })
      expect(usage?.runCount ?? 0).toBe(0)
      // A recompute rebuilds the same totals from the ledger.
      await recomputeOrgPeriodUsage(ORG, '2026-11')
      expect(await OrgUsage.findOne({ orgId: ORG, period: '2026-11' }).lean()).toMatchObject({ agentCostCents: 130, bySource: { scanner: { costCents: 130 } } })
    })

    it('adds it once whether dispatched again, at the same time, or after an interruption', async () => {
      const expectOnce = async () => {
        expect(await OutOfRunSpend.countDocuments({ orgId: ORG })).toBe(1)
        expect((await OrgUsage.findOne({ orgId: ORG, period: '2026-11' }).lean())?.agentCostCents).toBe(130)
      }
      // Dispatched twice in a row: interrupted after the increment, before
      // the row was marked sent.
      let row = await queueOne('call-again')
      await callChargeLookupTransport.dispatch(row as never)
      await callChargeLookupTransport.dispatch(row as never)
      await expectOnce()

      // At the same time.
      await Promise.all([OutOfRunSpend.deleteMany({}), OrgUsage.deleteMany({})])
      row = await queueOne('call-together')
      await Promise.all([callChargeLookupTransport.dispatch(row as never), callChargeLookupTransport.dispatch(row as never)])
      await expectOnce()

      // Interrupted after the ledger append: the retry finds the row.
      await Promise.all([OutOfRunSpend.deleteMany({}), OrgUsage.deleteMany({})])
      row = await queueOne('call-appended')
      await recordLateOutOfRunCharge({ callId: 'call-appended', orgId: ORG, period: '2026-11', source: 'scanner', costCents: 130, timestamp: new Date() })
      await callChargeLookupTransport.dispatch(row as never)
      await expectOnce()

      // Interrupted after the claim: no second increment, and a recompute
      // restores the spend from the ledger.
      await Promise.all([OutOfRunSpend.deleteMany({}), OrgUsage.deleteMany({})])
      row = await queueOne('call-claimed')
      await CallChargeLookupOutbox.updateOne({ callId: 'call-claimed' }, { $set: { usageAddedAt: new Date(), chargeCents: 130 } })
      await callChargeLookupTransport.dispatch(row as never)
      expect(await OutOfRunSpend.countDocuments({ orgId: ORG })).toBe(1)
      expect((await OrgUsage.findOne({ orgId: ORG, period: '2026-11' }).lean())?.agentCostCents ?? 0).toBe(0)
      await recomputeOrgPeriodUsage(ORG, '2026-11')
      await expectOnce()
    })

    it('counts a call in the month it started, though it was given up and charged in the next', async () => {
      const row = await queueOne('call-month-end', new Date('2026-11-30T23:59:58Z'))
      await callChargeLookupTransport.dispatch(row as never)
      expect((await OutOfRunSpend.findOne({ lateChargeCallId: 'call-month-end' }).lean())?.period).toBe('2026-11')
      expect(await OrgUsage.findOne({ orgId: ORG, period: '2026-12' }).lean()).toBeNull()
    })
  })

  describe('the queue row', () => {
    const base = { transport: 'call-charge-lookup', orgId: ORG, agent: 'scanner', modelSpec: MODEL, payload: {} }

    it('takes exactly one complete target', async () => {
      const make = (fields: Record<string, unknown>, callId: string) => new CallChargeLookupOutbox({ ...base, callId, ...fields }).validate()
      await expect(make({ target: 'org', source: 'scanner', calledAt: new Date() }, 'v-org')).resolves.toBeUndefined()
      await expect(make({ workspaceId: 'ws-1', runId: 'run-1', runCompletedAt: new Date() }, 'v-run')).resolves.toBeUndefined()
      await expect(make({}, 'v-neither')).rejects.toThrow()
      await expect(make({ target: 'org', source: 'scanner', calledAt: new Date(), runId: 'run-1' }, 'v-both')).rejects.toThrow()
      await expect(make({ workspaceId: 'ws-1', runId: 'run-1', runCompletedAt: new Date(), source: 'scanner' }, 'v-both-run')).rejects.toThrow()
    })

    it('keeps an organization lookup out of the startup workspace backfill', async () => {
      await queueOne('call-no-workspace')
      await Workspace.create({ _id: 'ws-migration', orgId: ORG, name: MIGRATION_WORKSPACE_NAME })
      await migrateDefaultWorkspace()
      expect(await CallChargeLookupOutbox.findOne({ callId: 'call-no-workspace' }).lean()).not.toHaveProperty('workspaceId')
    })
  })
})
