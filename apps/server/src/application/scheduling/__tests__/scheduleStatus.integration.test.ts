/**
 * Real-Mongoose test for setting a schedule's state (`setStatus`), and for
 * an update that doesn't change its timing keeping a run that is due.
 *
 * Pausing and resuming set the state rather than flip it, so a repeated
 * call leaves the same state. A paused schedule must start no run, and a
 * mocked repository can't show that: the guarantee is the claim's own
 * filter, which only a real update applies. So this pauses through the
 * service and then tries to claim the schedule the way the dispatcher does.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the claim tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const TEST_DB = 'ottotester-schedule-status-integration'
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
  describe.skip('schedule status — real Mongoose', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { ScheduledRun } = await import('@server/db/models/ScheduledRun.js')
  const { claimAtomic, findByIdLean } = await import('@server/domain/scheduledRuns/scheduledRunRepository.js')
  const { setStatus, update } = await import('../service.js')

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

  /** An active schedule whose next firing is already due. */
  async function seedDueSchedule(id: string): Promise<void> {
    await ScheduledRun.create({
      _id: id,
      workspaceId: 'ws-1',
      variantId: 'var-1',
      templateId: 'tpl-1',
      templateName: 'Nightly checkout',
      frequency: 'daily',
      cronExpression: '0 2 * * *',
      timezone: 'UTC',
      startDate: new Date(Date.now() - 86_400_000),
      status: 'active',
      nextRunAt: new Date(Date.now() - 60_000),
    })
  }

  /** Claim it as the dispatcher would. */
  const claim = (id: string) =>
    claimAtomic(id, new Date(), new Date(Date.now() + 86_400_000), {
      lockedBy: 'dispatcher-test',
      lockedUntil: new Date(Date.now() + 60 * 60_000),
      currentRunId: `run-${id}`,
    })

  describe('schedule status — real Mongoose', () => {
    it('pausing twice leaves it paused, and a paused schedule is not claimed', async () => {
      await seedDueSchedule('p1')

      await setStatus('p1', 'paused')
      await setStatus('p1', 'paused')

      expect((await findByIdLean('p1'))?.status).toBe('paused')
      expect(await claim('p1')).toBeNull()
    })

    it('resuming twice leaves it active with a next firing ahead, and it is claimed once due', async () => {
      await seedDueSchedule('r1')
      await setStatus('r1', 'paused')

      await setStatus('r1', 'active')
      await setStatus('r1', 'active')

      const row = await findByIdLean('r1')
      expect(row?.status).toBe('active')
      expect(row?.nextRunAt?.getTime()).toBeGreaterThan(Date.now())
      // Make it due, as time passing would, and the dispatcher claims it.
      await ScheduledRun.updateOne({ _id: 'r1' }, { $set: { nextRunAt: new Date(Date.now() - 1_000) } })
      expect(await claim('r1')).not.toBeNull()
    })

    it('resuming an active schedule whose run is due keeps that run, still claimable', async () => {
      await seedDueSchedule('d1')
      const due = (await findByIdLean('d1'))?.nextRunAt?.getTime()

      await setStatus('d1', 'active')
      await setStatus('d1', 'active')

      expect((await findByIdLean('d1'))?.nextRunAt?.getTime()).toBe(due)
      expect(await claim('d1')).not.toBeNull()
    })

    it('two resumes at once set one next firing, and both answer active', async () => {
      await seedDueSchedule('c1')
      await setStatus('c1', 'paused')

      const [a, b] = await Promise.all([setStatus('c1', 'active'), setStatus('c1', 'active')])

      expect(a?.status).toBe('active')
      expect(b?.status).toBe('active')
      expect(a?.nextRunAt?.getTime()).toBe(b?.nextRunAt?.getTime())
    })

    it('answers null for a schedule that does not exist', async () => {
      expect(await setStatus('missing', 'paused')).toBeNull()
      expect(await setStatus('missing', 'active')).toBeNull()
    })
  })

  // An update that doesn't change when the schedule runs must not move its
  // next firing, or a run that is due and not yet claimed is skipped.
  describe('schedule update — real Mongoose', () => {
    it('renaming a schedule whose run is due keeps that run, still claimable', async () => {
      await seedDueSchedule('u1')
      const due = (await findByIdLean('u1'))?.nextRunAt?.getTime()

      await update('u1', { templateName: 'Nightly checkout, renamed' })
      // The screen sends the whole timetable back unchanged; same result.
      await update('u1', { cronExpression: '0 2 * * *', timezone: 'UTC', endDate: '2027-01-01' })

      const row = await findByIdLean('u1')
      expect(row?.templateName).toBe('Nightly checkout, renamed')
      expect(row?.nextRunAt?.getTime()).toBe(due)
      expect(await claim('u1')).not.toBeNull()
    })

    it('a new cron expression works out a new next firing', async () => {
      await seedDueSchedule('u2')
      await update('u2', { cronExpression: '30 4 * * *' })
      const next = (await findByIdLean('u2'))?.nextRunAt
      expect(next?.getTime()).toBeGreaterThan(Date.now())
      expect(next?.getUTCHours()).toBe(4)
      expect(next?.getUTCMinutes()).toBe(30)
    })
  })
}
