/**
 * scheduledJobRepository unit tests.
 *
 * Real-Mongo integration coverage for the claim primitive lives in
 * `claimAtomic.integration.test.ts`. This file pins the deterministic
 * non-concurrent behaviors that a mocked model is sufficient for —
 * specifically the editPolicy enforcement around `updateConfig`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const findOne = vi.fn()
const findOneAndUpdate = vi.fn()

// Chained-query stub matching Mongoose's lean()/exec() pattern.
function chain(resolved: unknown) {
  return {
    lean: () => ({
      exec: () => Promise.resolve(resolved),
    }),
  }
}

vi.mock('@server/db/models/ScheduledJob.js', () => ({
  ScheduledJob: {
    findOne: (...args: unknown[]) => {
      findOne(...args)
      // tests stub `findOne.mockResolvedValue` via the chain helper.
      // The mock returns whatever the test queued.
      return chain(findOne.mock.results[findOne.mock.results.length - 1]?.value)
    },
    findOneAndUpdate: (...args: unknown[]) => {
      findOneAndUpdate(...args)
      return chain(
        findOneAndUpdate.mock.results[findOneAndUpdate.mock.results.length - 1]?.value,
      )
    },
  },
}))

const repo = await import('../scheduledJobRepository.js')

describe('updateConfig — editPolicy enforcement', () => {
  beforeEach(() => {
    findOne.mockReset()
    findOneAndUpdate.mockReset()
  })

  it('rejects a cron change on a code-owned-schedule row', async () => {
    findOne.mockReturnValue(
      Promise.resolve({
        jobId: 'sweep',
        cron: '0 3 * * *',
        timezone: 'UTC',
        editPolicy: 'code-owned-schedule',
      }),
    )

    await expect(
      repo.updateConfig('sweep', { cron: '0 6 * * *' }),
    ).rejects.toBeInstanceOf(repo.ScheduleNotOperatorEditableError)
  })

  it('rejects a timezone change on a code-owned-schedule row', async () => {
    findOne.mockReturnValue(
      Promise.resolve({
        jobId: 'sweep',
        cron: '0 3 * * *',
        timezone: 'UTC',
        editPolicy: 'code-owned-schedule',
      }),
    )

    await expect(
      repo.updateConfig('sweep', { timezone: 'America/New_York' }),
    ).rejects.toBeInstanceOf(repo.ScheduleNotOperatorEditableError)
  })

  it('allows a status change on a code-owned-schedule row', async () => {
    findOne.mockReturnValue(
      Promise.resolve({
        jobId: 'sweep',
        cron: '0 3 * * *',
        timezone: 'UTC',
        editPolicy: 'code-owned-schedule',
      }),
    )
    findOneAndUpdate.mockReturnValue(
      Promise.resolve({ jobId: 'sweep', status: 'paused' }),
    )

    const result = await repo.updateConfig('sweep', { status: 'paused' })
    expect(result?.status).toBe('paused')
  })

  it('allows a cron change on a schedule-editable row', async () => {
    findOne.mockReturnValue(
      Promise.resolve({
        jobId: 'a',
        cron: '0 * * * *',
        timezone: 'UTC',
        editPolicy: 'schedule-editable',
      }),
    )
    findOneAndUpdate.mockReturnValue(
      Promise.resolve({ jobId: 'a', cron: '0 6 * * *' }),
    )

    const result = await repo.updateConfig('a', { cron: '0 6 * * *' })
    expect(result?.cron).toBe('0 6 * * *')
  })

  it('returns null when the row does not exist', async () => {
    findOne.mockReturnValue(Promise.resolve(null))
    const result = await repo.updateConfig('missing', { status: 'paused' })
    expect(result).toBeNull()
  })

  it('disabling clears nextRunAt via $unset', async () => {
    findOne.mockReturnValue(
      Promise.resolve({
        jobId: 'a',
        cron: '0 * * * *',
        timezone: 'UTC',
        status: 'active',
        editPolicy: 'schedule-editable',
      }),
    )
    findOneAndUpdate.mockReturnValue(
      Promise.resolve({ jobId: 'a', status: 'disabled' }),
    )

    await repo.updateConfig('a', { status: 'disabled' })

    const updateArg = findOneAndUpdate.mock.calls[0][1] as Record<string, Record<string, unknown>>
    expect(updateArg.$unset).toEqual({ nextRunAt: '' })
  })
})
