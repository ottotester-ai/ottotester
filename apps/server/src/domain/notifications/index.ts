/**
 * `domain/notifications/` — owns the three notification entities
 * end-to-end (ADR 0012).
 *
 * Three repos backing three collections:
 *
 *   • `notificationRepository` — the user-visible feed (`Notification`
 *     collection). Bell-icon dropdown reads from here; in-app
 *     transport writes to here on successful delivery.
 *
 *   • `notificationOutboxRepository` — the dispatch queue
 *     (`NotificationOutbox` collection). `notify()` writes here;
 *     the dispatcher loop polls + updates rows.
 *
 *   • `notificationPreferenceRepository` — per-user prefs matrix
 *     (`NotificationPreference` collection). Settings page reads +
 *     writes; `notify()` reads to filter the intended transport list.
 *
 * Layering rule: nothing else imports `Notification`,
 * `NotificationOutbox`, or `NotificationPreference` from `db/models/`
 * directly. If you need a new query / write shape, add it to the
 * matching repo first.
 */

export type {
  NotificationRow,
  NotificationEventType,
  NotificationSeverity,
} from '@server/db/models/Notification.js'
export { NOTIFICATION_EVENT_TYPES } from '@server/db/models/Notification.js'

export type {
  NotificationOutboxRow,
  NotificationTransport,
  OutboxStatus,
} from '@server/db/models/NotificationOutbox.js'
export { TRANSPORTS, MAX_DELIVERY_ATTEMPTS } from '@server/db/models/NotificationOutbox.js'

export type {
  NotificationPreferenceRow,
  PreferenceMatrix,
  TransportPrefs,
} from '@server/db/models/NotificationPreference.js'
export {
  DEFAULT_PREFERENCES,
  resolveTransports,
  fullMatrixForUser,
} from '@server/db/models/NotificationPreference.js'
