/**
 * seedCatalog tests.
 *
 * Mocks the scheduledJobs repo at module load so the unit test runs
 * without Mongo. Pins the three reconciliation paths:
 *
 *   1. Registered + Mongo row missing → create + setNextRunAt
 *   2. Registered + Mongo row exists → refresh code-owned metadata
 *      (schedule-editable) OR refresh schedule too (code-owned-schedule)
 *   3. Mongo row exists but jobId no longer in registry → flip
 *      registered: false
 *
 * AND pins the idempotent re-run: a second seed pass over the same
 * registry + same Mongo state writes nothing new beyond a redundant
 * refresh.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const createForNewRegistration = vi.fn()
const findByJobId = vi.fn()
const refreshCodeOwnedMetadata = vi.fn()
const refreshCodeOwnedScheduleFields = vi.fn()
const setNextRunAt = vi.fn()
const markUnregisteredExcept = vi.fn()

vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  createForNewRegistration,
  findByJobId,
  refreshCodeOwnedMetadata,
  refreshCodeOwnedScheduleFields,
  setNextRunAt,
  markUnregisteredExcept,
}))

const { _resetRegistryForTests, registerJob } = await import('../jobRegistry.js')
const { seedCatalog } = await import('../seedCatalog.js')

const noopLog = (_lvl: 'info' | 'warn', _msg: string) => {}

describe('seedCatalog', () => {
  beforeEach(() => {
    _resetRegistryForTests()
    createForNewRegistration.mockReset().mockResolvedValue({})
    findByJobId.mockReset()
    refreshCodeOwnedMetadata.mockReset().mockResolvedValue(undefined)
    refreshCodeOwnedScheduleFields.mockReset().mockResolvedValue(undefined)
    setNextRunAt.mockReset().mockResolvedValue(undefined)
    markUnregisteredExcept.mockReset().mockResolvedValue(0)
  })

  it('creates a fresh row for a newly-registered job', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'Job A',
      description: 'desc',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 60,
      editPolicy: 'schedule-editable',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue(null)

    const result = await seedCatalog(noopLog)

    expect(createForNewRegistration).toHaveBeenCalledTimes(1)
    expect(createForNewRegistration.mock.calls[0][0]).toMatchObject({
      jobId: 'a',
      cron: '0 * * * *',
      timezone: 'UTC',
      maxDurationSec: 60,
      editPolicy: 'schedule-editable',
      displayName: 'Job A',
      description: 'desc',
    })
    // nextRunAt is computed and stamped.
    expect(setNextRunAt).toHaveBeenCalledWith('a', expect.any(Date))
    expect(result.created).toBe(1)
    expect(result.refreshed).toBe(0)
  })

  it('refreshes code-owned metadata only for an existing schedule-editable row', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'Updated name',
      description: 'updated desc',
      defaultCron: '0 */6 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 120,
      editPolicy: 'schedule-editable',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue({
      jobId: 'a',
      // Operator-edited cron and timezone — NOT refreshed.
      cron: '0 8 * * *',
      timezone: 'America/New_York',
      status: 'active',
      onFailure: 'silent',
      maxDurationSec: 60,
      displayName: 'Old name',
      description: 'old desc',
      definitionHash: 'oldhash',
      editPolicy: 'schedule-editable',
      registered: true,
    })

    const result = await seedCatalog(noopLog)

    expect(refreshCodeOwnedMetadata).toHaveBeenCalledTimes(1)
    expect(refreshCodeOwnedScheduleFields).not.toHaveBeenCalled()
    // The cron + tz preservation is enforced by NOT calling
    // setNextRunAt for the schedule-editable path.
    expect(setNextRunAt).not.toHaveBeenCalled()
    expect(result.refreshed).toBe(1)
    expect(result.created).toBe(0)
  })

  it('refreshes schedule + metadata for code-owned-schedule rows, recomputing nextRunAt when cron/tz changed', async () => {
    registerJob({
      jobId: 'sweep',
      displayName: 'Hard-delete sweep',
      description: 'desc',
      defaultCron: '0 3 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 120,
      editPolicy: 'code-owned-schedule',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue({
      jobId: 'sweep',
      cron: '0 1 * * *', // stale — code now wants 03:00
      timezone: 'UTC',
      status: 'active',
      editPolicy: 'code-owned-schedule',
    })

    await seedCatalog(noopLog)

    expect(refreshCodeOwnedScheduleFields).toHaveBeenCalledTimes(1)
    expect(refreshCodeOwnedScheduleFields.mock.calls[0][0]).toMatchObject({
      jobId: 'sweep',
      cron: '0 3 * * *',
      timezone: 'UTC',
      editPolicy: 'code-owned-schedule',
    })
    expect(setNextRunAt).toHaveBeenCalledWith('sweep', expect.any(Date))
  })

  it('seeds a fresh row with the job\'s defaultStatus and skips nextRunAt when disabled', async () => {
    registerJob({
      jobId: 'pricing',
      displayName: 'Model price list refresh',
      description: 'desc',
      defaultCron: '0 6 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 300,
      editPolicy: 'code-owned-schedule',
      // Env said "off" → seed a disabled row.
      defaultStatus: 'disabled',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue(null)

    const result = await seedCatalog(noopLog)

    expect(createForNewRegistration).toHaveBeenCalledTimes(1)
    expect(createForNewRegistration.mock.calls[0][0]).toMatchObject({
      jobId: 'pricing',
      status: 'disabled',
    })
    // A disabled seed must NOT stamp nextRunAt — the model's contract
    // is that a disabled row has a cleared nextRunAt.
    expect(setNextRunAt).not.toHaveBeenCalled()
    expect(result.created).toBe(1)
  })

  it('defaults the seeded status to active when defaultStatus is omitted', async () => {
    registerJob({
      jobId: 'sweep',
      displayName: 'Deleted-data cleanup',
      description: 'desc',
      defaultCron: '0 3 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 1800,
      editPolicy: 'code-owned-schedule',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue(null)

    await seedCatalog(noopLog)

    expect(createForNewRegistration.mock.calls[0][0]).toMatchObject({
      jobId: 'sweep',
      status: 'active',
    })
    // Active seed stamps nextRunAt as usual.
    expect(setNextRunAt).toHaveBeenCalledWith('sweep', expect.any(Date))
  })

  it('flips registered: false on Mongo rows whose jobId is no longer registered', async () => {
    // No jobs registered.
    findByJobId.mockResolvedValue(null)
    markUnregisteredExcept.mockResolvedValue(2)

    const result = await seedCatalog(noopLog)

    expect(markUnregisteredExcept).toHaveBeenCalledWith([])
    expect(result.unregistered).toBe(2)
  })

  it('is idempotent across consecutive boots — second pass refreshes again with same metadata, no creates', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 60,
      editPolicy: 'schedule-editable',
      run: async () => ({}),
    })
    findByJobId.mockResolvedValue({
      jobId: 'a',
      cron: '0 * * * *',
      timezone: 'UTC',
      editPolicy: 'schedule-editable',
    })

    await seedCatalog(noopLog)
    await seedCatalog(noopLog)

    expect(createForNewRegistration).not.toHaveBeenCalled()
    // Refresh runs each pass — that's idempotent (writes the same
    // fields) and intentional (cheap, ensures registered stays true).
    expect(refreshCodeOwnedMetadata).toHaveBeenCalledTimes(2)
  })
})
