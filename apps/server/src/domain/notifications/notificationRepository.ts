/**
 * notificationRepository — feed-side read + write API for the
 * `Notification` collection (ADR 0012).
 *
 * The user-visible feed (bell-icon dropdown + the full "all
 * notifications" page) reads from here. Writes happen on two
 * occasions:
 *   1. The in-app transport calls `createFromOutbox` when an outbox
 *      row of `transport: 'inApp'` flips to `sent`.
 *   2. The user marks an entry read (or marks all read).
 *
 * No other module imports the `Notification` Mongoose model directly.
 * Callers do `import * as notificationRepo from
 * '@server/domain/notifications/notificationRepository.js'`
 * (mirrors the prompt / hints / variants repo convention).
 */
import {
  Notification,
  type INotification,
  type NotificationRow,
  type NotificationEventType,
  type NotificationSeverity,
} from '@server/db/models/Notification.js'

export type { NotificationRow, NotificationEventType, NotificationSeverity }

/** Input shape for creating a feed entry from a successfully-
 * delivered outbox row. The in-app transport carries everything
 * needed; the repo just persists. */
export interface CreateFromOutboxInput {
  userId: string
  eventType: NotificationEventType
  severity: NotificationSeverity
  title: string
  body: string
  deepLinkPath?: string
  payload: Record<string, unknown>
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
  testCaseId?: string
  agentRunId?: string
}

/** Persist a new feed entry. Called by the in-app transport, never
 * by application-level workflow code (those go through `notify()`
 * which goes through the outbox). */
export async function createFromOutbox(input: CreateFromOutboxInput): Promise<NotificationRow> {
  const doc = await Notification.create({
    userId: input.userId,
    eventType: input.eventType,
    severity: input.severity,
    title: input.title,
    body: input.body,
    deepLinkPath: input.deepLinkPath,
    payload: input.payload,
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    runId: input.runId,
    testCaseId: input.testCaseId,
    agentRunId: input.agentRunId,
    read: false,
  })
  return doc.toObject() as NotificationRow
}

/** Bell-icon dropdown query: newest-first list for one user, capped
 * at `limit`. The dropdown shows ~10 rows; the full notifications
 * page (when it exists) reads with a higher limit + pagination. */
export async function listForUser(
  userId: string,
  opts: { limit?: number; before?: Date } = {},
): Promise<NotificationRow[]> {
  const query: Record<string, unknown> = { userId }
  if (opts.before) query.createdAt = { $lt: opts.before }
  return Notification.find(query)
    .sort({ createdAt: -1 })
    .limit(opts.limit ?? 20)
    .lean<NotificationRow[]>()
    .exec()
}

/** Bell-icon badge query. Count unread entries for the user. */
export async function unreadCount(userId: string): Promise<number> {
  return Notification.countDocuments({ userId, read: false })
}

/** Flip a single entry to read. Ownership check enforced by the
 * `userId` filter — a request that tried to mark another user's
 * notification read would no-op (no doc matches the compound
 * filter). Returns whether the doc was updated (false = either it
 * was already read OR didn't belong to this user). */
export async function markRead(id: string, userId: string): Promise<boolean> {
  const res = await Notification.updateOne(
    { _id: id, userId, read: false },
    { $set: { read: true, readAt: new Date() } },
  )
  return res.modifiedCount > 0
}

/** Bulk mark-all-read for a user. Returns the count of entries
 * actually flipped (already-read entries are filtered by the
 * compound query and don't contribute). */
export async function markAllRead(userId: string): Promise<number> {
  const res = await Notification.updateMany(
    { userId, read: false },
    { $set: { read: true, readAt: new Date() } },
  )
  return res.modifiedCount
}

/** Hard-delete a single feed entry. This is the "dismiss" action —
 * the feed is ephemeral (180-day TTL, no soft-delete field) so a
 * dismissed notification is simply removed. Ownership check enforced
 * by the `userId` filter — a request for another user's notification
 * matches no doc and returns false. Returns whether a doc was
 * deleted (false = either it didn't exist OR didn't belong to this
 * user). */
export async function deleteForUser(id: string, userId: string): Promise<boolean> {
  const res = await Notification.deleteOne({ _id: id, userId })
  return res.deletedCount === 1
}

/** Hard-delete every feed entry for a user — read and unread alike.
 * This is the "clear all" action. Returns the count of entries
 * deleted. */
export async function deleteAllForUser(userId: string): Promise<number> {
  const res = await Notification.deleteMany({ userId })
  return res.deletedCount
}

/** Test/dev helper for deterministic seeding in integration tests.
 * Production code never calls this; the migration + per-user signup
 * paths are the only legitimate creators. */
export async function _deleteAllForUserInTests(userId: string): Promise<void> {
  await Notification.deleteMany({ userId })
}
