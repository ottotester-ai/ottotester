/**
 * notifyEvent — metadata-driven fan-out.
 *
 * Replaces the older notifyWorkspaceMembers tests. The fan-out
 * shape didn't change (per-recipient notify + per-user errors don't
 * stop the broadcast); what changed is recipient resolution — now
 * driven by the event's scope from `events/metadata.ts`, not by a
 * hardcoded workspace-members lookup.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { recipientsMock, prefRepoMock, outboxRepoMock, slackFanoutMock } = vi.hoisted(() => ({
  recipientsMock: {
    resolveScopedRecipients: vi.fn<(...a: unknown[]) => Promise<string[]>>(),
    resolveWorkspaceMemberUserIds: vi.fn<(...a: unknown[]) => Promise<string[]>>(),
  },
  prefRepoMock: {
    resolveForEvent: vi.fn<(...a: unknown[]) => Promise<{ inApp: boolean; email: boolean }>>(),
  },
  outboxRepoMock: {
    enqueue: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
  slackFanoutMock: {
    enqueueSlackForEvent: vi.fn<(...a: unknown[]) => Promise<{ channelsEvaluated: number; rowsEnqueued: number; channelsDroppedNoRoute: number; channelsDroppedEventOff: number }>>(),
  },
}))
vi.mock('../recipients.js', () => recipientsMock)
vi.mock('@server/domain/notifications/notificationPreferenceRepository.js', () => prefRepoMock)
vi.mock('@server/domain/notifications/notificationOutboxRepository.js', () => outboxRepoMock)
vi.mock('../slackFanout.js', () => slackFanoutMock)

import { notifyEvent } from '../notify.js'

beforeEach(() => {
  recipientsMock.resolveScopedRecipients.mockReset()
  prefRepoMock.resolveForEvent.mockReset()
  outboxRepoMock.enqueue.mockReset()
  outboxRepoMock.enqueue.mockResolvedValue({ _id: 'outbox-1' })
  slackFanoutMock.enqueueSlackForEvent.mockReset()
  // Default: Slack fan-out resolves to zero — the per-user fan-out
  // tests aren't asserting Slack behavior, so the noop default keeps
  // them clean. Slack-specific tests live in `slackFanout.test.ts`.
  slackFanoutMock.enqueueSlackForEvent.mockResolvedValue({
    channelsEvaluated: 0,
    rowsEnqueued: 0,
    channelsDroppedNoRoute: 0,
    channelsDroppedEventOff: 0,
  })
})

describe('notifyEvent', () => {
  it('looks up scope from metadata, fans out to scoped recipients only', async () => {
    // run.failed is workspace-scoped per metadata — pass workspaceId
    // and verify the resolver gets that scope + the context.
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['u-1', 'u-2', 'u-3'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })

    const result = await notifyEvent({
      workspaceId: 'w-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: { failedCount: 2 },
    })

    expect(result.recipients).toBe(3)
    expect(result.enqueued).toBe(3)
    // Resolver received the metadata scope object (workspace,
    // roles=admin/tester/reviewer) NOT a hardcoded workspace-only
    // shape.
    const scopeArg = recipientsMock.resolveScopedRecipients.mock.calls[0]![0] as { kind: string }
    expect(scopeArg.kind).toBe('workspace')
  })

  it('routes superadmin events to the superadmin scope (no workspaceId needed)', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['sa-1', 'sa-2'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: true })

    const result = await notifyEvent({
      eventType: 'agent.budget_tripped',
      severity: 'warning',
      payload: { agentName: 'planner' },
    })

    expect(result.recipients).toBe(2)
    expect(result.enqueued).toBe(4) // 2 users × 2 transports
    const scopeArg = recipientsMock.resolveScopedRecipients.mock.calls[0]![0] as { kind: string }
    expect(scopeArg.kind).toBe('superadmin')
  })

  it('passes creatorUserId for creatorAndTeam scope', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['scheduler', 'mate-1'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })

    await notifyEvent({
      eventType: 'schedule.dispatch_failed',
      severity: 'critical',
      workspaceId: 'w-1',
      creatorUserId: 'scheduler',
      payload: { scheduleName: 'Nightly' },
    })

    const ctxArg = recipientsMock.resolveScopedRecipients.mock.calls[0]![1] as Record<string, unknown>
    expect(ctxArg.creatorUserId).toBe('scheduler')
    expect(ctxArg.workspaceId).toBe('w-1')
  })

  it('passes orgId for org-scoped events', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['admin-1'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })

    await notifyEvent({
      eventType: 'member.invited',
      severity: 'info',
      orgId: 'org-1',
      payload: { invitedEmail: 'bob@example.com' },
    })

    const ctxArg = recipientsMock.resolveScopedRecipients.mock.calls[0]![1] as Record<string, unknown>
    expect(ctxArg.orgId).toBe('org-1')
  })

  it('continues the broadcast when one user errors', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['u-1', 'u-bad', 'u-3'])
    prefRepoMock.resolveForEvent
      .mockResolvedValueOnce({ inApp: true, email: false })
      .mockRejectedValueOnce(new Error('pref read failed'))
      .mockResolvedValueOnce({ inApp: true, email: false })

    const result = await notifyEvent({
      eventType: 'run.failed',
      severity: 'warning',
      workspaceId: 'w-1',
      payload: {},
    })

    expect(result.recipients).toBe(3)
    // u-1 + u-3 succeeded; u-bad skipped.
    expect(result.enqueued).toBe(2)
  })

  it('reports zero recipients gracefully when scope resolves to no one', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue([])

    const result = await notifyEvent({
      eventType: 'run.failed',
      severity: 'warning',
      workspaceId: 'w-1',
      payload: {},
    })

    expect(result).toEqual({ recipients: 0, enqueued: 0, slackEnqueued: 0 })
    expect(outboxRepoMock.enqueue).not.toHaveBeenCalled()
  })

  it('skips the users it is told to, and reports each one done after their notice is queued', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['sa-1', 'sa-2', 'sa-3'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })
    const order: string[] = []
    outboxRepoMock.enqueue.mockImplementation(async (row) => {
      order.push(`queued ${(row as { userId: string }).userId}`)
      return { _id: 'outbox-1' }
    })

    const result = await notifyEvent({
      eventType: 'release.available',
      severity: 'info',
      payload: { version: 'v1.1.11' },
      skipUserIds: new Set(['sa-2']),
      onRecipientNotified: async (userId) => {
        order.push(`recorded ${userId}`)
      },
    })

    expect(result.recipients).toBe(2)
    expect(order).toEqual(['queued sa-1', 'recorded sa-1', 'queued sa-3', 'recorded sa-3'])
  })

  it('does not report a user whose notice failed, and a failed report does not stop the rest', async () => {
    recipientsMock.resolveScopedRecipients.mockResolvedValue(['sa-1', 'sa-2', 'sa-3'])
    prefRepoMock.resolveForEvent.mockResolvedValue({ inApp: true, email: false })
    outboxRepoMock.enqueue.mockImplementation(async (row) => {
      if ((row as { userId: string }).userId === 'sa-2') throw new Error('write failed')
      return { _id: 'outbox-1' }
    })
    const recorded: string[] = []

    const result = await notifyEvent({
      eventType: 'release.available',
      severity: 'info',
      payload: {},
      onRecipientNotified: async (userId) => {
        if (userId === 'sa-1') throw new Error('record failed')
        recorded.push(userId)
      },
    })

    expect(recorded).toEqual(['sa-3'])
    expect(result.enqueued).toBe(2)
  })
})
