/**
 * Real-Mongoose integration test for the `OrgUsage.byUser` breakdown.
 *
 * **Why real Mongoose.** The load-bearing property is that a DOTTED
 * `$inc` path — `byUser.<userId>.costCents` — materializes the nested
 * object against a `Schema.Types.Mixed` field, ADDS additively across
 * increments (so two users' spend lands in DISTINCT entries), keeps
 * the field ABSENT until the first user-attributed increment (additive /
 * no-migration), and that `overwriteUsage` replaces `byUser` wholesale on
 * a recompute (dropping stale user keys). A mocked model would "pass"
 * while production drifts — Mongoose's actual update semantics on a
 * `Mixed` subtree can only be verified against a live database.
 *
 * The reserved `system` bucket and the coerce-not-drop rule
 * are exercised here through `resolveByUserKey`, the same helper the
 * accounting paths route every id through before it reaches the repo.
 *
 * **Skip-when-unreachable.** Probe Mongo at the conventional dev port
 * `27018` at file load; skip the suite if it isn't open. Mirrors
 * `orgUsageBySource.integration.test.ts`.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { OrgUsage } from '@server/db/models/OrgUsage.js'
import * as orgUsageRepo from '../orgUsageRepository.js'

const TEST_DB = 'ottotester-orgusage-byuser-integration'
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
  console.warn(`[orgUsageByUser.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('OrgUsage.byUser (real Mongoose)', () => {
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

  it('materializes byUser.<userId>.costCents on the first user-attributed increment', async () => {
    await orgUsageRepo.incrementUsage('org-1', '2026-05', {
      agentCostCents: 200,
      runCount: 1,
      authoringRunCount: 1,
      byUser: { [orgUsageRepo.resolveByUserKey('userA')]: { costCents: 200 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-1', period: '2026-05' }).lean<{
      agentCostCents: number
      byUser?: Record<string, { costCents: number }>
    }>()
    expect(doc).not.toBeNull()
    expect(doc!.agentCostCents).toBe(200)
    expect(doc!.byUser).toEqual({ userA: { costCents: 200 } })
  })

  it('lands two users in DISTINCT byUser entries, adding additively', async () => {
    // Three increments: userA twice, userB once — the classic two-user
    // split the whole slice exists to make visible.
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 200,
      byUser: { [orgUsageRepo.resolveByUserKey('userA')]: { costCents: 200 } },
    })
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 50,
      byUser: { [orgUsageRepo.resolveByUserKey('userA')]: { costCents: 50 } },
    })
    await orgUsageRepo.incrementUsage('org-2', '2026-05', {
      agentCostCents: 30,
      byUser: { [orgUsageRepo.resolveByUserKey('userB')]: { costCents: 30 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-2', period: '2026-05' }).lean<{
      agentCostCents: number
      byUser?: Record<string, { costCents: number }>
    }>()
    expect(doc!.agentCostCents).toBe(280)
    expect(doc!.byUser).toEqual({
      userA: { costCents: 250 }, // 200 + 50
      userB: { costCents: 30 },
    })
  })

  it('accrues unattributed spend under the reserved system bucket', async () => {
    // An absent id (an automated run) resolves to `system` — the spend
    // lands, it is never silently dropped.
    await orgUsageRepo.incrementUsage('org-3', '2026-05', {
      agentCostCents: 130,
      byUser: { [orgUsageRepo.resolveByUserKey(undefined)]: { costCents: 130 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-3', period: '2026-05' }).lean<{
      byUser?: Record<string, { costCents: number }>
    }>()
    expect(doc!.byUser).toEqual({ system: { costCents: 130 } })
  })

  it('coerces a present-but-unsafe id (an email) to system rather than dropping it', async () => {
    // An email would be dropped by the raw map-key guard — resolveByUserKey
    // routes it to `system` so the spend survives.
    await orgUsageRepo.incrementUsage('org-4', '2026-05', {
      agentCostCents: 75,
      byUser: { [orgUsageRepo.resolveByUserKey('user@example.com')]: { costCents: 75 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-4', period: '2026-05' }).lean<{
      byUser?: Record<string, { costCents: number }>
    }>()
    // The 75¢ is preserved under system — attribution never vanishes.
    expect(doc!.byUser).toEqual({ system: { costCents: 75 } })
  })

  it('leaves byUser ABSENT when an increment carries no user spend (additive / no migration)', async () => {
    // A run-count-only increment (no byUser) — existing docs must read back
    // byUser undefined, nothing breaks.
    await orgUsageRepo.incrementUsage('org-5', '2026-05', {
      runCount: 1,
      replayCount: 1,
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-5', period: '2026-05' }).lean<{
      byUser?: unknown
    }>()
    expect(doc).not.toBeNull()
    expect(doc!.byUser).toBeUndefined()
  })

  it('overwriteUsage replaces byUser wholesale, dropping stale user keys', async () => {
    // Seed a doc carrying two users.
    await orgUsageRepo.incrementUsage('org-6', '2026-05', {
      agentCostCents: 300,
      byUser: {
        [orgUsageRepo.resolveByUserKey('userA')]: { costCents: 200 },
        [orgUsageRepo.resolveByUserKey('userB')]: { costCents: 100 },
      },
    })

    // A recompute rebuilds byUser with only userA now — the stale userB key
    // must be dropped, NOT merged (whole-field $set, like bySource).
    await orgUsageRepo.overwriteUsage('org-6', '2026-05', {
      agentCostCents: 250,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
      byUser: { userA: { costCents: 250 } },
    })

    const doc = await OrgUsage.findOne({ orgId: 'org-6', period: '2026-05' }).lean<{
      byUser?: Record<string, { costCents: number }>
    }>()
    expect(doc!.byUser).toEqual({ userA: { costCents: 250 } })
  })
})
