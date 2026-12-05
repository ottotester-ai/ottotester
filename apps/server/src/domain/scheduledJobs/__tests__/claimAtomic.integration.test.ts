/**
 * Real-Mongoose integration test for the scheduled-job atomic claim.
 *
 * **Why this exists.** The claim primitive (`claimDueJob`) uses
 * Mongo's `findOneAndUpdate` with a precondition filter to ensure
 * concurrent claimers can't both win. A mocked test cannot model that
 * — the safety property is "the database serializes us." This test
 * uses a real Mongo connection (the conventional dev port `27018`)
 * to exercise the property end-to-end.
 *
 * **Concurrency model.** Two parallel `claimDueJob` calls firing
 * simultaneously against the same job row. The test asserts exactly
 * one returns a non-null doc; the other returns null. Repeats over
 * multiple rows + multiple parallel claimers to surface a races
 * less obvious than the single-row case.
 *
 * **Skip-when-unreachable.** Mirrors the pattern in
 * `appIntegrations.schema.integration.test.ts`: probe Mongo at file
 * load, skip the suite if the conventional dev port isn't open. CI
 * runs the suite when Mongo is available; the host dev loop runs it
 * automatically when the dev docker is up.
 *
 * **Concurrency-test process model.** The original plan
 * defaulted to "two child processes from a single orchestrator," but
 * the same safety property is observable with two parallel awaits
 * inside ONE process against a real Mongo: each `findOneAndUpdate`
 * is an atomic server-side operation, and `Promise.all` of two such
 * operations exercises the race. Going to two child processes would
 * add IPC overhead without strengthening the property — the
 * `findOneAndUpdate` is what serializes, regardless of which client
 * issued it. We document this deviation from the default and pin
 * the actual concurrency safety in-process.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-scheduled-jobs-claim-integration'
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
  describe.skip('claimDueJob — real-Mongoose concurrency test', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  // Imports MUST come after `probeMongo` so the early-skip path
  // doesn't require Mongo to be reachable.
  const { ScheduledJob } = await import('@server/db/models/ScheduledJob.js')
  const {
    claimDueJob,
    createForNewRegistration,
    setNextRunAt,
    skipDueJob,
  } = await import('../scheduledJobRepository.js')

  beforeAll(async () => {
    // The probe already connected; ensure indexes are built so the
    // claim hits the compound index (mirrors production startup).
    await ScheduledJob.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await ScheduledJob.deleteMany({})
  })

  /** Seed a due, claimable row. */
  async function seedClaimableRow(jobId: string) {
    await createForNewRegistration({
      jobId,
      cron: '0 * * * *',
      timezone: 'UTC',
      maxDurationSec: 60,
      displayName: jobId,
      description: 'test row',
      definitionHash: 'h',
      editPolicy: 'schedule-editable',
      createdBy: 'test',
    })
    // Stamp nextRunAt to the past so the row is due.
    await setNextRunAt(jobId, new Date(Date.now() - 60_000))
  }

  describe('claimDueJob — real-Mongoose concurrency test', () => {
    it('two simultaneous claimers: exactly one wins, the other gets null', async () => {
      await seedClaimableRow('j1')
      const now = new Date()
      const leaseUntil = new Date(now.getTime() + 60_000)

      const [a, b] = await Promise.all([
        claimDueJob('j1', {
          now,
          lockedBy: 'claimer-A',
          lockedUntil: leaseUntil,
          currentRunId: 'run-A',
        }),
        claimDueJob('j1', {
          now,
          lockedBy: 'claimer-B',
          lockedUntil: leaseUntil,
          currentRunId: 'run-B',
        }),
      ])

      const winners = [a, b].filter((x) => x !== null)
      const losers = [a, b].filter((x) => x === null)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)

      // The winner's lockedBy must match the claim it issued — the
      // returned post-update doc must carry the winner's lease.
      const winner = winners[0]!
      expect(['claimer-A', 'claimer-B']).toContain(winner.lockedBy)
      expect(['run-A', 'run-B']).toContain(winner.currentRunId)
    })

    it('ten simultaneous claimers against one row: exactly one wins', async () => {
      await seedClaimableRow('j2')
      const now = new Date()
      const leaseUntil = new Date(now.getTime() + 60_000)

      const claimers = Array.from({ length: 10 }, (_, i) =>
        claimDueJob('j2', {
          now,
          lockedBy: `claimer-${i}`,
          lockedUntil: leaseUntil,
          currentRunId: `run-${i}`,
        }),
      )
      const results = await Promise.all(claimers)
      const winners = results.filter((x) => x !== null)
      expect(winners).toHaveLength(1)
    })

    it('after the winner releases the lease, the next claim succeeds', async () => {
      await seedClaimableRow('j3')
      const now = new Date()
      const leaseUntil = new Date(now.getTime() + 60_000)

      const first = await claimDueJob('j3', {
        now,
        lockedBy: 'A',
        lockedUntil: leaseUntil,
        currentRunId: 'run-A',
      })
      expect(first).not.toBeNull()

      // Lease still held — second claim fails.
      const blocked = await claimDueJob('j3', {
        now,
        lockedBy: 'B',
        lockedUntil: leaseUntil,
        currentRunId: 'run-B',
      })
      expect(blocked).toBeNull()

      // Release lease.
      const { releaseLease } = await import('../scheduledJobRepository.js')
      await releaseLease('j3', { lastRunAt: new Date(), lastRunStatus: 'succeeded' })
      // Restamp nextRunAt to past — the runner does this via
      // setNextRunAt in production.
      await setNextRunAt('j3', new Date(Date.now() - 60_000))

      const second = await claimDueJob('j3', {
        now: new Date(),
        lockedBy: 'B',
        lockedUntil: new Date(Date.now() + 60_000),
        currentRunId: 'run-B',
      })
      expect(second).not.toBeNull()
      expect(second!.lockedBy).toBe('B')
    })

    it('expired lease can be re-claimed', async () => {
      await seedClaimableRow('j4')
      // Claim with a lease that's already in the past — simulates a
      // crashed process whose lease was never released. The next
      // claimer's filter passes (lockedUntil < now).
      const expired = new Date(Date.now() - 60_000)
      await claimDueJob('j4', {
        now: new Date(),
        lockedBy: 'crashed',
        lockedUntil: expired,
        currentRunId: 'crashed-run',
      })

      // Fresh claim should succeed despite the stale lease.
      const reclaimed = await claimDueJob('j4', {
        now: new Date(),
        lockedBy: 'fresh',
        lockedUntil: new Date(Date.now() + 60_000),
        currentRunId: 'fresh-run',
      })
      expect(reclaimed).not.toBeNull()
      expect(reclaimed!.lockedBy).toBe('fresh')
    })

    it('paused row cannot be claimed', async () => {
      await seedClaimableRow('j5')
      await ScheduledJob.updateOne({ jobId: 'j5' }, { $set: { status: 'paused' } })

      const result = await claimDueJob('j5', {
        now: new Date(),
        lockedBy: 'A',
        lockedUntil: new Date(Date.now() + 60_000),
        currentRunId: 'run-A',
      })
      expect(result).toBeNull()
    })

    it('un-registered row cannot be claimed', async () => {
      await seedClaimableRow('j6')
      await ScheduledJob.updateOne({ jobId: 'j6' }, { $set: { registered: false } })

      const result = await claimDueJob('j6', {
        now: new Date(),
        lockedBy: 'A',
        lockedUntil: new Date(Date.now() + 60_000),
        currentRunId: 'run-A',
      })
      expect(result).toBeNull()
    })
  })

  /**
   * Skipping a job that does not apply here moves its next run forward,
   * under the claim's own precondition. Only a real query shows which rows
   * the filter matches: a mocked model reports success for any filter.
   */
  describe('skipDueJob — moves only a row that is still due', () => {
    const later = () => new Date(Date.now() + 86_400_000)
    const nextRunOf = async (jobId: string) =>
      (await ScheduledJob.findOne({ jobId }).lean())?.nextRunAt?.getTime()

    it('moves an active, due, unleased row', async () => {
      await seedClaimableRow('s1')
      const next = later()
      expect(await skipDueJob('s1', { now: new Date(), nextRunAt: next })).toBe(true)
      expect(await nextRunOf('s1')).toBe(next.getTime())
    })

    it('leaves a newer schedule an operator set', async () => {
      await seedClaimableRow('s2')
      const operators = new Date(Date.now() + 3_600_000)
      await setNextRunAt('s2', operators)
      expect(await skipDueJob('s2', { now: new Date(), nextRunAt: later() })).toBe(false)
      expect(await nextRunOf('s2')).toBe(operators.getTime())
    })

    it('leaves a paused row', async () => {
      await seedClaimableRow('s3')
      await ScheduledJob.updateOne({ jobId: 's3' }, { $set: { status: 'paused' } })
      expect(await skipDueJob('s3', { now: new Date(), nextRunAt: later() })).toBe(false)
    })

    it('leaves a row another replica has claimed', async () => {
      await seedClaimableRow('s4')
      await claimDueJob('s4', {
        now: new Date(),
        lockedBy: 'B',
        lockedUntil: new Date(Date.now() + 60_000),
        currentRunId: 'run-B',
      })
      expect(await skipDueJob('s4', { now: new Date(), nextRunAt: later() })).toBe(false)
    })
  })
}
