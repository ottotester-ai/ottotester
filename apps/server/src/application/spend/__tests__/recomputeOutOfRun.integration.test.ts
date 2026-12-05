/**
 * Real-Mongoose end-to-end test for the out-of-run recompute fix —
 * the acceptance-criteria ordering test.
 *
 * The bug: `recomputeOrgPeriodUsage` rebuilt `agentCostCents` from
 * `RunMetrics` (in-run only) and clobbered *out* the out-of-run portion
 * of the total, leaving `OrgUsage.bySource` stale. The fix gives
 * out-of-run spend a durable ledger (`OutOfRunSpend`) and folds it back
 * in. This test exercises the WHOLE chain against real Mongo:
 *
 *   accrue out-of-run spend (real `recordOutOfRunSpend`) → the ledger
 *   row AND the `OrgUsage` cache both land → recompute (real
 *   `recomputeOrgPeriodUsage`) → the combined total and `bySource`
 *   survive and reconcile.
 *
 * **What is mocked and why.** ONLY the BI seam
 * (`infrastructure/bi/index.js`) is mocked — it supplies the model
 * pricing catalog (`listModelPricing`, so `recordOutOfRunSpend`
 * computes a known cost) and the in-run rollups (`findRunMetrics`, the
 * `RunMetrics` half the recompute reads, which lives on the BI
 * connection and is NOT what the fix changes). Everything the fix actually
 * touches — the `OutOfRunSpend` ledger repo, the `OrgUsage` repo, the
 * accrual path, the recompute fold — runs against real Mongoose.
 *
 * **Skip-when-unreachable.** Probe Mongo at dev port `27018` at load;
 * skip if it isn't open. Mirrors `orgUsageBySource.integration.test.ts`.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

// ── BI seam mock (pricing + in-run rollups) ────────────────────────────
const biState = vi.hoisted(() => ({
  listModelPricing: vi.fn(),
  findRunMetrics: vi.fn(),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    listModelPricing: biState.listModelPricing,
    findRunMetrics: biState.findRunMetrics,
  }),
}))

import { OrgUsage } from '@server/db/models/OrgUsage.js'
import { OutOfRunSpend } from '@server/db/models/OutOfRunSpend.js'
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import { recordOutOfRunSpend } from '../recordOutOfRunSpend.js'
import { recomputeOrgPeriodUsage } from '../recomputeUsage.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'

const TEST_DB = 'ottotester-recompute-outofrun-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

/** Haiku pricing row: 100¢/M input, 500¢/M output — the same helper
 * shape `recordOutOfRunSpend.test.ts` uses. */
function pricingRow(): IModelPricing {
  return {
    _id: 'test',
    namePattern: 'anthropic:claude-haiku-4-5',
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 500,
    effectiveFrom: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as IModelPricing
}

/** A tracker carrying a known priced spend of `cents`¢. 1M input tokens
 * @100¢/M = 100¢; scale completion tokens for the remainder @500¢/M. */
function trackerFor(cents: number): TokenTracker {
  const t = new TokenTracker()
  const completion = ((cents - 100) / 500) * 1_000_000
  t.record(
    1,
    { prompt_tokens: 1_000_000, completion_tokens: completion, total_tokens: 1_000_000 + completion },
    { agent: 'agent:scanner:call1', model: 'anthropic:claude-haiku-4-5' },
  )
  return t
}

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[recomputeOutOfRun.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('recompute preserves out-of-run spend (real Mongoose)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await OrgUsage.init()
    await OutOfRunSpend.init()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await OrgUsage.deleteMany({})
    await OutOfRunSpend.deleteMany({})
    biState.listModelPricing.mockReset()
    biState.listModelPricing.mockResolvedValue([pricingRow()])
    biState.findRunMetrics.mockReset()
    biState.findRunMetrics.mockResolvedValue([])
  })

  it('accrual writes BOTH a ledger row and the OrgUsage cache; recompute keeps the total + bySource', async () => {
    const ts = new Date(Date.UTC(2026, 4, 15)) // 2026-05

    // Accrue two out-of-run events across two sources: 200¢ scanner + 100¢ proposer.
    await recordOutOfRunSpend({ orgId: 'org-1', source: 'scanner', tokenTracker: trackerFor(200), timestamp: ts, log: () => {} })
    await recordOutOfRunSpend({ orgId: 'org-1', source: 'proposer', tokenTracker: trackerFor(100), timestamp: ts, log: () => {} })

    // The durable ledger got a row per event.
    expect(await OutOfRunSpend.countDocuments({ orgId: 'org-1', period: '2026-05' })).toBe(2)
    // The cache reflects the out-of-run spend before any recompute.
    const before = await orgUsageRepo.findByOrgPeriod('org-1', '2026-05')
    expect(before!.agentCostCents).toBe(300)
    expect(before!.bySource).toEqual({ scanner: { costCents: 200 }, proposer: { costCents: 100 } })

    // Now some in-run spend exists too (1000¢ over one discovery run).
    biState.findRunMetrics.mockResolvedValue([{ totalCostCents: 1000, runType: 'discovery' }])

    const result = await recomputeOrgPeriodUsage('org-1', '2026-05')

    // The combined total survives: in-run 1000 + out-of-run 300.
    expect(result.agentCostCents).toBe(1300)
    expect(result.outOfRunCostCents).toBe(300)
    expect(result.runCount).toBe(1)

    const after = await orgUsageRepo.findByOrgPeriod('org-1', '2026-05')
    expect(after!.agentCostCents).toBe(1300)
    // bySource rebuilt from the ledger, still reconciling to the out-of-run total.
    expect(after!.bySource).toEqual({ scanner: { costCents: 200 }, proposer: { costCents: 100 } })
    // Invariant: total = in-run + Σ bySource.
    const bySourceSum = Object.values(after!.bySource!).reduce((s, e) => s + e.costCents, 0)
    expect(after!.agentCostCents).toBe(1000 + bySourceSum)
  })

  it('recompute drops a stale bySource key not present in the ledger', async () => {
    // The cache carries a ghost source the ledger has no rows for.
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 300,
      bySource: { scanner: { costCents: 200 }, ghost: { costCents: 100 } },
    })
    // The ledger only has scanner spend (200¢).
    await recordOutOfRunSpend({ orgId: 'org-2', source: 'scanner', tokenTracker: trackerFor(200), timestamp: new Date(Date.UTC(2026, 4, 2)), log: () => {} })

    // No in-run spend.
    biState.findRunMetrics.mockResolvedValue([])

    await recomputeOrgPeriodUsage('org-2', '2026-05')

    const after = await orgUsageRepo.findByOrgPeriod('org-2', '2026-05')
    // ghost is gone; only the ledger-backed scanner key remains.
    expect(after!.bySource).toEqual({ scanner: { costCents: 200 } })
    expect(after!.agentCostCents).toBe(200)
  })

  it('rebuilds byUser = RunMetrics-by-user + OutOfRunSpend-by-user, coercing unattributed to system', async () => {
    const ts = new Date(Date.UTC(2026, 4, 15)) // 2026-05

    // Out-of-run spend, attributed: userA scanner 200¢, userB proposer
    // 100¢, plus one no-user scanner 50¢ (e.g. the proposer boot-backfill).
    await recordOutOfRunSpend({ orgId: 'org-ac7', source: 'scanner', tokenTracker: trackerFor(200), timestamp: ts, userId: 'userA', log: () => {} })
    await recordOutOfRunSpend({ orgId: 'org-ac7', source: 'proposer', tokenTracker: trackerFor(100), timestamp: ts, userId: 'userB', log: () => {} })
    await recordOutOfRunSpend({ orgId: 'org-ac7', source: 'scanner', tokenTracker: trackerFor(50), timestamp: ts, log: () => {} })

    // In-run spend from RunMetrics (the BI source is mocked): userA a
    // discovery run 1000¢, userB a replay run 500¢, and one automated run
    // (no triggeredByUserId) 300¢.
    biState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 1000, runType: 'discovery', triggeredByUserId: 'userA' },
      { totalCostCents: 500, runType: 'replay', triggeredByUserId: 'userB' },
      { totalCostCents: 300, runType: 'discovery' }, // automated → system
    ])

    await recomputeOrgPeriodUsage('org-ac7', '2026-05')

    // Build the AC7 expectation INDEPENDENTLY of the code under test:
    // group RunMetrics by triggeredByUserId + OutOfRunSpend by userId, each
    // coercing an absent id to `system`.
    const expected: Record<string, number> = {}
    const add = (id: string | undefined, cents: number) => {
      const key = id && id.length > 0 ? id : 'system'
      expected[key] = (expected[key] ?? 0) + cents
    }
    add('userA', 1000)
    add('userB', 500)
    add(undefined, 300)
    for (const r of await OutOfRunSpend.find({ orgId: 'org-ac7', period: '2026-05' }).lean<
      { userId?: string; costCents: number }[]
    >()) {
      add(r.userId, r.costCents)
    }

    const after = await orgUsageRepo.findByOrgPeriod('org-ac7', '2026-05')
    const actual: Record<string, number> = {}
    for (const [k, v] of Object.entries(after!.byUser!)) actual[k] = v.costCents

    expect(actual).toEqual(expected)
    // Concretely: userA 1000+200=1200, userB 500+100=600, system =
    // in-run automated 300 + out-of-run no-user 50 = 350.
    expect(actual).toEqual({ userA: 1200, userB: 600, system: 350 })
    // The per-user total reconciles to the combined agentCostCents (all
    // spend here is user-attributable, in-run + out-of-run).
    const byUserSum = Object.values(actual).reduce((s, c) => s + c, 0)
    expect(after!.agentCostCents).toBe(byUserSum)
  })

  it('does NOT regress a pre-ledger period (no ledger rows → preserve existing bySource)', async () => {
    // Simulate a historical period accrued BEFORE the ledger shipped:
    // agentCostCents 500 = in-run 200 + out-of-run 300, with the
    // out-of-run portion only in bySource. No ledger rows exist.
    await orgUsageRepo.incrementUsage('org-3', '2026-01', {
      agentCostCents: 500,
      runCount: 1,
      authoringRunCount: 1,
      bySource: { scanner: { costCents: 300 } },
    })
    expect(await OutOfRunSpend.countDocuments({ orgId: 'org-3', period: '2026-01' })).toBe(0)

    // Recompute finds the in-run 200¢ from RunMetrics.
    biState.findRunMetrics.mockResolvedValue([{ totalCostCents: 200, runType: 'discovery' }])

    const result = await recomputeOrgPeriodUsage('org-3', '2026-01')

    // The historical total is NOT regressed: in-run 200 + preserved out-of-run 300.
    expect(result.agentCostCents).toBe(500)
    expect(result.outOfRunCostCents).toBe(300)
    const after = await orgUsageRepo.findByOrgPeriod('org-3', '2026-01')
    expect(after!.agentCostCents).toBe(500)
    expect(after!.bySource).toEqual({ scanner: { costCents: 300 } })
  })
})
