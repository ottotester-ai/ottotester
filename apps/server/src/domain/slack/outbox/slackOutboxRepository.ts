/**
 * slackOutboxRepository — channel-specific binding of the generic
 * outbox factory to the `SlackOutbox` collection.
 *
 * All claim/lease/backoff/DLQ mechanics live in
 * `@server/domain/outbox/index.js`. This module overlays the
 * Slack-typed `EnqueueInput` (so callers building rows from the Slack
 * delivery surface get the channel-specific FK columns typed at the
 * seam) and re-exports the generic functions verbatim.
 *
 * Mirrors `notificationOutboxRepository` and the CI-webhook channel's
 * webhook outbox repository — same pattern, different row shape.
 */
import {
  SlackOutbox,
  type SlackOutboxRow,
} from '@server/db/models/SlackOutbox.js'
import {
  createOutboxRepository,
  MAX_DELIVERY_ATTEMPTS,
  type MarkFailedOutcome,
  type OutboxStatus,
} from '@server/domain/outbox/index.js'
import type {
  NotificationEventType,
  NotificationSeverity,
} from '@server/db/models/Notification.js'

const repo = createOutboxRepository<SlackOutboxRow>(SlackOutbox)

export type { SlackOutboxRow, OutboxStatus, MarkFailedOutcome }
export { MAX_DELIVERY_ATTEMPTS }

/** Input shape for enqueueing a Slack delivery row. One row per
 * (channel × event × matched routing rule). The composer + transport
 * derive the Block Kit payload at dispatch time; the enqueue site
 * just records the event metadata that pins which composer fires. */
export interface EnqueueInput {
  workspaceId: string
  integrationId: string
  eventType: NotificationEventType
  applicationId: string
  variantId: string
  runId?: string
  suiteId?: string
  runOrigin?: string
  severity: NotificationSeverity
  /** Raw event payload — the composer reads this at dispatch time to
   * produce the headline + summary. Snapshotting at enqueue time
   * keeps the row self-contained: a downstream re-render (e.g. for
   * a manual replay) sees the same data the original post did. */
  payload: Record<string, unknown>
}

export async function enqueue(input: EnqueueInput): Promise<SlackOutboxRow> {
  return repo.enqueue({ ...input, transport: 'slack' })
}

export const claimOne = repo.claimOne
export const findPending = repo.findPending
export const markSent = repo.markSent
export const markFailed = repo.markFailed
export const markDead = repo.markDead
export const findById = repo.findById

/** Test/dev helper for deterministic state in integration tests. */
export async function _deleteAllForIntegrationInTests(
  integrationId: string,
): Promise<void> {
  await SlackOutbox.deleteMany({ integrationId })
}
