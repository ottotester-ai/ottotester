/**
 * Real-Mongoose integration test for the `OutOfRunSpend` spend-event
 * ledger repository.
 *
 * **Why real Mongoose.** The load-bearing property is the recompute's
 * read path: `sumOutOfRunByPeriod` runs a `$match` + `$group`
 * aggregation over append-only rows and must return the correct
 * per-source breakdown, combined total, AND the `hasRows` flag that
 * distinguishes a real "no out-of-run spend" period from a pre-ledger
 * period. A mocked model can't verify Mongo's aggregation semantics —
 * only a live database can. So this runs against real Mongo.
 *
 * **Skip-when-unreachable.** Probe Mongo at the conventional dev port
 * `27018` at file load; skip the suite if it isn't open. Mirrors
 * `orgUsageBySource.integration.test.ts`.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { OutOfRunSpend } from '@server/db/models/OutOfRunSpend.js'
import * as outOfRunSpendRepo from '../outOfRunSpendRepository.js'

const TEST_DB = 'ottotester-outofrunspend-integration'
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

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[outOfRunSpend.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('OutOfRunSpend ledger (real Mongoose)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await OutOfRunSpend.init()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await OutOfRunSpend.deleteMany({})
  })

  it('appends a row per event and groups the period by source', async () => {
    const ts = new Date(Date.UTC(2026, 4, 10))
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-1',
      period: '2026-05',
      source: 'scanner',
      costCents: 80,
      timestamp: ts,
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-1',
      period: '2026-05',
      source: 'scanner',
      costCents: 20,
      timestamp: ts,
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-1',
      period: '2026-05',
      source: 'proposer',
      costCents: 40,
      timestamp: ts,
    })

    // Three append-only rows landed.
    expect(await OutOfRunSpend.countDocuments({ orgId: 'org-1', period: '2026-05' })).toBe(3)

    const rollup = await outOfRunSpendRepo.sumOutOfRunByPeriod('org-1', '2026-05')
    expect(rollup.hasRows).toBe(true)
    expect(rollup.totalCostCents).toBe(140) // 80 + 20 + 40
    expect(rollup.bySource).toEqual({
      scanner: { costCents: 100 }, // 80 + 20
      proposer: { costCents: 40 },
    })
  })

  it('scopes the rollup to the org and period', async () => {
    const ts = new Date(Date.UTC(2026, 4, 10))
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-1',
      period: '2026-05',
      source: 'scanner',
      costCents: 100,
      timestamp: ts,
    })
    // Different org, same period — must not leak in.
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-2',
      period: '2026-05',
      source: 'scanner',
      costCents: 999,
      timestamp: ts,
    })
    // Same org, different period — must not leak in.
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-1',
      period: '2026-04',
      source: 'scanner',
      costCents: 555,
      timestamp: new Date(Date.UTC(2026, 3, 10)),
    })

    const rollup = await outOfRunSpendRepo.sumOutOfRunByPeriod('org-1', '2026-05')
    expect(rollup.totalCostCents).toBe(100)
    expect(rollup.bySource).toEqual({ scanner: { costCents: 100 } })
  })

  it('returns hasRows=false for a period with no ledger rows (the pre-ledger signal)', async () => {
    const rollup = await outOfRunSpendRepo.sumOutOfRunByPeriod('org-nobody', '2026-05')
    expect(rollup).toEqual({ totalCostCents: 0, bySource: {}, byUser: {}, hasRows: false })
  })

  it('rejects an unsafe source key on write', async () => {
    await expect(
      outOfRunSpendRepo.recordOutOfRunSpend({
        orgId: 'org-x',
        period: '2026-05',
        source: 'bad.key', // a `.` would become an invalid Mongo field name
        costCents: 10,
        timestamp: new Date(),
      }),
    ).rejects.toThrow(/unsafe source key/)
    // Nothing was written.
    expect(await OutOfRunSpend.countDocuments({ orgId: 'org-x' })).toBe(0)
  })

  it('rejects a non-positive costCents at the schema level', async () => {
    await expect(
      outOfRunSpendRepo.recordOutOfRunSpend({
        orgId: 'org-x',
        period: '2026-05',
        source: 'scanner',
        costCents: 0,
        timestamp: new Date(),
      }),
    ).rejects.toThrow()
    expect(await OutOfRunSpend.countDocuments({ orgId: 'org-x' })).toBe(0)
  })

  it('skips an unsafe source row when rolling up, without bricking recompute', async () => {
    const ts = new Date(Date.UTC(2026, 4, 10))
    // A good row through the repo.
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-y',
      period: '2026-05',
      source: 'scanner',
      costCents: 100,
      timestamp: ts,
    })
    // A corrupt/legacy row inserted directly, bypassing the write guard.
    await OutOfRunSpend.create({
      orgId: 'org-y',
      period: '2026-05',
      source: 'legacy.bad',
      costCents: 999,
      timestamp: ts,
    })

    const rollup = await outOfRunSpendRepo.sumOutOfRunByPeriod('org-y', '2026-05')
    // The unsafe key is dropped; only the safe source survives.
    expect(rollup.bySource).toEqual({ scanner: { costCents: 100 } })
    expect(rollup.totalCostCents).toBe(100)
    expect(rollup.hasRows).toBe(true)
  })

  it('groups the period by userId too, coercing a row with no user to system', async () => {
    const ts = new Date(Date.UTC(2026, 4, 10))
    // Two distinct users plus one row with no user (e.g. the proposer
    // boot-backfill), across two sources.
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-u', period: '2026-05', source: 'scanner', costCents: 80, timestamp: ts, userId: 'userA',
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-u', period: '2026-05', source: 'proposer', costCents: 30, timestamp: ts, userId: 'userA',
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-u', period: '2026-05', source: 'scanner', costCents: 50, timestamp: ts, userId: 'userB',
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-u', period: '2026-05', source: 'proposer', costCents: 20, timestamp: ts, // no userId
    })

    const rollup = await outOfRunSpendRepo.sumOutOfRunByPeriod('org-u', '2026-05')

    // byUser sums the SAME rows grouped by user, with the no-user row under
    // the reserved `system` bucket (never dropped).
    expect(rollup.byUser).toEqual({
      userA: { costCents: 110 }, // 80 + 30
      userB: { costCents: 50 },
      system: { costCents: 20 },
    })
    // bySource is unchanged by the composite grouping.
    expect(rollup.bySource).toEqual({
      scanner: { costCents: 130 }, // 80 + 50
      proposer: { costCents: 50 }, // 30 + 20
    })
    // Both projections reconcile to the same total.
    expect(rollup.totalCostCents).toBe(180)
    const byUserSum = Object.values(rollup.byUser).reduce((s, e) => s + e.costCents, 0)
    const bySourceSum = Object.values(rollup.bySource).reduce((s, e) => s + e.costCents, 0)
    expect(byUserSum).toBe(180)
    expect(bySourceSum).toBe(180)
  })

  it('persists an optional userId only when provided', async () => {
    const ts = new Date(Date.UTC(2026, 4, 10))
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-3',
      period: '2026-05',
      source: 'scanner',
      costCents: 10,
      timestamp: ts,
      userId: 'user-9',
    })
    await outOfRunSpendRepo.recordOutOfRunSpend({
      orgId: 'org-3',
      period: '2026-05',
      source: 'scanner',
      costCents: 10,
      timestamp: ts,
    })

    const withUser = await OutOfRunSpend.findOne({ orgId: 'org-3', userId: 'user-9' }).lean<{
      userId?: string
    }>()
    expect(withUser!.userId).toBe('user-9')
    const withoutUser = await OutOfRunSpend.findOne({
      orgId: 'org-3',
      userId: { $exists: false },
    }).lean<{ userId?: string }>()
    expect(withoutUser).not.toBeNull()
  })
})
