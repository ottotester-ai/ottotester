/**
 * In-app transport: renders + calls createFromOutbox.
 *
 * The transport is a thin orchestrator between the renderer and the
 * notification repo; the tests assert it passes the rendered fields
 * + FK columns + payload through correctly.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { notifRepoMock } = vi.hoisted(() => ({
  notifRepoMock: {
    createFromOutbox: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
}))
vi.mock('@server/domain/notifications/notificationRepository.js', () => notifRepoMock)

import { inAppTransport } from '../transports/inApp.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

const baseRow: NotificationOutboxRow = {
  _id: 'outbox-1',
  userId: 'u-1',
  eventType: 'run.failed',
  transport: 'inApp',
  severity: 'warning',
  payload: { failedCount: 2, totalCount: 5, applicationName: 'Acme' },
  status: 'inFlight',
  attempts: 0,
  workspaceId: 'w-1',
  applicationId: 'a-1',
  variantId: 'v-1',
  runId: 'r-1',
  createdAt: new Date(),
  updatedAt: new Date(),
}

beforeEach(() => {
  notifRepoMock.createFromOutbox.mockReset()
  notifRepoMock.createFromOutbox.mockResolvedValue({ _id: 'notif-1' })
})

describe('inAppTransport', () => {
  it('returns sent and writes a feed row with rendered title/body/deepLinkPath', async () => {
    const outcome = await inAppTransport.dispatch(baseRow)

    expect(outcome).toEqual({ kind: 'sent' })
    expect(notifRepoMock.createFromOutbox).toHaveBeenCalledTimes(1)

    const arg = notifRepoMock.createFromOutbox.mock.calls[0]![0] as Record<string, unknown>
    expect(arg).toMatchObject({
      userId: 'u-1',
      eventType: 'run.failed',
      severity: 'warning',
      workspaceId: 'w-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      runId: 'r-1',
    })
    // Rendered fields populated by the renderer.
    expect(arg.title).toEqual(expect.stringContaining('failed'))
    expect(arg.body).toBe('2 of 5 tests failed')
    expect(arg.deepLinkPath).toBe('/workspaces/w-1/variants/v-1/runs/r-1')
    // Payload passed through verbatim so a future renderer change can
    // re-render against the same data.
    expect(arg.payload).toEqual(baseRow.payload)
  })

  it('lets repo errors bubble (caught by the dispatcher, not the transport)', async () => {
    notifRepoMock.createFromOutbox.mockRejectedValueOnce(new Error('mongo down'))
    await expect(inAppTransport.dispatch(baseRow)).rejects.toThrow('mongo down')
  })
})
