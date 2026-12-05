/**
 * WebhookOutbox — CI-channel binding of the generic outbox primitive
 * (rides on `domain/outbox`).
 *
 * One row per `(run × terminal-or-progress event × integration)`. The
 * webhook dispatcher polls this collection and POSTs each row's
 * payload (HMAC-signed) to the integration's callbackUrl.
 *
 * **Channel-specific fields:**
 *   - `workspaceId` — for cascade + scoping; rows under a hard-deleted
 *     workspace are cleaned up automatically.
 *   - `integrationId` — FK to `CiIntegration._id`. Used by the
 *     dispatcher only as a back-reference for the `lastUsedAt`
 *     stamp + DLQ viewer linkage; secret + URL are snapshotted onto
 *     the row at enqueue time so a later integration delete doesn't
 *     strand the row mid-retry.
 *   - `runId` + `event` — for audit / DLQ inspection ("which run's
 *     completion failed to deliver?").
 *   - `callbackUrl` + `secret` — snapshotted at enqueue time. The
 *     secret is encrypted via the same `secretField.ts` envelope used
 *     by `CiIntegration.secret` so a database dump doesn't leak HMAC
 *     keys for in-flight rows.
 *
 * **Channel-specific retention:** 7 days (vs notifications' 30).
 * Webhook rows are operationally noisier — every run terminal event
 * fires one per integration — and the dispatch state is interesting
 * for debugging only for a short window after the run.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import { applyOutboxBaseSchema, type OutboxRow } from '@server/domain/outbox/index.js'
import { encryptSecret, decryptSecret } from '@server/infrastructure/crypto/secretField.js'

/** Lifecycle events the CI webhook channel emits. Matches the ADR
 * 0015 payload section — `run.started` is gated by integration
 * preference; the four terminal events always fire when an
 * integration is configured for the workspace.
 *
 * The string set is kept loose at the schema layer so a future
 * `run.regressed` or `run.cancelled-by-user` addition is a code-only
 * change (no schema migration). Validation lives at the enqueue
 * helper. */
export const WEBHOOK_EVENTS = [
  'run.started',
  'run.completed',
  'run.failed',
  'run.errored',
  'run.cancelled',
] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** Webhook outbox row — channel-specific overlay on the generic
 * `OutboxRow` base. The generic `transport` field is always
 * `'webhook'` for now; future Slack-relay-style transports under the
 * same outbox would set their own value. */
export interface WebhookOutboxRow extends OutboxRow {
  transport: 'webhook'
  workspaceId: string
  /** FK to `CiIntegration._id`. May reference a deleted integration
   * (in-flight rows survive deletion); use the snapshotted
   * `callbackUrl` + `secret` for delivery, not a fresh lookup. */
  integrationId: string
  runId: string
  event: WebhookEvent
  /** Snapshotted at enqueue time from the integration record. Survives
   * subsequent integration deletes/edits. */
  callbackUrl: string
  /** Snapshotted at enqueue time. Encrypted envelope per
   * `secretField.ts`. Decrypted via `decryptWebhookOutboxSecret` at
   * the moment of HMAC signing. */
  secret: string
}


const WebhookOutboxSchema = new Schema<WebhookOutboxRow>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  integrationId: { type: String, required: true, index: true },
  runId: { type: String, required: true, index: true },
  event: { type: String, required: true },
  callbackUrl: { type: String, required: true },
  secret: {
    type: String,
    required: true,
    set: (v: string) => encryptSecret(v) ?? '',
  },
}, { timestamps: true })

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim
// index. Schema-level transport is loose (string); the channel
// validates at the enqueue helper.
applyOutboxBaseSchema(WebhookOutboxSchema)

// TTL on createdAt — 7 days. Tighter than notifications (30) because
// webhook rows are operationally noisier per run and the dispatch
// state is only interesting for debugging in the short window after
// the run terminal event. The dispatcher's `MAX_DELIVERY_ATTEMPTS=5`
// × the longest backoff curve entry (24h) caps real-world row
// lifetime well under 7 days.
WebhookOutboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })

export const WebhookOutbox = mongoose.model<WebhookOutboxRow>('WebhookOutbox', WebhookOutboxSchema)

/** Explicit decryption seam for the row's snapshotted HMAC secret —
 * mirrors `decryptCiIntegrationSecret` on the live integration. The
 * schema getter does NOT auto-decrypt so a stray JSON serialization
 * doesn't leak the plaintext. Call from `webhookDelivery.ts` at the
 * moment of signing. */
export function decryptWebhookOutboxSecret(envelope: string): string {
  const plain = decryptSecret(envelope)
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new Error('[webhookOutbox] secret decrypt returned empty plaintext — refusing to sign with empty key')
  }
  return plain
}
