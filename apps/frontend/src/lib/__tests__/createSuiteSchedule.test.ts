import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createSuiteSchedule, updateSuiteSchedule } from '../createSuiteSchedule'
import { replayTemplatesAPI, scheduledRunsAPI } from '@/lib/api'

vi.mock('@/lib/api', () => ({
  replayTemplatesAPI: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  scheduledRunsAPI: { create: vi.fn(), update: vi.fn() },
}))

const settings = {
  name: 'Smoke Tests',
  suiteId: 'suite-1',
  testCaseIds: [],
  testDataMode: 'off',
  browser: 'chromium',
  healOnFailure: false,
  playwrightTimeout: 10000,
  assertionTimeout: 5000,
  interTestDelayMs: 0,
  slowMotionMs: 0,
  captureTrace: 'on-failure',
  captureScreenshot: 'on-failure',
  logLevel: 'info',
  createIssueOnFailure: false,
  postCheckRunOnFailure: false,
  reportConsoleErrors: false,
  reportNetworkErrors: false,
} as any

const schedule = {
  frequency: 'daily',
  cronExpression: '0 9 * * *',
  timezone: 'America/New_York',
  startDate: '2026-09-01',
} as any

describe('createSuiteSchedule', () => {
  beforeEach(() => vi.clearAllMocks())

  it('saves a scheduler-pool run-setting, then creates the schedule pointing at it', async () => {
    ;(replayTemplatesAPI.create as any).mockResolvedValue({ id: 'tmpl-1' })
    ;(scheduledRunsAPI.create as any).mockResolvedValue({ _id: 'sched-1' })

    await createSuiteSchedule({ variantId: 'v1', settings, schedule })

    expect(replayTemplatesAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v1', pool: 'scheduler', name: 'Smoke Tests' }),
    )
    expect(scheduledRunsAPI.create).toHaveBeenCalledWith(
      expect.objectContaining({ variantId: 'v1', templateId: 'tmpl-1', templateName: 'Smoke Tests', frequency: 'daily' }),
    )
    // Happy path never touches the compensating delete.
    expect(replayTemplatesAPI.delete).not.toHaveBeenCalled()
  })

  it('deletes the just-created run-setting when the schedule write fails, and rethrows', async () => {
    ;(replayTemplatesAPI.create as any).mockResolvedValue({ id: 'tmpl-2' })
    ;(scheduledRunsAPI.create as any).mockRejectedValue(new Error('schedule boom'))
    ;(replayTemplatesAPI.delete as any).mockResolvedValue(undefined)

    await expect(createSuiteSchedule({ variantId: 'v1', settings, schedule })).rejects.toThrow('schedule boom')
    // No orphan: the run-setting made a moment ago is removed.
    expect(replayTemplatesAPI.delete).toHaveBeenCalledWith('tmpl-2')
  })

  it('still rethrows the original error when the compensating delete also fails', async () => {
    ;(replayTemplatesAPI.create as any).mockResolvedValue({ id: 'tmpl-3' })
    ;(scheduledRunsAPI.create as any).mockRejectedValue(new Error('schedule boom'))
    ;(replayTemplatesAPI.delete as any).mockRejectedValue(new Error('delete boom'))

    // A failed cleanup is benign (the unused run-setting never runs on its
    // own) — the caller still sees the real failure, not the cleanup's.
    await expect(createSuiteSchedule({ variantId: 'v1', settings, schedule })).rejects.toThrow('schedule boom')
    expect(replayTemplatesAPI.delete).toHaveBeenCalledWith('tmpl-3')
  })
})

describe('updateSuiteSchedule', () => {
  beforeEach(() => vi.clearAllMocks())

  it('writes the settings back to the owned run-setting, then updates the timetable', async () => {
    ;(replayTemplatesAPI.update as any).mockResolvedValue({ id: 'tmpl-9' })
    ;(scheduledRunsAPI.update as any).mockResolvedValue({ _id: 'sched-9' })

    await updateSuiteSchedule({ scheduleId: 'sched-9', templateId: 'tmpl-9', variantId: 'v1', settings, schedule })

    expect(replayTemplatesAPI.update).toHaveBeenCalledWith('tmpl-9', settings)
    expect(scheduledRunsAPI.update).toHaveBeenCalledWith(
      'sched-9',
      expect.objectContaining({ variantId: 'v1', templateId: 'tmpl-9', templateName: 'Smoke Tests', frequency: 'daily' }),
    )
  })
})
