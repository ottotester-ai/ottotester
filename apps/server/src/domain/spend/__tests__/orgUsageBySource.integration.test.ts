/**
 * Real-Mongoose integration test for the `OrgUsage.bySource` breakdown.
 *
 * **Why real Mongoose.** The load-bearing property is that a DOTTED
 * `$inc` path — `bySource.scanner.costCents` — materializes the nested
 * object against a `Schema.Types.Mixed` field, ADDS additively across
 * increments, and leaves the field ABSENT until the first out-of-run
 * increment (the additive / no-migration guarantee). A mocked model
 * would happily "pass" while production drifts — Mongoose's actual
 * update semantics on a `Mixed` subtree are exactly what can only be
 * verified against a live database. So this runs against real Mongo.
 *
 * **Skip-when-unreachable.** Probe Mongo at the conventional dev port
 * `27018` at file load; skip the suite if it isn't open. CI runs it with
 * the Mongo service up; the host dev loop runs it when dev docker is up.
 * Mirrors `billingModels.integration.test.ts`.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { OrgUsage } from '@server/db/models/OrgUsage.js'
import * as orgUsageRepo from '../orgUsageRepository.js'

const TEST_DB = 'ottotester-orgusage-bysource-integration'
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
  console.warn(`[orgUsageBySource.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('OrgUsage.bySource (real Mongoose)', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await OrgUsage.init()
  })

  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await OrgUsage.deleteMany({})
  })

  it('materializes bySource.<source>.costCents on the first out-of-run increment', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 200,
      bySource: { scanner: { costCents: 200 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-1', period: '2026-05' }).lean<{
      agentCostCents: number
      runCount: number
      bySource?: Record<string, { costCents: number }>
    }>()
    expect(doc).not.toBeNull()
    // Summary total AND the per-source breakdown both carry the cost.
    expect(doc!.agentCostCents).toBe(200)
    expect(doc!.bySource).toEqual({ scanner: { costCents: 200 } })
    // Out-of-run accounting never touches runCount.
    expect(doc!.runCount).toBe(0)
  })

  it('adds additively across sources and repeated increments', async () => {
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 200,
      bySource: { scanner: { costCents: 200 } },
    })
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 50,
      bySource: { scanner: { costCents: 50 } },
    })
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 30,
      bySource: { proposer: { costCents: 30 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-2', period: '2026-05' }).lean<{
      agentCostCents: number
      bySource?: Record<string, { costCents: number }>
    }>()
    expect(doc!.agentCostCents).toBe(280)
    expect(doc!.bySource).toEqual({
      scanner: { costCents: 250 },
      proposer: { costCents: 30 },
    })
  })

  it('leaves bySource ABSENT when only in-run accounting ran (additive / no migration)', async () => {
    // A pure run increment — the existing in-run path, unchanged.
    await orgUsageRepo.incrementUsage('org-3', '2026-05', {
      agentCostCents: 500,
      runCount: 1,
      authoringRunCount: 1,
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-3', period: '2026-05' }).lean<{
      bySource?: unknown
    }>()
    expect(doc).not.toBeNull()
    // The field stays absent (default: undefined) — existing docs are
    // untouched, no migration needed.
    expect(doc!.bySource).toBeUndefined()
  })

  it('overwriteUsage replaces bySource wholesale, dropping stale keys', async () => {
    // Seed a doc carrying two out-of-run sources.
    await orgUsageRepo.incrementUsage('org-4', '2026-05', {
      agentCostCents: 300,
      bySource: { scanner: { costCents: 200 }, proposer: { costCents: 100 } },
    })

    // Recompute rebuilds from a ledger that only has `scanner` now — the
    // stale `proposer` key must be dropped, NOT merged. A dotted-path
    // `$set` would have left it; the whole-field `$set` removes it.
    await orgUsageRepo.overwriteUsage('org-4', '2026-05', {
      agentCostCents: 250,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
      bySource: { scanner: { costCents: 250 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-4', period: '2026-05' }).lean<{
      agentCostCents: number
      bySource?: Record<string, { costCents: number }>
    }>()
    expect(doc!.agentCostCents).toBe(250)
    // proposer is gone; only the rebuilt scanner key remains.
    expect(doc!.bySource).toEqual({ scanner: { costCents: 250 } })
  })

  it('overwriteUsage leaves an existing bySource untouched when the snapshot omits it', async () => {
    // Pre-ledger period: the doc holds an out-of-run breakdown the ledger
    // can't rebuild. A recompute that omits `bySource` must preserve it.
    await orgUsageRepo.incrementUsage('org-5', '2026-05', {
      agentCostCents: 400,
      bySource: { scanner: { costCents: 150 } },
    })

    await orgUsageRepo.overwriteUsage('org-5', '2026-05', {
      agentCostCents: 400,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
      // bySource omitted — leave the field untouched.
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-5', period: '2026-05' }).lean<{
      bySource?: Record<string, { costCents: number }>
    }>()
    expect(doc!.bySource).toEqual({ scanner: { costCents: 150 } })
  })
})
