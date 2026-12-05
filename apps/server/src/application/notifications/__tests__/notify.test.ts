/**
 * notify() — preference resolution + outbox enqueueing.
 *
 * Mocks the pref + outbox repos. notify() is a thin orchestrator so
 * the tests are mostly about "given prefs X, are the right rows
 * enqueued."
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.hoisted runs BEFORE vi.mock factories, so the mocks the factories
// close over are initialized in time. Without hoisted, the `const`
// declarations are in TDZ when the factory closure runs at import.
const { prefRepoMock, outboxRepoMock, canSendMock } = vi.hoisted(() => ({
  canSendMock: vi.fn<() => boolean>(),
  prefRepoMock: {
    resolveForEvent: vi.fn<(...a: unknown[]) => Promise<{ inApp: boolean; email: boolean }>>(),
  },
  outboxRepoMock: {
    enqueue: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
}))
vi.mock('@server/domain/notifications/notificationPreferenceRepository.js', () => prefRepoMock)
vi.mock('@server/domain/notifications/notificationOutboxRepository.js', () => outboxRepoMock)
vi.mock('@server/infrastructure/email/transport.js', () => ({ canSend: canSendMock }))

import { notify } from '../notify.js'

beforeEach(() => {
  prefRepoMock.resolveForEvent.mockReset()
  outboxRepoMock.enqueue.mockReset()
  outboxRepoMock.enqueue.mockResolvedValue({ _id: 'outbox-1' })
  canSendMock.mockReset()
  canSendMock.mockReturnValue(true)
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('notify()', () => {
  it('enqueues an inApp row when only inApp is enabled', async () => {
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })

    const result = await notify({
      userId: 'u-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: { runId: 'r-1' },
      runId: 'r-1',
    })

    expect(result.enqueued).toBe(1)
    expect(outboxRepoMock.enqueue).toHaveBeenCalledTimes(1)
    expect(outboxRepoMock.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-1', transport: 'inApp', eventType: 'run.failed' }),
    )
  })

  it('enqueues two rows when both inApp and email are enabled', async () => {
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: true })

    const result = await notify({
      userId: 'u-1',
      eventType: 'agent.budget_tripped',
      severity: 'critical',
      payload: { budgetId: 'b-1' },
    })

    expect(result.enqueued).toBe(2)
    expect(outboxRepoMock.enqueue).toHaveBeenCalledTimes(2)
    const transports = outboxRepoMock.enqueue.mock.calls.map(
      ([arg]) => (arg as { transport: string }).transport,
    )
    expect(transports.sort()).toEqual(['email', 'inApp'])
  })

  it('enqueues zero rows when the user has opted out of all transports', async () => {
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: false, email: false })

    const result = await notify({
      userId: 'u-1',
      eventType: 'member.invited',
      severity: 'info',
      payload: { invitedBy: 'u-2' },
    })

    expect(result.enqueued).toBe(0)
    expect(outboxRepoMock.enqueue).not.toHaveBeenCalled()
  })

  it('forwards FK columns onto each enqueue call', async () => {
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: true })

    await notify({
      userId: 'u-1',
      eventType: 'run.regressed',
      severity: 'warning',
      payload: { runId: 'r-1', regressed: 3 },
      workspaceId: 'w-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      runId: 'r-1',
    })

    for (const [arg] of outboxRepoMock.enqueue.mock.calls) {
      expect(arg).toMatchObject({
        workspaceId: 'w-1',
        applicationId: 'a-1',
        variantId: 'v-1',
        runId: 'r-1',
        severity: 'warning',
      })
    }
  })

  it('queues only the in-app row when email is off, even if the user wants email', async () => {
    canSendMock.mockReturnValue(false)
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: true })

    const result = await notify({
      userId: 'u-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
    })

    expect(result.enqueued).toBe(1)
    expect(outboxRepoMock.enqueue).toHaveBeenCalledTimes(1)
    expect(outboxRepoMock.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ transport: 'inApp' }),
    )
  })
})
