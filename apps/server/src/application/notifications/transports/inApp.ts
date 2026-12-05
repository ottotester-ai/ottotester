/**
 * In-app transport — real implementation (ADR 0012).
 *
 * Looks up the event-specific renderer, produces title/body/
 * deepLinkPath, and writes a row to the `Notification` collection
 * (the user-visible feed the bell-icon dropdown reads from).
 *
 * Failure modes:
 *   - Renderer throws → caught by the dispatcher's outer try, treated
 *     as a transient failure. Should never happen in practice
 *     (renderers are pure functions of the payload) but if it does,
 *     a retry won't help — the bug is in the renderer. Operator
 *     signal comes via the dispatcher's error log; the row hits
 *     `dead` after MAX_DELIVERY_ATTEMPTS.
 *   - createFromOutbox throws (Mongo down) → caught by dispatcher,
 *     treated as transient. Lease elapses, another tick retries.
 */
import type { Transport } from './types.js'
import * as notificationRepo from '@server/domain/notifications/notificationRepository.js'
import { getRenderer } from '../events/index.js'

export const inAppTransport: Transport = {
  name: 'inApp',
  async dispatch(row) {
    const renderer = getRenderer(row.eventType)
    const rendered = renderer(row)

    await notificationRepo.createFromOutbox({
      userId: row.userId,
      eventType: row.eventType,
      severity: row.severity,
      title: rendered.title,
      body: rendered.body,
      deepLinkPath: rendered.deepLinkPath,
      payload: row.payload,
      workspaceId: row.workspaceId,
      applicationId: row.applicationId,
      variantId: row.variantId,
      runId: row.runId,
      testCaseId: row.testCaseId,
      agentRunId: row.agentRunId,
    })

    return { kind: 'sent' }
  },
}
