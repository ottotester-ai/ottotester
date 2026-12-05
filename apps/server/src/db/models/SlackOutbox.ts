/**
 * SlackOutbox — Slack-channel binding of the generic outbox primitive.
 *
 * One row per `(integration × event × matched routing rule)`. The
 * Slack dispatcher polls this collection and POSTs each row's payload
 * (Block Kit) to Slack via `chat.postMessage` against the parent
 * install's bot token.
 *
 * Why a separate outbox per channel (vs reusing NotificationOutbox):
 *   - The notification outbox row is per-USER (the email + in-app
 *     transports read `userId`). Slack delivery is per-CHANNEL — one
 *     event resolves to at most one row per integration. Reusing
 *     `userId` for `integrationId` would muddle two distinct
 *     semantics in one shape.
 *   - Per-channel TTL: 7 days here (vs notifications' 30) — Slack
 *     posts are operationally noisier per event and the dispatch
 *     state is interesting for debugging only in a short window after
 *     the run finalized.
 *   - Per-channel rate-limit handling: Slack returns 429 with a
 *     `Retry-After` header. The transport surfaces this as
 *     `DispatchOutcome.failed.retryAfterSeconds`; the dispatcher's
 *     generic settle-on-failed path takes care of the requeue. Same
 *     pattern the CI webhook channel uses for receiver 429s.
 *
 * Channel-specific fields:
 *   - `workspaceId` — for cascade + scoping; rows under a hard-deleted
 *     workspace are cleaned up automatically.
 *   - `integrationId` — FK to `SlackIntegration._id`. The dispatcher
 *     resolves the channel id + parent install at delivery time so
 *     a token rotation between enqueue and post lands cleanly.
 *   - `eventType` — the notification event type. The composer
 *     registry is keyed on this.
 *   - `applicationId` + `variantId` — the FK pair the routing rule
 *     matched. Snapshotted so a later rule edit (events Map change)
 *     doesn't suppress an already-enqueued post that was already
 *     resolved against the prior rule shape.
 *   - `suiteId` — the suite the run belongs to, optional. Threading
 *     cursor (see `SlackThreadCursor`) keys on suite when present so
 *     a regression on the same suite threads under the failure
 *     message; defaults to `runOrigin` when suite is absent.
 *   - `runOrigin` — the fallback threading key when suiteId is empty
 *     (`schedule.dispatch_failed` doesn't carry a suite, but a
 *     scheduled run name is still threadable per channel).
 *   - `severity` — the renderer reads this for headline framing.
 *
 * Layering: imported only by
 * `domain/slack/outbox/slackOutboxRepository.ts` per ADR 0008. The
 * application-layer dispatcher and transport go through the
 * repository's public API.
 */
import mongoose, { Schema } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'
import {
  applyOutboxBaseSchema,
  type OutboxRow,
} from '@server/domain/outbox/index.js'
import type {
  NotificationEventType,
  NotificationSeverity,
} from './Notification.js'

export type SlackOutboxTransport = 'slack'

/** Slack outbox row — channel-specific overlay on the generic
 * `OutboxRow` base. The generic `transport` field is always `'slack'`
 * for now. */
export interface SlackOutboxRow extends OutboxRow {
  transport: SlackOutboxTransport
  workspaceId: string
  /** FK to `SlackIntegration._id`. The dispatcher loads the live row
   * at delivery time so the latest `channelId` + `slackInstallId` are
   * used; if the integration has been deleted between enqueue and
   * dispatch the row is dropped as `dead` ("integration gone"). */
  integrationId: string
  eventType: NotificationEventType
  /** Routing rule's (applicationId, variantId) snapshot. The
   * dispatcher does NOT re-resolve the routing rule at delivery time;
   * resolution happens once at enqueue time. Snapshotting prevents a
   * mid-window rule edit from surprising the in-flight post. */
  applicationId: string
  variantId: string
  /** Run id, when the event is a run terminal event. Composers read
   * this to build the deep link back into the OttoTester run-detail
   * page. Sparse — `schedule.dispatch_failed` has no run id (the
   * dispatch never produced one). */
  runId?: string
  /** Threading cursor key — the suite the run belongs to. When absent
   * (`schedule.dispatch_failed`), the dispatcher falls back to
   * `runOrigin` for keying. */
  suiteId?: string
  /** Secondary threading key — scheduled-run identifier when suiteId
   * is absent. */
  runOrigin?: string
  /** Bell-icon severity (also used by the composer for headline
   * framing). */
  severity: NotificationSeverity
}


const SlackOutboxSchema = new Schema<SlackOutboxRow>(
  {
    _id: { type: String, default: () => randomUUID() },
    workspaceId: WORKSPACE_ID_FIELD,
    integrationId: { type: String, required: true, index: true },
    eventType: { type: String, required: true },
    applicationId: { type: String, required: true },
    variantId: { type: String, required: true },
    runId: { type: String },
    suiteId: { type: String },
    runOrigin: { type: String },
    severity: {
      type: String,
      enum: ['info', 'warning', 'critical'],
      required: true,
    },
  },
  { timestamps: true },
)

// Generic outbox fields (status, attempts, retryAfter, leaseExpiresAt,
// sentAt, failureReason, payload, transport) + the dispatcher claim
// index.
applyOutboxBaseSchema(SlackOutboxSchema)

// TTL on createdAt — 7 days. Tighter than notifications (30) because
// Slack rows are operationally noisier per run terminal event and the
// dispatch state is only interesting for debugging in the short
// window after the run.
SlackOutboxSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60 },
)

export const SlackOutbox = mongoose.model<SlackOutboxRow>(
  'SlackOutbox',
  SlackOutboxSchema,
)
