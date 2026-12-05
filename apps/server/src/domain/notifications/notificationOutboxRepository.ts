/**
 * notificationOutboxRepository — channel-specific binding of the
 * generic outbox factory to the `NotificationOutbox` collection.
 *
 * All claim/lease/backoff/DLQ mechanics live in
 * `@server/domain/outbox/index.js`. This module overlays the
 * notification-typed `EnqueueInput` (so callers building rows from
 * `notify()` get the channel-specific FK columns + severity typed
 * at the seam) and re-exports the generic functions verbatim.
 *
 * Adding a new delivery channel (CI webhooks, future Slack, etc.) is
 * a copy of this file: new model file, `createOutboxRepository(...)`,
 * channel-specific enqueue overlay.
 */
import { NotificationOutbox, type NotificationOutboxRow, type NotificationTransport } from '@server/db/models/NotificationOutbox.js'
import {
  createOutboxRepository,
  MAX_DELIVERY_ATTEMPTS,
  type MarkFailedOutcome,
  type OutboxStatus,
} from '@server/domain/outbox/index.js'
import type {
  NotificationEventType,
  NotificationSeverity,
} from '@server/db/models/Notification.js'

const repo = createOutboxRepository<NotificationOutboxRow>(NotificationOutbox)

export type {
  NotificationOutboxRow,
  NotificationTransport,
  OutboxStatus,
  MarkFailedOutcome,
}
export { MAX_DELIVERY_ATTEMPTS }

/** Input shape for enqueueing a single (notification × transport)
 * row. `notify()` calls this once per chosen transport — a
 * notification fanning out to both email and in-app produces TWO
 * enqueue calls + TWO rows. They retry independently. */
export interface EnqueueInput {
  userId: string
  eventType: NotificationEventType
  transport: NotificationTransport
  severity: NotificationSeverity
  payload: Record<string, unknown>
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
  testCaseId?: string
  agentRunId?: string
}

/** Persist a fresh pending row. `notify()` calls this. Channel-typed
 * overlay on top of the generic `enqueue` — keeps strict checks on
 * the input fields while passing through to the same factory. */
export async function enqueue(input: EnqueueInput): Promise<NotificationOutboxRow> {
  return repo.enqueue(input)
}

/** See `OutboxRepository.claimOne` for the contract — atomic claim
 * with lease-based multi-process safety. Returns `null` when no row
 * is claimable; dispatcher uses that as the loop-exit signal. */
export const claimOne = repo.claimOne

/** Read-only introspection of pending rows — admin / debug routes only.
 * The dispatcher MUST NOT use this (it would create a race window
 * between poll and dispatch); use `claimOne` instead. */
export const findPending = repo.findPending

/** Flip a row to `sent` after the transport reports success. */
export const markSent = repo.markSent

/** Record a transport failure. Bumps `attempts`; if the bumped count
 * has reached `MAX_DELIVERY_ATTEMPTS`, flips to `dead` instead of
 * scheduling another retry. Otherwise stays `'pending'` with
 * `retryAfter = now + backoffSeconds`. The dispatcher picks the
 * backoff curve; the repo just persists. */
export const markFailed = repo.markFailed

/** Direct dead-letter (e.g. for unrecoverable errors like "user no
 * longer exists"). Bypasses the attempts counter. */
export const markDead = repo.markDead

/** Find one row by id. Used by tests + by debug introspection routes
 * ("look up what this outbox entry tried to send"). Production
 * dispatch logic doesn't read single rows by id. */
export const findById = repo.findById

/** Test/dev helper for deterministic state in integration tests. */
export async function _deleteAllForUserInTests(userId: string): Promise<void> {
  await NotificationOutbox.deleteMany({ userId })
}
