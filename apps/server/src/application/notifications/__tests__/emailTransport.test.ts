/**
 * Email transport: lookup user → render → sendEmail.
 *
 * The transport is a thin orchestrator. Tests cover:
 *   - happy path: returns 'sent', sendEmail called with rendered fields
 *   - user not found → 'dead'
 *   - user without an email → 'dead'
 *   - EMAIL_FROM-not-set error → 'dead' (config miss, no retry)
 *   - any other thrown error → 'failed' (transient)
 *   - email off → 'dead' before anything is rendered or built
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { userRepoMock, sendEmailMock, canSendMock, attachmentsBuilderMock } = vi.hoisted(() => ({
  userRepoMock: {
    findUsersByIds: vi.fn<(...a: unknown[]) => Promise<Map<string, unknown>>>(),
  },
  sendEmailMock: vi.fn<(...a: unknown[]) => Promise<void>>(),
  canSendMock: vi.fn<() => boolean>(),
  attachmentsBuilderMock: vi.fn<(...a: unknown[]) => Promise<unknown[]>>(),
}))
vi.mock('@server/infrastructure/auth/userRepository.js', () => userRepoMock)
vi.mock('@server/infrastructure/email/transport.js', () => ({
  sendEmail: sendEmailMock,
  canSend: canSendMock,
}))
// Stub the attachment-builder registry so tests can simulate a
// registered builder without pulling in the real PDF stack
// (Chromium + snapshots + Mongo). Only `run.completed` is wired
// to the mock; other events get null (= no builder), preserving
// the transport's no-attachment behavior in those tests.
vi.mock('../events/email/attachments/index.js', () => ({
  getAttachmentsBuilder: (eventType: string) =>
    eventType === 'run.completed' ? attachmentsBuilderMock : null,
}))

import { emailTransport } from '../transports/email.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

const baseRow: NotificationOutboxRow = {
  _id: 'outbox-1',
  userId: 'u-1',
  eventType: 'run.failed',
  transport: 'email',
  severity: 'warning',
  payload: { failedCount: 2, totalCount: 5, applicationName: 'Acme' },
  status: 'inFlight',
  attempts: 0,
  workspaceId: 'w-1',
  runId: 'r-1',
  createdAt: new Date(),
  updatedAt: new Date(),
}

beforeEach(() => {
  userRepoMock.findUsersByIds.mockReset()
  sendEmailMock.mockReset()
  sendEmailMock.mockResolvedValue(undefined)
  attachmentsBuilderMock.mockReset()
  canSendMock.mockReset()
  canSendMock.mockReturnValue(true)
})

describe('emailTransport', () => {
  it('sends and returns sent on the happy path', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )

    const outcome = await emailTransport.dispatch(baseRow)

    expect(outcome).toEqual({ kind: 'sent' })
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const sendArg = sendEmailMock.mock.calls[0]![0] as Record<string, unknown>
    expect(sendArg.to).toBe('alice@example.com')
    expect(sendArg.subject).toEqual(expect.stringContaining('failed'))
    expect((sendArg.html as string).length).toBeGreaterThan(0)
    expect((sendArg.text as string).length).toBeGreaterThan(0)
  })

  it('returns dead when the user no longer exists', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(new Map())

    const outcome = await emailTransport.dispatch(baseRow)

    expect(outcome).toEqual({ kind: 'dead', reason: 'user not found' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns dead when the user has no email address', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: '' }]]),
    )

    const outcome = await emailTransport.dispatch(baseRow)

    expect(outcome).toEqual({ kind: 'dead', reason: 'user has no email address' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('returns dead when EMAIL_FROM is not set in prod (config miss)', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )
    sendEmailMock.mockRejectedValueOnce(new Error('[email] EMAIL_FROM not set; refusing to send in production'))

    const outcome = await emailTransport.dispatch(baseRow)

    expect(outcome.kind).toBe('dead')
    if (outcome.kind === 'dead') {
      expect(outcome.reason).toMatch(/EMAIL_FROM not set/)
    }
  })

  it('returns failed (transient) for any other thrown error', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )
    sendEmailMock.mockRejectedValueOnce(new Error('SES throttled'))

    const outcome = await emailTransport.dispatch(baseRow)

    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.reason).toBe('SES throttled')
    }
  })

  // ── Attachment-builder branch ────────────────────────────────────

  it('invokes the attachment builder + passes attachments to sendEmail when one is registered', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )
    const fakeAttachment = {
      filename: 'report.pdf',
      contentType: 'application/pdf',
      content: Buffer.from('%PDF-fake'),
    }
    attachmentsBuilderMock.mockResolvedValueOnce([fakeAttachment])

    const outcome = await emailTransport.dispatch({
      ...baseRow,
      eventType: 'run.completed',
    })

    expect(outcome.kind).toBe('sent')
    expect(attachmentsBuilderMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [fakeAttachment] }),
    )
  })

  it('skips attachments + still sends the email when the builder throws', async () => {
    // Attachment-render failures (Chromium crash, timeout, missing
    // bytes) MUST NOT dead-letter the notification row. The body
    // is still useful — log + send without attachment.
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )
    attachmentsBuilderMock.mockRejectedValueOnce(new Error('chromium crashed'))

    const outcome = await emailTransport.dispatch({
      ...baseRow,
      eventType: 'run.completed',
    })

    expect(outcome.kind).toBe('sent')
    const callArgs = sendEmailMock.mock.calls[0]![0] as { attachments?: unknown }
    expect(callArgs.attachments).toBeUndefined()
  })

  it('does NOT invoke an attachment builder for events without one registered', async () => {
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )

    await emailTransport.dispatch(baseRow) // run.failed — no builder

    expect(attachmentsBuilderMock).not.toHaveBeenCalled()
    const callArgs = sendEmailMock.mock.calls[0]![0] as { attachments?: unknown }
    expect(callArgs.attachments).toBeUndefined()
  })

  it('returns dead without rendering or building a PDF when email is off', async () => {
    canSendMock.mockReturnValue(false)
    userRepoMock.findUsersByIds.mockResolvedValue(
      new Map([['u-1', { id: 'u-1', email: 'alice@example.com' }]]),
    )

    const outcome = await emailTransport.dispatch({ ...baseRow, eventType: 'run.completed' })

    expect(outcome).toEqual({ kind: 'dead', reason: 'email is off' })
    expect(userRepoMock.findUsersByIds).not.toHaveBeenCalled()
    expect(attachmentsBuilderMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})
