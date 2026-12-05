/**
 * Real-Mongoose integration test for the user-facing scheduled-run
 * atomic claim + claim-lease.
 *
 * **Why this exists.** `claimAtomic` uses Mongo's `findOneAndUpdate`
 * with a precondition filter so concurrent pollers (overlapping ticks,
 * multiple replicas) can't both win the same firing — and, with the
 * claim-lease, so a schedule whose run outlasts its cadence can't be
 * double-claimed while a live lease is held. A mocked test cannot model
 * either property: the safety comes from "the database serializes us."
 * This mirrors the admin-side `scheduledJobs/__tests__/claimAtomic.integration.test.ts`
 * that pinned the same property for `claimDueJob`.
 *
 * **Skip-when-unreachable.** Probe Mongo at file load (conventional dev
 * port `27018`); skip the suite if it isn't open. CI runs it when the
 * Mongo service is up; the host dev loop runs it when the dev docker is
 * up.
 *
 * **Concurrency model.** Two (and ten) parallel `claimAtomic` calls
 * firing simultaneously against the same row. Exactly one returns a
 * non-null PRE-update snapshot; the rest return null. `Promise.all` of
 * server-side atomic operations exercises the race in-process — the
 * `findOneAndUpdate` is what serializes, regardless of which client
 * issued it (same reasoning the admin test documents).
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-scheduled-runs-claim-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

if (!mongoReachable) {
  describe.skip('scheduledRuns claimAtomic — real-Mongoose concurrency + lease', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  // Imports MUST come after `probeMongo` so the early-skip path doesn't
  // require Mongo to be reachable.
  const { ScheduledRun } = await import('@server/db/models/ScheduledRun.js')
  const { claimAtomic, releaseLease } = await import('../scheduledRunRepository.js')

  beforeAll(async () => {
    await ScheduledRun.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await ScheduledRun.deleteMany({})
  })

  /** Seed a due, claimable schedule (active, nextRunAt in the past, no
   * lease). Returns the row id. */
  async function seedDueSchedule(id: string): Promise<string> {
    await ScheduledRun.create({
      _id: id,
      workspaceId: 'ws-1',
      variantId: 'var-1',
      templateId: 'tpl-1',
      templateName: 'Nightly replay',
      frequency: 'daily',
      cronExpression: '0 0 * * *',
      timezone: 'UTC',
      startDate: new Date(Date.now() - 86_400_000),
      status: 'active',
      nextRunAt: new Date(Date.now() - 60_000),
    })
    return id
  }

  const leaseArgs = (suffix: string, lockedUntil: Date) => ({
    lockedBy: `dispatcher-${suffix}`,
    lockedUntil,
    currentRunId: `run-${suffix}`,
  })

  describe('scheduledRuns claimAtomic — real-Mongoose concurrency + lease', () => {
    it('two simultaneous claimers: exactly one wins, the other gets null', async () => {
      await seedDueSchedule('s1')
      const now = new Date()
      const newNextRunAt = new Date(now.getTime() + 86_400_000)
      const leaseUntil = new Date(now.getTime() + 120 * 60_000)

      const [a, b] = await Promise.all([
        claimAtomic('s1', now, newNextRunAt, leaseArgs('A', leaseUntil)),
        claimAtomic('s1', now, newNextRunAt, leaseArgs('B', leaseUntil)),
      ])

      const winners = [a, b].filter((x) => x !== null)
      const losers = [a, b].filter((x) => x === null)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)

      // The persisted row carries exactly ONE winner's lease.
      const row = await ScheduledRun.findById('s1').lean()
      expect(row?.lockedBy).toBeTruthy()
      expect(['dispatcher-A', 'dispatcher-B']).toContain(row?.lockedBy)
      expect(['run-A', 'run-B']).toContain(row?.currentRunId)
      // And nextRunAt advanced (existing semantics preserved).
      expect(row?.nextRunAt?.getTime()).toBe(newNextRunAt.getTime())
    })

    it('ten simultaneous claimers against one row: exactly one wins', async () => {
      await seedDueSchedule('s2')
      const now = new Date()
      const newNextRunAt = new Date(now.getTime() + 86_400_000)
      const leaseUntil = new Date(now.getTime() + 120 * 60_000)

      const claimers = Array.from({ length: 10 }, (_, i) =>
        claimAtomic('s2', now, newNextRunAt, leaseArgs(String(i), leaseUntil)),
      )
      const results = await Promise.all(claimers)
      expect(results.filter((x) => x !== null)).toHaveLength(1)
    })

    it('returns the PRE-update snapshot (new: false) — old nextRunAt, no lease yet', async () => {
      await seedDueSchedule('s3')
      const now = new Date()
      const oldNextRunAt = (await ScheduledRun.findById('s3').lean())?.nextRunAt
      const newNextRunAt = new Date(now.getTime() + 86_400_000)
      const leaseUntil = new Date(now.getTime() + 120 * 60_000)

      const claimed = await claimAtomic('s3', now, newNextRunAt, leaseArgs('A', leaseUntil))
      expect(claimed).not.toBeNull()
      // PRE-update doc: carries the firing we should run against, and
      // does NOT yet show the lease we just stamped.
      expect(claimed?.nextRunAt?.getTime()).toBe(oldNextRunAt?.getTime())
      expect(claimed?.lockedBy).toBeUndefined()
    })

    it('a live lease blocks a second claim; re-claimable after lockedUntil passes', async () => {
      await seedDueSchedule('s4')
      const now = new Date()
      const newNextRunAt = new Date(now.getTime() + 86_400_000)
      const leaseUntil = new Date(now.getTime() + 120 * 60_000)

      const first = await claimAtomic('s4', now, newNextRunAt, leaseArgs('A', leaseUntil))
      expect(first).not.toBeNull()

      // Make the row due again WITHOUT touching the lease (simulates a
      // long run still in flight while the next firing comes due).
      await ScheduledRun.updateOne({ _id: 's4' }, { $set: { nextRunAt: new Date(Date.now() - 60_000) } })

      const blocked = await claimAtomic('s4', new Date(), newNextRunAt, leaseArgs('B', leaseUntil))
      expect(blocked).toBeNull()

      // Expire the lease (crash-recovery: the holder died without
      // releasing). The next claim's filter now passes.
      await ScheduledRun.updateOne({ _id: 's4' }, { $set: { lockedUntil: new Date(Date.now() - 1000) } })

      const reclaimed = await claimAtomic('s4', new Date(), newNextRunAt, leaseArgs('C', new Date(Date.now() + 120 * 60_000)))
      expect(reclaimed).not.toBeNull()
      const row = await ScheduledRun.findById('s4').lean()
      expect(row?.lockedBy).toBe('dispatcher-C')
    })

    it('releaseLease clears the lease so the row is immediately re-claimable (no stranded lease)', async () => {
      await seedDueSchedule('s5')
      const now = new Date()
      const newNextRunAt = new Date(now.getTime() + 86_400_000)
      const leaseUntil = new Date(now.getTime() + 120 * 60_000)

      await claimAtomic('s5', now, newNextRunAt, leaseArgs('A', leaseUntil))
      const blocked = await claimAtomic('s5', now, newNextRunAt, leaseArgs('B', leaseUntil))
      // Lease held + nextRunAt advanced → second claim fails on both counts.
      expect(blocked).toBeNull()

      // Release (what the dispatcher calls on completion / early-skip),
      // fenced on the claimer's currentRunId ('run-A').
      await releaseLease('s5', 'run-A')
      const afterRelease = await ScheduledRun.findById('s5').lean()
      expect(afterRelease?.lockedBy).toBeUndefined()
      expect(afterRelease?.lockedUntil).toBeUndefined()
      expect(afterRelease?.currentRunId).toBeUndefined()

      // Make it due again and confirm a fresh claim now succeeds.
      await ScheduledRun.updateOne({ _id: 's5' }, { $set: { nextRunAt: new Date(Date.now() - 60_000) } })
      const reclaimed = await claimAtomic('s5', new Date(), newNextRunAt, leaseArgs('C', new Date(Date.now() + 120 * 60_000)))
      expect(reclaimed).not.toBeNull()
    })

    it('fenced release: an expired-then-reclaimed lease is NOT cleared by the old run', async () => {
      // The race: a long/hung run outlives
      // its lease, the schedule gets re-claimed by a fresh dispatch, and
      // only THEN the old run finishes and calls releaseLease. The fence
      // on `currentRunId` must make that release a no-op so the new
      // holder keeps its lease — otherwise the overlap window reopens.
      await seedDueSchedule('s7')
      const now = new Date()
      const newNextRunAt = new Date(now.getTime() + 86_400_000)

      // Run A claims with a lease already expired (simulates a run that
      // outlived `lockedUntil`).
      await claimAtomic('s7', now, newNextRunAt, leaseArgs('A', new Date(now.getTime() - 1000)))

      // Schedule comes due again; run B re-claims (fresh currentRunId).
      await ScheduledRun.updateOne({ _id: 's7' }, { $set: { nextRunAt: new Date(Date.now() - 60_000) } })
      const reclaimed = await claimAtomic('s7', new Date(), newNextRunAt, leaseArgs('B', new Date(Date.now() + 120 * 60_000)))
      expect(reclaimed).not.toBeNull()

      // Run A finally finishes and releases with ITS stale runId. The
      // fence must reject it — B's lease stays intact.
      await releaseLease('s7', 'run-A')
      const row = await ScheduledRun.findById('s7').lean()
      expect(row?.lockedBy).toBe('dispatcher-B')
      expect(row?.currentRunId).toBe('run-B')
    })

    it('a paused row cannot be claimed', async () => {
      await seedDueSchedule('s6')
      await ScheduledRun.updateOne({ _id: 's6' }, { $set: { status: 'paused' } })
      const result = await claimAtomic(
        's6',
        new Date(),
        new Date(Date.now() + 86_400_000),
        leaseArgs('A', new Date(Date.now() + 120 * 60_000)),
      )
      expect(result).toBeNull()
    })
  })
}
