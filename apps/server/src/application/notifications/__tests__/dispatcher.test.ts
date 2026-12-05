/**
 * Dispatcher — single-row dispatch path coverage.
 *
 * The tick-loop interval is exercised manually here (no fake timers)
 * by calling `dispatchOne` directly with synthetic rows; the
 * interval-mechanics are simple `setInterval` + reentrancy guard
 * and don't carry enough logic to justify timer-based tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.hoisted — see notify.test.ts for the rationale.
const { outboxRepoMock } = vi.hoisted(() => ({
  outboxRepoMock: {
    markSent: vi.fn<(...a: unknown[]) => Promise<void>>(),
    markFailed: vi.fn<(...a: unknown[]) => Promise<'retrying' | 'dead' | 'missing'>>(),
    markDead: vi.fn<(...a: unknown[]) => Promise<void>>(),
    findPending: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
    claimOne: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
}))
vi.mock('@server/domain/notifications/notificationOutboxRepository.js', () => outboxRepoMock)

import { dispatchOne } from '../dispatcher.js'
import {
  _resetRegistryForTests,
  registerTransport,
  type Transport,
} from '../transports/index.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

const baseRow: NotificationOutboxRow = {
  _id: 'outbox-1',
  userId: 'u-1',
  eventType: 'run.failed',
  transport: 'inApp',
  severity: 'warning',
  payload: { foo: 'bar' },
  status: 'pending',
  attempts: 0,
  createdAt: new Date('2026-05-18T00:00:00Z'),
  updatedAt: new Date('2026-05-18T00:00:00Z'),
}

beforeEach(() => {
  outboxRepoMock.markSent.mockReset()
  outboxRepoMock.markFailed.mockReset()
  outboxRepoMock.markDead.mockReset()
  outboxRepoMock.findPending.mockReset()
  outboxRepoMock.claimOne.mockReset()
  outboxRepoMock.markSent.mockResolvedValue(undefined)
  outboxRepoMock.markFailed.mockResolvedValue('retrying')
  outboxRepoMock.markDead.mockResolvedValue(undefined)
  _resetRegistryForTests()
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('dispatchOne', () => {
  it('marks sent when the transport returns kind: sent', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({ kind: 'sent' }),
    }
    registerTransport(stub)

    const outcome = await dispatchOne(baseRow)

    expect(outcome).toBe('sent')
    expect(stub.dispatch).toHaveBeenCalledWith(baseRow)
    expect(outboxRepoMock.markSent).toHaveBeenCalledWith('outbox-1')
    expect(outboxRepoMock.markFailed).not.toHaveBeenCalled()
    expect(outboxRepoMock.markDead).not.toHaveBeenCalled()
  })

  it('marks dead when the transport returns kind: dead', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({ kind: 'dead', reason: 'user deleted' }),
    }
    registerTransport(stub)

    const outcome = await dispatchOne(baseRow)

    expect(outcome).toBe('dead')
    expect(outboxRepoMock.markDead).toHaveBeenCalledWith('outbox-1', 'user deleted')
    expect(outboxRepoMock.markSent).not.toHaveBeenCalled()
  })

  it('schedules retry with default backoff when transport returns kind: failed', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({ kind: 'failed', reason: 'transient' }),
    }
    registerTransport(stub)

    await dispatchOne(baseRow)

    expect(outboxRepoMock.markFailed).toHaveBeenCalledTimes(1)
    const [id, reason, backoff] = outboxRepoMock.markFailed.mock.calls[0]
    expect(id).toBe('outbox-1')
    expect(reason).toBe('transient')
    // attempts=0 → BACKOFF_SECONDS[0] = 30
    expect(backoff).toBe(30)
  })

  it('honors retryAfterSeconds when the transport supplies one', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({
        kind: 'failed',
        reason: 'rate limited',
        retryAfterSeconds: 90,
      }),
    }
    registerTransport(stub)

    await dispatchOne(baseRow)

    const [, , backoff] = outboxRepoMock.markFailed.mock.calls[0]
    expect(backoff).toBe(90)
  })

  it('uses escalating backoff as attempts grow', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({ kind: 'failed', reason: 'still failing' }),
    }
    registerTransport(stub)

    await dispatchOne({ ...baseRow, attempts: 2 })

    // BACKOFF_SECONDS[2] = 600
    const [, , backoff] = outboxRepoMock.markFailed.mock.calls[0]
    expect(backoff).toBe(600)
  })

  it('treats a transport throw as a generic failure with backoff', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockRejectedValue(new Error('SMTP timeout')),
    }
    registerTransport(stub)

    await dispatchOne(baseRow)

    expect(outboxRepoMock.markFailed).toHaveBeenCalledTimes(1)
    const [, reason, backoff] = outboxRepoMock.markFailed.mock.calls[0]
    expect(reason).toBe('SMTP timeout')
    expect(backoff).toBe(30)
  })

  it('treats an unregistered transport as a transient failure', async () => {
    // Registry intentionally empty.

    await dispatchOne(baseRow)

    expect(outboxRepoMock.markFailed).toHaveBeenCalledTimes(1)
    const [, reason] = outboxRepoMock.markFailed.mock.calls[0]
    expect(reason).toMatch(/no transport registered/)
  })

  it('propagates the markFailed outcome (retrying / dead / missing)', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockResolvedValue({ kind: 'failed', reason: 'flaky' }),
    }
    registerTransport(stub)
    outboxRepoMock.markFailed.mockResolvedValueOnce('dead')

    const outcome = await dispatchOne(baseRow)

    expect(outcome).toBe('dead')
  })

  it('coerces non-Error throw values to a string reason', async () => {
    const stub: Transport = {
      name: 'inApp',
      dispatch: vi.fn().mockRejectedValue('plain string failure'),
    }
    registerTransport(stub)

    await dispatchOne(baseRow)

    const [, reason] = outboxRepoMock.markFailed.mock.calls[0]
    expect(reason).toBe('plain string failure')
  })
})

describe('transport registry', () => {
  it('returns the same instance after re-registration (overwrite)', async () => {
    const first: Transport = { name: 'email', dispatch: vi.fn().mockResolvedValue({ kind: 'sent' }) }
    const second: Transport = { name: 'email', dispatch: vi.fn().mockResolvedValue({ kind: 'sent' }) }
    registerTransport(first)
    registerTransport(second)

    await dispatchOne({ ...baseRow, transport: 'email' })

    expect(second.dispatch).toHaveBeenCalled()
    expect(first.dispatch).not.toHaveBeenCalled()
  })
})

// `resolvePollIntervalMs` is the pure helper backing the env-flag.
// Tested directly to avoid spinning up the interval timer.
import { resolvePollIntervalMs } from '../dispatcher.js'

describe('resolvePollIntervalMs', () => {
  const originalEnv = process.env.NOTIFICATION_POLL_INTERVAL_SECONDS

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.NOTIFICATION_POLL_INTERVAL_SECONDS
    } else {
      process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = originalEnv
    }
  })

  it('defaults to 5000ms when the env is unset', () => {
    delete process.env.NOTIFICATION_POLL_INTERVAL_SECONDS
    expect(resolvePollIntervalMs()).toBe(5_000)
  })

  it('honors a sensible env override', () => {
    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = '15'
    expect(resolvePollIntervalMs()).toBe(15_000)
  })

  it('accepts fractional seconds', () => {
    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = '2.5'
    expect(resolvePollIntervalMs()).toBe(2_500)
  })

  it('clamps below 1s up to the 1s minimum', () => {
    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = '0.1'
    expect(resolvePollIntervalMs()).toBe(1_000)
  })

  it('clamps above 5min down to the 5min maximum', () => {
    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = '3600'
    expect(resolvePollIntervalMs()).toBe(5 * 60 * 1_000)
  })

  it('falls back to the default on garbage values rather than NaN-ing the interval', () => {
    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = 'not-a-number'
    expect(resolvePollIntervalMs()).toBe(5_000)

    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = '-5'
    expect(resolvePollIntervalMs()).toBe(5_000)

    process.env.NOTIFICATION_POLL_INTERVAL_SECONDS = ''
    expect(resolvePollIntervalMs()).toBe(5_000)
  })
})
