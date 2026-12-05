/**
 * Notifications application module barrel (ADR 0012).
 *
 * Public API for callers OUTSIDE this module:
 *   - `notify(input)` — emit a user-facing notification event.
 *     Returns the count of outbox rows enqueued (0 if the user has
 *     opted out of every transport for this event).
 *   - `startNotificationDispatcher()` — boot-time wiring; starts
 *     the poll loop and registers the default transports.
 *
 * Internal-only surface (not re-exported here): transport types,
 * registry mutation, `dispatchOne`. These are imported directly by
 * the dispatcher implementation; tests import them via the explicit
 * file paths.
 */
export {
  notify,
  notifyEvent,
  type NotifyInput,
  type NotifyResult,
  type NotifyEventInput,
  type NotifyEventResult,
} from './notify.js'
export { startNotificationDispatcher } from './dispatcher.js'
export { startSlackDispatcher } from './slackDispatcher.js'
