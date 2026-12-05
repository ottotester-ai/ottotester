/**
 * ciWebhookOutboxRepository — CI-channel binding of the generic
 * outbox factory to the `WebhookOutbox` collection.
 *
 * All claim/lease/backoff/DLQ mechanics live in
 * `@server/domain/outbox/index.js`. This module overlays the
 * channel-typed `EnqueueWebhookInput` (so the trigger hook gets the
 * webhook-specific fields typed at the seam) and re-exports the
 * generic functions verbatim — same shape as
 * `domain/notifications/notificationOutboxRepository.ts`.
 */
import {
  WebhookOutbox,
  type WebhookOutboxRow,
  type WebhookEvent,
} from '@server/db/models/WebhookOutbox.js'
import {
  createOutboxRepository,
  MAX_DELIVERY_ATTEMPTS,
  type MarkFailedOutcome,
  type OutboxStatus,
} from '@server/domain/outbox/index.js'

const repo = createOutboxRepository<WebhookOutboxRow>(WebhookOutbox)

export type {
  WebhookOutboxRow,
  WebhookEvent,
  OutboxStatus,
  MarkFailedOutcome,
}
export { MAX_DELIVERY_ATTEMPTS }

/** Input shape for enqueueing a single webhook outbox row. The trigger
 * hook builds one of these per (workspace integration × terminal event)
 * pair and calls `enqueue`. */
export interface EnqueueWebhookInput {
  workspaceId: string
  integrationId: string
  runId: string
  event: WebhookEvent
  /** Snapshot — the live integration's URL at enqueue time. */
  callbackUrl: string
  /** Plaintext — the schema setter encrypts before persisting. */
  secret: string
  /** Channel-specific event payload — runId, status, summary,
   * failingTests, buildTag, buildMetadata, etc. See ADR 0015 §
   * outbound delivery for the canonical shape. */
  payload: Record<string, unknown>
}

/** Persist a fresh pending row. Called from `application/ci/triggerHook.ts`. */
export async function enqueue(input: EnqueueWebhookInput): Promise<WebhookOutboxRow> {
  return repo.enqueue({ ...input, transport: 'webhook' })
}

export const claimOne = repo.claimOne
export const findPending = repo.findPending
export const markSent = repo.markSent
export const markFailed = repo.markFailed
export const markDead = repo.markDead
export const findById = repo.findById
