/**
 * SlackIntegration — one Slack channel destination under a parent
 * `SlackInstall`.
 *
 * The "destination row" the UI surfaces in the Notifications steady
 * state. Each row pairs a single Slack channel with the per-channel
 * event-subscription matrix (Slice 2 populates that matrix; Slice 1
 * leaves it empty by default).
 *
 * **What this record answers:** "For this OttoTester workspace, which
 * Slack channels should receive notifications, and which events fire
 * to each?"
 *
 * Cascade semantics: deleting the parent `SlackInstall` cascades over
 * its `SlackIntegration` rows (the destinations stop existing along
 * with the OAuth token they used to post). The cascade is owned by
 * the install repository's delete path so the cascade rule lives next
 * to the resource whose deletion triggers it.
 *
 * **Removed in Slice 3:** the legacy per-channel `eventSubscriptions`
 * Map. Routing is now exclusively via `SlackChannelRoutingRule` rows
 * keyed on `(integrationId, applicationId, variantId)`. The Slice 2.5
 * backfill materialized every channel's prior subscription map into
 * explicit per-(app, variant) rule rows; this slice drops the field.
 * Any residual data in the field is left in Mongo (Mongoose silently
 * ignores unknown collection keys on read); the legacy
 * `PUT .../subscriptions` route still returns 410 with a pointer at
 * the routing-rules surface.
 *
 * Layering: imported only by
 * `domain/slack/channels/slackIntegrationRepository.ts` per ADR
 * 0008. Routes / application code go through the repository.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'
import { WORKSPACE_ID_FIELD } from '@server/db/scoped.js'

export const SLACK_DELIVERY_STATUSES = ['success', 'broken'] as const
export type SlackDeliveryStatus = (typeof SLACK_DELIVERY_STATUSES)[number]

export interface ISlackIntegration extends Document<string> {
  _id: string
  workspaceId: string
  /** FK to `SlackInstall._id` — the install whose bot token posts into
   * this channel. Cascade on delete: see header note. */
  slackInstallId: string
  /** Slack channel id (e.g. "C0G9QF9GZ"). The stable handle the Slack
   * Web API takes; channel names CAN be renamed in Slack, channel ids
   * cannot. */
  channelId: string
  /** Channel name without the leading `#`, captured at add time. Used
   * for the UI pill (`# qa-alerts`); refreshed opportunistically on
   * channel-list fetch but isn't load-bearing — channelId is the
   * runtime handle. */
  channelName: string
  /** True if the channel was private at add time. Captured so the UI
   * can render the lock icon without re-fetching the channel list. */
  channelIsPrivate: boolean
  /** Last successful or attempted-and-failed Slack delivery. Drives
   * the steady-state "Last delivery: 12 minutes ago" caption + the
   * health badge. */
  lastDeliveryAt?: Date
  lastDeliveryStatus?: SlackDeliveryStatus
  /** Last error message from Slack's Web API when delivery failed
   * (e.g. `channel_not_found`, `not_in_channel`). Surfaced verbatim
   * in the steady-state row so the customer sees Slack's own
   * remediation guidance. */
  lastError?: string
  /** UserId of the OttoTester user who added this channel. Audit-row
   * complement to `installedBy` on the parent install. */
  addedBy: string
  createdAt: Date
  updatedAt: Date
}

const SlackIntegrationSchema = new Schema<ISlackIntegration>({
  _id: { type: String, default: () => randomUUID() },
  workspaceId: WORKSPACE_ID_FIELD,
  slackInstallId: { type: String, required: true, index: true },
  channelId: { type: String, required: true },
  channelName: { type: String, required: true },
  channelIsPrivate: { type: Boolean, required: true, default: false },
  lastDeliveryAt: { type: Date },
  lastDeliveryStatus: {
    type: String,
    enum: SLACK_DELIVERY_STATUSES as unknown as string[],
  },
  lastError: { type: String },
  addedBy: { type: String, required: true },
}, { timestamps: true })

// One destination row per (install, channel) — the customer can't add
// the same channel under the same install twice (the UI's "Added"
// badge enforces this client-side; the unique index is the defense-
// in-depth backstop).
SlackIntegrationSchema.index(
  { slackInstallId: 1, channelId: 1 },
  { unique: true },
)

export const SlackIntegration = mongoose.model<ISlackIntegration>(
  'SlackIntegration',
  SlackIntegrationSchema,
)
