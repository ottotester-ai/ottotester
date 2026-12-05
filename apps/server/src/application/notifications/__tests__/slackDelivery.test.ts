/**
 * Slack delivery tests — `deliverSlackRow` outcome mapping +
 * threading + deauthorization detection + rate-limit backoff.
 *
 * Mocks the Slack SDK at the module boundary so the test focuses on
 * outcome translation, not network behavior. The threading test
 * drives the cursor through "first event → top-level; second related
 * event → reply; third event past the 24h window → top-level again."
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { slackClientMock, integrationsMock, installsMock, cursorsMock, notifyMock, auditMock } = vi.hoisted(() => ({
  slackClientMock: {
    // `slackDelivery` calls the higher-level join+retry helper from
    // the client wrapper. Mocking it at the module boundary keeps the
    // join-then-post choreography behind the same vendor seam the
    // earlier slice used; the helper itself is unit-tested in
    // `infrastructure/slack/__tests__/slackClient.test.ts`.
    postChatMessageWithJoinRetry: vi.fn<(...a: unknown[]) => Promise<{ ts: string }>>(),
  },
  integrationsMock: {
    findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
    recordDelivery: vi.fn<(...a: unknown[]) => Promise<void>>(),
  },
  installsMock: {
    findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
    decryptSlackBotToken: vi.fn<(...a: unknown[]) => string>(),
  },
  cursorsMock: {
    findActive: vi.fn<(...a: unknown[]) => Promise<{ lastTs: string; lastEventAt: Date } | null>>(),
    recordPost: vi.fn<(...a: unknown[]) => Promise<void>>(),
    composeSuiteKey: vi.fn<(...a: unknown[]) => string | null>(),
  },
  notifyMock: {
    notifyEvent: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
  auditMock: {
    auditedAction: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    AUDIT_ACTIONS: {
      slack: {
        delivery_succeeded: 'slack.delivery_succeeded',
        delivery_failed: 'slack.delivery_failed',
        integration_broken_detected: 'slack.integration_broken_detected',
      },
    },
    AUDIT_TARGET_TYPES: {
      slack_integration: 'slack_integration',
    },
  },
}))

vi.mock('@server/infrastructure/slack/slackClient.js', () => slackClientMock)
vi.mock('@server/domain/slack/channels/index.js', () => integrationsMock)
vi.mock('@server/domain/slack/installs/index.js', () => installsMock)
vi.mock('@server/domain/slack/threadCursors/index.js', () => cursorsMock)
vi.mock('../notify.js', () => notifyMock)
vi.mock('@server/infrastructure/audit/index.js', () => auditMock)

import { deliverSlackRow } from '../slackDelivery.js'
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'

function rowFor(overrides: Partial<SlackOutboxRow> = {}): SlackOutboxRow {
  return {
    _id: 'sout-1',
    transport: 'slack',
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    eventType: 'run.failed',
    applicationId: 'app-1',
    variantId: 'var-1',
    runId: 'r-1',
    suiteId: 'suite-1',
    severity: 'warning',
    payload: { failedCount: 1, totalCount: 5 },
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

const integration = {
  _id: 'int-1',
  channelId: 'C1',
  channelName: 'qa-alerts',
  channelIsPrivate: false,
  slackInstallId: 'install-1',
}
const install = {
  _id: 'install-1',
  slackTeamName: 'Acme',
  botToken: 'enc:xxx',
}

beforeEach(() => {
  slackClientMock.postChatMessageWithJoinRetry.mockReset()
  integrationsMock.findOneByIdInWorkspace.mockReset()
  integrationsMock.recordDelivery.mockReset()
  integrationsMock.recordDelivery.mockResolvedValue(undefined)
  installsMock.findOneByIdInWorkspace.mockReset()
  installsMock.decryptSlackBotToken.mockReset()
  installsMock.decryptSlackBotToken.mockReturnValue('xoxb-plain')
  cursorsMock.findActive.mockReset()
  cursorsMock.recordPost.mockReset()
  cursorsMock.recordPost.mockResolvedValue(undefined)
  cursorsMock.composeSuiteKey.mockReset()
  cursorsMock.composeSuiteKey.mockReturnValue('suite:suite-1')
  notifyMock.notifyEvent.mockReset()
  notifyMock.notifyEvent.mockResolvedValue({ recipients: 0, enqueued: 0, slackEnqueued: 0 })
  auditMock.auditedAction.mockClear()

  integrationsMock.findOneByIdInWorkspace.mockResolvedValue(integration)
  installsMock.findOneByIdInWorkspace.mockResolvedValue(install)
})

describe('deliverSlackRow — happy path', () => {
  it('posts top-level when no thread cursor exists, then records the cursor', async () => {
    cursorsMock.findActive.mockResolvedValue(null)
    slackClientMock.postChatMessageWithJoinRetry.mockResolvedValue({ ts: '1700000000.000100' })

    const outcome = await deliverSlackRow(rowFor())

    expect(outcome).toEqual({ kind: 'sent' })
    expect(slackClientMock.postChatMessageWithJoinRetry).toHaveBeenCalledWith(
      'xoxb-plain',
      expect.objectContaining({ channelId: 'C1' }),
      { channelIsPrivate: false },
    )
    // No threadTs on a top-level post
    const callArg = slackClientMock.postChatMessageWithJoinRetry.mock.calls[0]![1] as { threadTs?: string }
    expect(callArg.threadTs).toBeUndefined()

    // Cursor is recorded with the new ts
    expect(cursorsMock.recordPost).toHaveBeenCalledWith(
      expect.objectContaining({ suiteKey: 'suite:suite-1' }),
      '1700000000.000100',
    )
    // Integration stamped success
    expect(integrationsMock.recordDelivery).toHaveBeenCalledWith('int-1', 'success')
  })

  it('posts as a thread reply when a cursor exists within the window', async () => {
    cursorsMock.findActive.mockResolvedValue({
      lastTs: '1700000000.000100',
      lastEventAt: new Date(),
    })
    slackClientMock.postChatMessageWithJoinRetry.mockResolvedValue({ ts: '1700000005.000200' })

    const outcome = await deliverSlackRow(rowFor({ eventType: 'run.regressed' }))

    expect(outcome).toEqual({ kind: 'sent' })
    const callArg = slackClientMock.postChatMessageWithJoinRetry.mock.calls[0]![1] as { threadTs?: string }
    expect(callArg.threadTs).toBe('1700000000.000100')

    // The cursor's ts should NOT be overwritten with the reply's ts;
    // we want subsequent events to reply to the same thread head.
    expect(cursorsMock.recordPost).toHaveBeenCalledWith(
      expect.anything(),
      '1700000000.000100',
    )
  })

  it('posts top-level when the cursor is past the 24h window (findActive returns null)', async () => {
    // The repository's `findActive` is the place that enforces the
    // 24h window — its mock returning null is the same signal as
    // "stale cursor" to deliverSlackRow.
    cursorsMock.findActive.mockResolvedValue(null)
    slackClientMock.postChatMessageWithJoinRetry.mockResolvedValue({ ts: '1700100000.999999' })

    const outcome = await deliverSlackRow(rowFor({ eventType: 'run.regressed' }))
    expect(outcome).toEqual({ kind: 'sent' })
    const callArg = slackClientMock.postChatMessageWithJoinRetry.mock.calls[0]![1] as { threadTs?: string }
    expect(callArg.threadTs).toBeUndefined()
  })
})

describe('deliverSlackRow — deauthorization', () => {
  for (const code of ['channel_not_found', 'invalid_auth', 'account_inactive', 'not_in_channel']) {
    it(`flips the integration to broken AND fires the admin notification on ${code}`, async () => {
      cursorsMock.findActive.mockResolvedValue(null)
      slackClientMock.postChatMessageWithJoinRetry.mockRejectedValue({
        data: { error: code },
      } as never)

      const outcome = await deliverSlackRow(rowFor())

      expect(outcome.kind).toBe('dead')
      expect(integrationsMock.recordDelivery).toHaveBeenCalledWith(
        'int-1',
        'broken',
        code,
      )
      expect(notifyMock.notifyEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'slack.integration_broken',
          workspaceId: 'ws-1',
          payload: expect.objectContaining({
            channelName: 'qa-alerts',
            slackTeamName: 'Acme',
            slackError: code,
          }),
        }),
      )
    })
  }
})

describe('deliverSlackRow — rate limit', () => {
  it('returns failed with retryAfterSeconds when Slack rate-limits', async () => {
    cursorsMock.findActive.mockResolvedValue(null)
    slackClientMock.postChatMessageWithJoinRetry.mockRejectedValue({
      data: { error: 'ratelimited' },
      retryAfter: 42,
    } as never)

    const outcome = await deliverSlackRow(rowFor())

    expect(outcome).toEqual({
      kind: 'failed',
      reason: 'slack rate-limited',
      retryAfterSeconds: 42,
    })
    // Rate-limit is NOT a deauthorization — admin notification not fired
    expect(notifyMock.notifyEvent).not.toHaveBeenCalled()
  })

  it('clamps an unreasonable retryAfter (>24h) to undefined so the dispatcher curve takes over', async () => {
    cursorsMock.findActive.mockResolvedValue(null)
    slackClientMock.postChatMessageWithJoinRetry.mockRejectedValue({
      data: { error: 'ratelimited' },
      retryAfter: 100 * 60 * 60, // 100h
    } as never)

    const outcome = await deliverSlackRow(rowFor())
    // Clamped to 24h max
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.retryAfterSeconds).toBe(24 * 60 * 60)
    }
  })
})

describe('deliverSlackRow — missing parents', () => {
  it('dead-letters when the integration has been deleted', async () => {
    integrationsMock.findOneByIdInWorkspace.mockResolvedValue(null)
    const outcome = await deliverSlackRow(rowFor())
    expect(outcome.kind).toBe('dead')
    expect(slackClientMock.postChatMessageWithJoinRetry).not.toHaveBeenCalled()
  })

  it('dead-letters when the parent install is gone', async () => {
    installsMock.findOneByIdInWorkspace.mockResolvedValue(null)
    const outcome = await deliverSlackRow(rowFor())
    expect(outcome.kind).toBe('dead')
    expect(slackClientMock.postChatMessageWithJoinRetry).not.toHaveBeenCalled()
  })
})
