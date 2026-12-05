/**
 * Slack dispatcher integration test — exercises the generic outbox
 * dispatcher loop against a stub Slack outbox + transport so the
 * end-to-end "claim → dispatch → settle" path is pinned without
 * touching Mongo.
 *
 * The interesting bits are:
 *   - 429 with retryAfter → outbox `markFailed` receives the suggested
 *     backoff (the dispatcher honors `DispatchOutcome.retryAfterSeconds`)
 *   - dead-letter after MAX_DELIVERY_ATTEMPTS — driven by repeated
 *     `failed` outcomes
 *   - sent outcome → `markSent`
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const transportMock = vi.hoisted(() => ({
  dispatch: vi.fn<(...a: unknown[]) => Promise<{ kind: string; reason?: string; retryAfterSeconds?: number }>>(),
}))

vi.mock('../transports/slack.js', () => ({
  slackTransport: {
    name: 'slack',
    dispatch: transportMock.dispatch,
  },
}))

const outboxRepoMock = vi.hoisted(() => ({
  enqueue: vi.fn(),
  claimOne: vi.fn(),
  findPending: vi.fn(),
  markSent: vi.fn<(...a: unknown[]) => Promise<void>>(),
  markFailed: vi.fn<(...a: unknown[]) => Promise<'retrying' | 'dead' | 'missing'>>(),
  markDead: vi.fn<(...a: unknown[]) => Promise<void>>(),
  findById: vi.fn(),
}))

vi.mock('@server/domain/slack/outbox/index.js', () => outboxRepoMock)

import { dispatchOne } from '../slackDispatcher.js'

const baseRow = {
  _id: 'sout-1',
  transport: 'slack' as const,
  workspaceId: 'ws-1',
  integrationId: 'int-1',
  eventType: 'run.failed' as const,
  applicationId: 'app-1',
  variantId: 'var-1',
  severity: 'warning' as const,
  payload: {},
  status: 'inFlight' as const,
  attempts: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
}

beforeEach(() => {
  transportMock.dispatch.mockReset()
  outboxRepoMock.markSent.mockReset()
  outboxRepoMock.markSent.mockResolvedValue(undefined)
  outboxRepoMock.markFailed.mockReset()
  outboxRepoMock.markFailed.mockResolvedValue('retrying')
  outboxRepoMock.markDead.mockReset()
  outboxRepoMock.markDead.mockResolvedValue(undefined)
})

describe('slack dispatcher — settle outcomes', () => {
  it('calls markSent when the transport returns sent', async () => {
    transportMock.dispatch.mockResolvedValue({ kind: 'sent' })
    const result = await dispatchOne(baseRow)
    expect(result).toBe('sent')
    expect(outboxRepoMock.markSent).toHaveBeenCalledWith('sout-1')
  })

  it('calls markDead when the transport returns dead', async () => {
    transportMock.dispatch.mockResolvedValue({ kind: 'dead', reason: 'channel gone' })
    const result = await dispatchOne(baseRow)
    expect(result).toBe('dead')
    expect(outboxRepoMock.markDead).toHaveBeenCalledWith('sout-1', 'channel gone')
  })

  it('calls markFailed with the transport-suggested retryAfter on 429', async () => {
    transportMock.dispatch.mockResolvedValue({
      kind: 'failed',
      reason: 'slack rate-limited',
      retryAfterSeconds: 90,
    })
    outboxRepoMock.markFailed.mockResolvedValue('retrying')

    const result = await dispatchOne(baseRow)
    expect(result).toBe('retrying')
    expect(outboxRepoMock.markFailed).toHaveBeenCalledWith(
      'sout-1',
      'slack rate-limited',
      90,
    )
  })

  it('falls back to the dispatcher curve when transport omits retryAfter', async () => {
    transportMock.dispatch.mockResolvedValue({
      kind: 'failed',
      reason: 'unknown slack error',
    })

    await dispatchOne(baseRow)

    // The curve starts at 30s for attempts=0 (the first failure).
    expect(outboxRepoMock.markFailed).toHaveBeenCalledWith(
      'sout-1',
      'unknown slack error',
      30,
    )
  })

  it('settles to dead via markFailed when the outbox reports the attempt cap was reached', async () => {
    transportMock.dispatch.mockResolvedValue({
      kind: 'failed',
      reason: 'persistent issue',
    })
    // Simulate the outbox reporting that this was the final attempt.
    outboxRepoMock.markFailed.mockResolvedValue('dead')

    const result = await dispatchOne(baseRow)
    // The generic dispatcher passes the outbox's outcome back to the
    // caller — 'dead' here means the row exceeded MAX_DELIVERY_ATTEMPTS.
    expect(result).toBe('dead')
  })
})
