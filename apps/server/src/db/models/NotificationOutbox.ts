/**
 * NotificationOutbox — notification-channel binding of the generic
 * outbox primitive (ADR 0012; it rides on `domain/outbox`).
 *
 * The generic mechanics (status enum, claim/lease, backoff/DLQ
 * thresholds, dispatcher index) live in `domain/outbox/`. This file
 * owns the notification-specific shape: per-event FK columns for
 * deep-linking, severity, the `NotificationTransport` enum, and the
 * per-channel TTL retention. Every other channel (CI webhooks, future
 * Slack, etc.) defines its own model the same way without duplicating
 * the dispatch-state plumbing.
 *
 * Why per-channel collections (instead of one shared `Outbox` with a
 * channel discriminator):
 *   - Schemas stay clean — no optional-field bloat as new channels
 *     ship. Notification FK columns stay on notification rows; webhook
 *     integration refs stay on webhook rows.
 *   - Indexes don't overlap. The dispatcher's compound index is
 *     applied per collection; query plans are predictable.
 *   - Retention can vary per channel via the TTL on `createdAt`.
 *   - Cascade registration is straightforward — each scoped channel
 *     model registers under `db/scoped.ts` independently.
 *
 * Outbox-pattern provenance: keeping dispatch state on disk (vs an
 * in-process event emitter / inline send) makes the system durable
 * across crashes — a server restart between enqueue and send loses
 * nothing — and decouples user-facing API latency from SMTP/transport
 * latency. See ADR 0012 for the full rationale.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

import type { NotificationEventType, NotificationSeverity } from './Notification.js'
import {
  applyOutboxBaseSchema,
  type OutboxRow,
  type OutboxStatus,
  OUTBOX_STATUSES,
  LEASE_DURATION_MS,
  MAX_DELIVERY_ATTEMPTS,
} from '@server/domain/outbox/index.js'

// Re-export the generic primitives so existing consumers
// (`notificationOutboxRepository`, the dispatcher, tests) don't all
// need to repath their imports. New code should import from
// `@server/domain/outbox/index.js` directly.
export { OUTBOX_STATUSES, LEASE_DURATION_MS, MAX_DELIVERY_ATTEMPTS }
export type { OutboxStatus }

export const TRANSPORTS = ['email', 'inApp'] as const
export type NotificationTransport = (typeof TRANSPORTS)[number]

/** Plain-data shape of a notification outbox row. Extends the generic
 * `OutboxRow` with notification-specific fields. Used for query return
 * values and type-only references where a Mongoose Document isn't
 * needed.
 *
 * NB: the `transport` field is narrowed from the generic `string` to
 * `NotificationTransport` so type-safe transport name checks survive
 * the wrapping. */
export interface NotificationOutboxRow extends OutboxRow {
  transport: NotificationTransport
  userId: string
  eventType: NotificationEventType
  /** Same FK columns the feed entry will carry — the in-app transport
   * copies these onto the `Notification` row when it creates one.
   * The email transport reads them for deep-link rendering in the
   * email body. */
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
  testCaseId?: string
  agentRunId?: string
  severity: NotificationSeverity
}

export interface INotificationOutbox extends Document<string>, NotificationOutboxRow {}

const NotificationOutboxSchema = new Schema<NotificationOutboxRow>({
  _id: { type: String, default: () => randomUUID() },
  userId: { type: String, required: true },
  eventType: { type: String, required: true },
  workspaceId: { type: String },
  applicationId: { type: String },
  variantId: { type: String },
  runId: { type: String },
  testCaseId: { type: String },
  agentRunId: { type: String },
  severity: {
    type: String,
    enum: ['info', 'warning', 'critical'],
    required: true,
  },
}, { timestamps: true })

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim
// index. The schema-level `transport` field is loose-typed (string);
// we constrain to the notification-specific enum at the validation
// layer below for a clean error message on malformed inserts.
applyOutboxBaseSchema(NotificationOutboxSchema)
NotificationOutboxSchema.path('transport').validate(
  (value: string) => (TRANSPORTS as readonly string[]).includes(value),
  `transport must be one of: ${TRANSPORTS.join(', ')}`,
)

// TTL on createdAt — outbox rows auto-purge after 30 days. Hits ALL
// rows regardless of status; the dispatcher must move stuck pending
// rows to `dead` before the 30-day window via MAX_DELIVERY_ATTEMPTS
// (5 attempts × exponential backoff caps well under that), so this
// is safe in practice. Terminal (sent/dead) rows are the common
// case and benefit most from auto-purge.
NotificationOutboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })

export const NotificationOutbox = mongoose.model<NotificationOutboxRow>(
  'NotificationOutbox',
  NotificationOutboxSchema,
)
