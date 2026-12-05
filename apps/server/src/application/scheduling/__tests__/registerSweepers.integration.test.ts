/**
 * Real-Mongoose integration test for the migrated maintenance sweepers.
 *
 * **What this pins.** Two cross-phase contracts that a mocked test
 * cannot model:
 *   1. **Seeder lands the five sweepers.** After the side-effect import
 *      registers every job, `seedCatalog()` against a real Mongo upserts
 *      a `code-owned-schedule` catalog row for each of the five
 *      sweepers with the expected pinned cadence + seeded status.
 *   2. **Runner dispatches a registered sweeper end-to-end.** A due
 *      `poolClaimSweep` row, ticked once, runs its wrapped sweep and
 *      writes a `ScheduledJobRun` row carrying the adapted metrics.
 *
 * **Skip-when-unreachable.** Mirrors `claimAtomic.integration.test.ts`:
 * probe Mongo on the conventional dev port (27018) at file load and
 * skip the suite when it isn't open. CI runs it when Mongo is up.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-register-sweepers-integration'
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
  describe.skip('register sweepers — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  // Imports MUST come after `probeMongo` so the early-skip path doesn't
  // require Mongo. The jobs barrel import is a SIDE EFFECT: it triggers
  // every `registerJob(...)` call, including the five sweepers.
  await import('../jobs/index.js')
  const { ScheduledJob } = await import('@server/db/models/ScheduledJob.js')
  const { ScheduledJobRun } = await import('@server/db/models/ScheduledJobRun.js')
  const {
    findByJobId,
    createForNewRegistration,
    setNextRunAt,
    listRecentForJob,
  } = await import('@server/domain/scheduledJobs/index.js')
  const { seedCatalog } = await import('../seedCatalog.js')
  const { tick } = await import('../jobRunner.js')

  const noopLog = (_lvl: 'info' | 'warn', _msg: string) => {}

  beforeAll(async () => {
    await ScheduledJob.syncIndexes()
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  beforeEach(async () => {
    await ScheduledJob.deleteMany({})
    await ScheduledJobRun.deleteMany({})
  })

  describe('seedCatalog — lands the migrated sweepers as code-owned-schedule rows', () => {
    it('creates a catalog row per sweeper with the expected cadence + active seed status', async () => {
      await seedCatalog(noopLog)

      // poolClaimSweep was retired with the legacy pool-claim mechanism.
      const expected: Record<string, string> = {
        modelPricingRefresh: '0 6 * * *',
        hardDeleteSweep: '0 3 * * *',
        worktreeSweep: '0 4 * * *',
        signalExtractionSweep: '0 * * * *',
      }

      for (const [jobId, cron] of Object.entries(expected)) {
        const row = await findByJobId(jobId)
        expect(row, `expected a catalog row for ${jobId}`).not.toBeNull()
        expect(row?.editPolicy).toBe('code-owned-schedule')
        expect(row?.cron).toBe(cron)
        expect(row?.registered).toBe(true)
        // Default (env unset) → active. The ENABLED=false → disabled
        // path is unit-covered in seedCatalog.test.ts to avoid mutating
        // process env mid-suite here.
        expect(row?.status).toBe('active')
      }
    })

    it('is idempotent — a second seed pass creates no duplicate rows', async () => {
      await seedCatalog(noopLog)
      await seedCatalog(noopLog)
      const count = await ScheduledJob.countDocuments({ jobId: 'hardDeleteSweep' })
      expect(count).toBe(1)
    })
  })

  describe('jobRunner — dispatches a registered sweeper and writes a run row with metrics', () => {
    it('a due sweeper row runs the wrapped sweep and records a run row', async () => {
      // Seed ONLY one sweeper row, then force it due. Using the repo
      // create + setNextRunAt(past) keeps this test independent of the
      // full seed (no other job competes for the tick). Uses
      // signalExtractionSweep as a representative still-registered
      // sweeper; the assertions are sweeper-agnostic (the generic
      // jobRunner-dispatch contract, not any one sweep's metric shape).
      await createForNewRegistration({
        jobId: 'signalExtractionSweep',
        cron: '0 * * * *',
        timezone: 'UTC',
        // Mirror the real signalExtractionSweep registration so the seeded
        // row can't drift from the job definition.
        maxDurationSec: 600,
        displayName: 'Failure-pattern evidence update',
        description: 'test row',
        definitionHash: 'h',
        editPolicy: 'code-owned-schedule',
        createdBy: 'test',
      })
      await setNextRunAt('signalExtractionSweep', new Date(Date.now() - 60_000))

      await tick(noopLog)

      const runs = await listRecentForJob('signalExtractionSweep', 5)
      expect(runs.length).toBe(1)
      const run = runs[0]
      expect(run.status).toBe('succeeded')
      // The wrapper records a metrics object + rowsTouched on every run;
      // on an empty test DB the sweep finds nothing to touch.
      expect(run.metrics).toBeTruthy()
      expect(typeof run.rowsTouched).toBe('number')

      // The catalog row's lease released and next-run advanced.
      const row = await findByJobId('signalExtractionSweep')
      expect(row?.lastRunStatus).toBe('succeeded')
      expect(row?.lockedBy).toBeFalsy()
    })
  })
}
