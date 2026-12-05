/**
 * Notification — the user-visible in-app feed entry (ADR 0012).
 *
 * One row per delivered in-app notification. Created by the in-app
 * transport (`application/notifications/transports/inApp.ts`) on
 * successful dispatch of an outbox row. The bell-icon header
 * dropdown reads from this collection; it's the "what was sent to
 * me" feed, not the dispatch queue (that lives in `NotificationOutbox`).
 *
 * Why this is separate from `NotificationOutbox`:
 *   - Different retention (180 days here for the feed; 30 days
 *     there for the queue).
 *   - Different lifecycle (read/unread mutations here; status
 *     transitions + retry counters there).
 *   - Different indexes (userId + createdAt here for bell pull;
 *     status + retryAfter there for dispatcher tick).
 *   The single-collection model an earlier ADR draft proposed would
 *   have collided on all three axes — see ADR 0012 "Storage" for
 *   the rationale.
 *
 * Deep-link FK columns are sparse: `workspaceId`, `applicationId`,
 * `variantId`, `runId`, `testCaseId`, `agentRunId` are each
 * populated only when the event has that context. The bell-icon
 * UI renders deep links + filter chips from these columns, NOT by
 * cracking open the `payload` blob — that lets URL structure changes
 * over time not break the feed retroactively.
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'crypto'

export type NotificationSeverity = 'info' | 'warning' | 'critical'

/** The v1 event types. Each maps to a renderer file under
 * `application/notifications/events/`. Adding a new event = one new
 * literal here + one new renderer file + one new row in the
 * preferences UI grouping. */
export type NotificationEventType =
  | 'run.failed'
  | 'run.regressed'
  | 'run.completed'
  | 'schedule.dispatch_failed'
  | 'agent.budget_tripped'
  | 'member.invited'
  | 'slack.integration_broken'
  // Platform-tier (superadmin-scoped) events. These are
  // internal-ops alerts on a different trust boundary from tenant
  // events — only Global Admins are in scope. `model.health_failed`
  // fires when a configured model stops passing its automatic check;
  // `schedule.job_failed` fires when a background maintenance job
  // errors or runs past its time limit. `release.available` fires once
  // per global admin when a newer OttoTester release is published.
  | 'model.health_failed'
  | 'model.unavailable'
  | 'release.available'
  | 'schedule.job_failed'

export const NOTIFICATION_EVENT_TYPES: readonly NotificationEventType[] = [
  'run.failed',
  'run.regressed',
  'run.completed',
  'schedule.dispatch_failed',
  'agent.budget_tripped',
  'member.invited',
  'slack.integration_broken',
  'model.health_failed',
  'model.unavailable',
  'release.available',
  'schedule.job_failed',
] as const

/** Plain-data shape of a notification row. Use this for query return
 * values and type-only references where a Mongoose Document isn't
 * needed (frontend type sharing, response shaping, etc.). */
export interface NotificationRow {
  _id: string
  userId: string

  eventType: NotificationEventType

  /** Deep-link FK columns. Populated when the event has the context;
   * `runId` exists for `run.*` and `agent.budget_tripped`,
   * `testCaseId` for the per-test events, `agentRunId` for
   * agent-scoped events, etc. The bell-icon UI uses these to render
   * deep links + filterable views without parsing `payload`. */
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
  testCaseId?: string
  agentRunId?: string

  /** Drives bell-badge color, email subject prefix, feed sort. */
  severity: NotificationSeverity

  /** Rendered at send time by the event-specific renderer; stored
   * verbatim so the feed query is a simple read. */
  title: string
  /** Brief one-line body shown in the dropdown beneath the title. */
  body: string
  /** Deep-link path the bell-icon entry navigates to on click. Stored
   * pre-rendered for v1; if URL structure ever changes, the FK
   * columns above let a future migration re-derive paths without
   * data loss. */
  deepLinkPath?: string

  /** The full event payload kept so future renderer changes (or
   * email re-sends, debug tooling) can re-render the same notification
   * without recomputing the source data. */
  payload: Record<string, unknown>

  /** Unread by default. Flipped to true on user mark-read or on
   * bulk mark-all-read. Can be flipped back to false if a future
   * "mark as unread" UX lands. */
  read: boolean
  readAt?: Date
  createdAt: Date
  updatedAt: Date
}

export interface INotification extends Document<string>, NotificationRow {}

const NotificationSchema = new Schema<INotification>({
  _id: { type: String, default: () => randomUUID() },
  userId: { type: String, required: true, index: true },

  eventType: {
    type: String,
    enum: NOTIFICATION_EVENT_TYPES as unknown as string[],
    required: true,
  },

  // Indexed FK columns are the ones we anticipate querying directly
  // ("show notifications for run X", "show notifications scoped to
  // workspace Y"). `sparse: true` paired with `index: true` so the
  // index doesn't include docs missing the field. The other FK
  // columns (applicationId/variantId/testCaseId/agentRunId) are
  // un-indexed — `sparse` would be a no-op without a paired index,
  // so the flag is omitted. Add an index later if a query path needs
  // it.
  workspaceId: { type: String, index: true, sparse: true },
  applicationId: { type: String },
  variantId: { type: String },
  runId: { type: String, index: true, sparse: true },
  testCaseId: { type: String },
  agentRunId: { type: String },

  severity: {
    type: String,
    enum: ['info', 'warning', 'critical'],
    required: true,
  },

  title: { type: String, required: true },
  body: { type: String, required: true },
  deepLinkPath: { type: String },

  payload: { type: Schema.Types.Mixed, required: true, default: {} },

  read: { type: Boolean, required: true, default: false },
  readAt: { type: Date },
}, { timestamps: true })

// Bell-icon feed pull: newest-first for a user. The most common
// query the UI runs.
NotificationSchema.index({ userId: 1, createdAt: -1 })

// Unread-count badge query: `countDocuments({ userId, read: false })`.
// A partial index on `read: false` would be tighter but the
// straightforward compound covers both read + unread queries.
NotificationSchema.index({ userId: 1, read: 1, createdAt: -1 })

// TTL on createdAt — feed entries auto-purge after 180 days. This is
// the "longer-term audit" retention from ADR 0012's Consequences
// section. Read state is irrelevant for retention; if you haven't
// opened a notification after six months, the bell icon isn't going
// to start mattering now.
NotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 })

export const Notification = mongoose.model<INotification>('Notification', NotificationSchema)
