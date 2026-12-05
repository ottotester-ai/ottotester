/**
 * jobRunner unit tests.
 *
 * Mocks the scheduledJobs repo so the runner's branching logic can be
 * pinned without Mongo. Pins:
 *   - tick → claim wins → run executes → completion recorded →
 *     lease released → nextRunAt recomputed
 *   - tick → claim loses (returns null) → run NOT executed
 *   - tick → registered job not in registry → skip + log
 *   - run failure → status: 'failed' + errorSummary captured
 *   - run timeout → status: 'timed-out' + AbortSignal fires
 *   - triggerRunNow → forces a claim, does NOT recompute nextRunAt
 *   - triggerRunNow → losing claim throws RunNowFailedError
 *
 * The real-Mongo concurrency test (two parallel claims, exactly one
 * wins) lives in `claimAtomic.integration.test.ts` — that property
 * needs a real Mongo's atomic `findOneAndUpdate`, which a mock cannot
 * model.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const claimDueJob = vi.fn()
const skipDueJob = vi.fn()
const claimForRunNow = vi.fn()
const findDueJobs = vi.fn()
const releaseLease = vi.fn()
const setNextRunAt = vi.fn()
const recordCompletion = vi.fn()
const startRun = vi.fn()

vi.mock('@server/domain/scheduledJobs/index.js', () => ({
  claimDueJob,
  skipDueJob,
  claimForRunNow,
  findDueJobs,
  releaseLease,
  setNextRunAt,
  recordCompletion,
  startRun,
}))

// The runner routes a `schedule.job_failed` notification through the
// pipeline on failure. Mock the barrel so the emit can be
// asserted without touching Mongo or the recipient resolver.
const notifyEvent = vi.fn()
vi.mock('@server/application/notifications/index.js', () => ({
  notifyEvent,
}))

const { _resetRegistryForTests, registerJob } = await import('../jobRegistry.js')
const { tick, triggerRunNow, RunNowFailedError } = await import('../jobRunner.js')

const noopLog = (_lvl: 'info' | 'warn', _msg: string) => {}

const claimedRow = {
  _id: 'mongo-id-1',
  jobId: 'a',
  cron: '0 * * * *',
  timezone: 'UTC',
  status: 'active' as const,
  onFailure: 'silent' as const,
  maxDurationSec: 5,
  displayName: 'A',
  description: 'desc',
  definitionHash: 'h',
  editPolicy: 'schedule-editable' as const,
  registered: true,
  createdBy: 'system:boot-seeder',
  createdAt: new Date(),
  updatedAt: new Date(),
}

describe('jobRunner.tick', () => {
  beforeEach(() => {
    _resetRegistryForTests()
    claimDueJob.mockReset()
    skipDueJob.mockReset().mockResolvedValue(true)
    claimForRunNow.mockReset()
    findDueJobs.mockReset().mockResolvedValue([])
    releaseLease.mockReset().mockResolvedValue(undefined)
    setNextRunAt.mockReset().mockResolvedValue(undefined)
    recordCompletion.mockReset().mockResolvedValue(undefined)
    startRun.mockReset().mockResolvedValue(undefined)
    notifyEvent.mockReset().mockResolvedValue({ recipients: 1, enqueued: 1, slackEnqueued: 0 })
  })

  it('claim wins → run executes → completion recorded → lease released → nextRunAt recomputed', async () => {
    const runFn = vi.fn().mockResolvedValue({
      metrics: { embedded: 17 },
      rowsTouched: 18,
    })
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: runFn,
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue(claimedRow)

    await tick(noopLog)

    expect(claimDueJob).toHaveBeenCalledTimes(1)
    expect(runFn).toHaveBeenCalledTimes(1)
    expect(recordCompletion).toHaveBeenCalledTimes(1)
    const completionArgs = recordCompletion.mock.calls[0][1]
    expect(completionArgs.status).toBe('succeeded')
    expect(completionArgs.metrics).toEqual({ embedded: 17 })
    expect(completionArgs.rowsTouched).toBe(18)
    expect(releaseLease).toHaveBeenCalledWith('a', expect.objectContaining({
      lastRunStatus: 'succeeded',
    }))
    expect(setNextRunAt).toHaveBeenCalledWith('a', expect.any(Date))
  })

  it('claim loses → run NOT executed (no recordCompletion)', async () => {
    const runFn = vi.fn().mockResolvedValue({})
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: runFn,
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    // Claim contention — null return.
    claimDueJob.mockResolvedValue(null)

    await tick(noopLog)

    expect(runFn).not.toHaveBeenCalled()
    expect(recordCompletion).not.toHaveBeenCalled()
    expect(releaseLease).not.toHaveBeenCalled()
  })

  it('due row but no registered job → skip without claiming', async () => {
    findDueJobs.mockResolvedValue([{ jobId: 'unknown-jobId' }])

    await tick(noopLog)

    expect(claimDueJob).not.toHaveBeenCalled()
  })

  it('a job that does not apply here is not run, leaves no run row, and moves its next run forward', async () => {
    const runFn = vi.fn().mockResolvedValue({})
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 6 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'code-owned-schedule',
      whenOff: () => ({ reason: 'Off until this install has an Anthropic key.' }),
      run: runFn,
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a', cron: '0 6 * * *', timezone: 'UTC' }])

    await tick(noopLog)

    expect(claimDueJob).not.toHaveBeenCalled()
    expect(runFn).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
    // Moved forward under the claim's precondition, never by a plain write.
    expect(setNextRunAt).not.toHaveBeenCalled()
    expect(skipDueJob).toHaveBeenCalledWith('a', { now: expect.any(Date), nextRunAt: expect.any(Date) })
    const { now, nextRunAt } = skipDueJob.mock.calls[0][1] as { now: Date; nextRunAt: Date }
    expect(nextRunAt.getTime()).toBeGreaterThan(now.getTime())
  })

  it('runs the job on its next due tick once it applies again', async () => {
    let off: { reason: string } | null = { reason: 'Off until this install has an Anthropic key.' }
    const runFn = vi.fn().mockResolvedValue({})
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'code-owned-schedule',
      whenOff: () => off,
      run: runFn,
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a', cron: '0 * * * *', timezone: 'UTC' }])
    claimDueJob.mockResolvedValue(claimedRow)
    await tick(noopLog)
    expect(runFn).not.toHaveBeenCalled()

    // The key is set and the server restarted: nothing else changes.
    off = null
    await tick(noopLog)
    expect(runFn).toHaveBeenCalledTimes(1)
  })

  it('run failure → status: failed + errorSummary captured', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => {
        throw new Error('embed provider returned 500')
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue(claimedRow)

    await tick(noopLog)

    expect(recordCompletion).toHaveBeenCalledTimes(1)
    const args = recordCompletion.mock.calls[0][1]
    expect(args.status).toBe('failed')
    expect(args.errorSummary).toBe('embed provider returned 500')
    expect(releaseLease).toHaveBeenCalledWith('a', expect.objectContaining({
      lastRunStatus: 'failed',
    }))
  })

  it('run timeout → status: timed-out + AbortSignal fires', async () => {
    let capturedSignal: AbortSignal | undefined
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      // 1 second cap — the test sleeps longer to force a timeout.
      maxDurationSec: 0.05, // 50ms
      editPolicy: 'schedule-editable',
      run: async (ctx) => {
        capturedSignal = ctx.abortSignal
        // Sleep beyond the cap.
        await new Promise<void>((resolve) => setTimeout(resolve, 200))
        return {}
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue({ ...claimedRow, maxDurationSec: 0.05 })

    await tick(noopLog)

    expect(capturedSignal?.aborted).toBe(true)
    const args = recordCompletion.mock.calls[0][1]
    expect(args.status).toBe('timed-out')
    expect(args.errorSummary).toMatch(/maximum duration/)
  })

  it('failure with onFailure=silent → records completion but does NOT notify', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => {
        throw new Error('boom')
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    // claimedRow defaults to onFailure: 'silent'.
    claimDueJob.mockResolvedValue(claimedRow)

    await tick(noopLog)

    // The run row is still recorded as failed — silent only mutes the
    // push alert, it doesn't hide the failure.
    expect(recordCompletion.mock.calls[0][1].status).toBe('failed')
    expect(notifyEvent).not.toHaveBeenCalled()
  })

  it('failure with onFailure=email → fires schedule.job_failed through the pipeline', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'Model health check',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => {
        throw new Error('2 of 8 model targets are not working')
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue({ ...claimedRow, onFailure: 'email', displayName: 'Model health check' })

    await tick(noopLog)

    expect(notifyEvent).toHaveBeenCalledTimes(1)
    const arg = notifyEvent.mock.calls[0][0]
    expect(arg.eventType).toBe('schedule.job_failed')
    expect(arg.payload).toMatchObject({
      jobId: 'a',
      jobName: 'Model health check',
      status: 'failed',
      errorSummary: '2 of 8 model targets are not working',
    })
    // Superadmin-scoped — no workspace context is threaded.
    expect(arg.workspaceId).toBeUndefined()
  })

  it('failure with onFailure=slack → also notifies (transport decided per-user)', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => {
        throw new Error('boom')
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue({ ...claimedRow, onFailure: 'slack' })

    await tick(noopLog)

    expect(notifyEvent).toHaveBeenCalledTimes(1)
    expect(notifyEvent.mock.calls[0][0].eventType).toBe('schedule.job_failed')
  })

  it('a notify failure never bubbles out of the tick', async () => {
    notifyEvent.mockRejectedValueOnce(new Error('recipient resolver down'))
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => {
        throw new Error('boom')
      },
    })
    findDueJobs.mockResolvedValue([{ jobId: 'a' }])
    claimDueJob.mockResolvedValue({ ...claimedRow, onFailure: 'email' })

    // Must resolve, not reject — the run row is the contract.
    await expect(tick(noopLog)).resolves.toBeUndefined()
    expect(releaseLease).toHaveBeenCalled()
  })
})

describe('jobRunner.triggerRunNow', () => {
  beforeEach(() => {
    _resetRegistryForTests()
    claimForRunNow.mockReset()
    releaseLease.mockReset().mockResolvedValue(undefined)
    setNextRunAt.mockReset().mockResolvedValue(undefined)
    recordCompletion.mockReset().mockResolvedValue(undefined)
    startRun.mockReset().mockResolvedValue(undefined)
  })

  it('forces a claim via claimForRunNow + returns the runId synchronously', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => ({}),
    })
    claimForRunNow.mockResolvedValue(claimedRow)

    const result = await triggerRunNow('a')

    expect(result.runId).toBeTruthy()
    expect(claimForRunNow).toHaveBeenCalledTimes(1)
    // Caller can return 202 immediately without waiting for the run.
  })

  it('throws RunNowFailedError when the registry has no matching job', async () => {
    await expect(triggerRunNow('not-registered')).rejects.toBeInstanceOf(RunNowFailedError)
  })

  it('refuses a job that does not apply here, with its sentence, and claims nothing', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 6 * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'code-owned-schedule',
      whenOff: () => ({ reason: 'Off until this install has an Anthropic key.' }),
      run: async () => ({}),
    })

    const refused = triggerRunNow('a')
    await expect(refused).rejects.toBeInstanceOf(RunNowFailedError)
    await expect(refused).rejects.toThrow('Off until this install has an Anthropic key.')
    expect(claimForRunNow).not.toHaveBeenCalled()
    expect(startRun).not.toHaveBeenCalled()
  })

  it('throws RunNowFailedError when the claim loses (a run is already in progress)', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => ({}),
    })
    claimForRunNow.mockResolvedValue(null)

    await expect(triggerRunNow('a')).rejects.toBeInstanceOf(RunNowFailedError)
  })

  it('does NOT call setNextRunAt — the cadence is untouched by run-now', async () => {
    registerJob({
      jobId: 'a',
      displayName: 'A',
      description: 'd',
      defaultCron: '0 * * * *',
      defaultTimezone: 'UTC',
      maxDurationSec: 5,
      editPolicy: 'schedule-editable',
      run: async () => ({ metrics: { ok: true } }),
    })
    claimForRunNow.mockResolvedValue(claimedRow)

    await triggerRunNow('a')
    // Let the fire-and-forget run complete.
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(setNextRunAt).not.toHaveBeenCalled()
  })
})
