/**
 * Notification dispatcher — thin per-channel wrapper around the
 * generic outbox dispatcher (`application/outbox`).
 *
 * The loop mechanics (claim → dispatch → settle, reentrancy guard,
 * batched-claim cap, transport-error handling) live in
 * `@server/application/outbox/index.js`. This file owns only the
 * notification-channel configuration:
 *   - which outbox to drain (`notificationOutboxRepository`)
 *   - which transports are wired (`registerDefaultTransports` →
 *     `getTransport`)
 *   - the exponential backoff curve (~3h max window — notifications
 *     are real-time-ish)
 *   - the env flags + log label
 *
 * Boot wiring: `startNotificationDispatcher()` is called from the
 * server's `server.listen` callback alongside the other interval
 * workers. Idempotent — module reloads (e.g. tsx watch in dev) won't
 * double-start the timer.
 *
 * Disabled-flag: `NOTIFICATIONS_DISPATCH_ENABLED=false` skips the
 * interval start (the registry still populates so anything that
 * pokes the dispatcher directly — namely tests — still works).
 * Positive-default naming per the repo's env-flag convention.
 */
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'
import * as outboxRepo from '@server/domain/notifications/notificationOutboxRepository.js'
import type { MarkFailedOutcome } from '@server/domain/outbox/index.js'
import {
  startDispatcher,
  dispatchOne as genericDispatchOne,
  _stopAllDispatchersForTests,
  type Transport,
} from '@server/application/outbox/index.js'
import { getTransport, registerDefaultTransports } from './transports/index.js'

/** Default dispatcher poll interval (ms). Production can tune via
 * `NOTIFICATION_POLL_INTERVAL_SECONDS` without a deploy. Invalid /
 * negative values fall back to the default (don't let a typo break
 * the dispatcher). Values outside [1s, 5min] are clamped — anything
 * tighter doesn't actually deliver faster (Mongo latency dominates),
 * anything looser is past the "outbox is no longer feeling real-time"
 * threshold. */
const DEFAULT_POLL_INTERVAL_MS = 5_000
const MIN_POLL_INTERVAL_MS = 1_000
const MAX_POLL_INTERVAL_MS = 5 * 60 * 1_000

/** Exported for unit test. Pure function of `process.env`. */
export function resolvePollIntervalMs(): number {
  const raw = process.env.NOTIFICATION_POLL_INTERVAL_SECONDS
  if (!raw) return DEFAULT_POLL_INTERVAL_MS
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_POLL_INTERVAL_MS
  const ms = Math.round(parsed * 1000)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, ms))
}

/** Notification-channel backoff schedule (~3h total window). Indexed
 * by attempts-after-bump. Webhook channels per ADR 0015 use a longer
 * curve (~24h) — both call into the same generic dispatcher but pass
 * their own curve. */
const BACKOFF_SECONDS = [30, 120, 600, 1_800, 7_200] as const

const LABEL = 'notifications'

/** Type narrowing: the generic registry returns `Transport<OutboxRow>`
 * but our local registry stores `Transport<NotificationOutboxRow>` —
 * the channel-typed transports see the channel-specific fields they
 * need. The cast preserves runtime correctness (same Map under the
 * hood) without forcing the generic dispatcher to know about
 * notification types. */
function getTransportTyped(name: string): Transport<NotificationOutboxRow> | undefined {
  return getTransport(name as NotificationOutboxRow['transport']) as Transport<NotificationOutboxRow> | undefined
}

/** Start the poll loop. Idempotent — calling twice does NOT start a
 * second interval (the generic dispatcher is keyed by label). Also
 * calls `registerDefaultTransports` so the boot path doesn't need to
 * do that explicitly. */
export function startNotificationDispatcher(): void {
  registerDefaultTransports()
  const enabled = process.env.NOTIFICATIONS_DISPATCH_ENABLED !== 'false'
  startDispatcher<NotificationOutboxRow>({
    label: LABEL,
    outbox: outboxRepo,
    getTransport: getTransportTyped,
    backoffSeconds: BACKOFF_SECONDS,
    pollIntervalMs: resolvePollIntervalMs(),
    enabled,
  })
}

/** Test-only: stop the interval so a test process exits cleanly.
 * Production never calls this; the dispatcher runs for the life of
 * the server. Drains every dispatcher the generic module is tracking
 * — fine for vitest since each test process is isolated. */
export function _stopNotificationDispatcherForTests(): void {
  _stopAllDispatchersForTests()
}

/** Dispatch a single outbox row. Exported so tests can drive it
 * directly without waiting on the interval. Returns the settlement
 * outcome so tests can assert on it. */
export async function dispatchOne(
  row: NotificationOutboxRow,
): Promise<'sent' | 'dead' | 'continue' | 'deferred' | MarkFailedOutcome> {
  return genericDispatchOne<NotificationOutboxRow>(row, {
    outbox: outboxRepo,
    getTransport: getTransportTyped,
    backoffSeconds: BACKOFF_SECONDS,
  })
}
