/**
 * notify() — public event-emit API (role-scoping, ADR 0012).
 *
 * Two entry points:
 *
 *   - `notify(input)` — fire to a SPECIFIC user. Used internally by
 *     the fan-out helpers and directly by call sites that already
 *     know the recipient (rare).
 *
 *   - `notifyEvent(input)` — the metadata-driven fan-out. Reads the
 *     event's `scope` from `events/metadata.ts` and resolves
 *     recipients via the matching scoped resolver. This is the
 *     emit-site API every workflow uses. Role-scoping lives
 *     entirely in the recipient-resolution layer — emit sites just
 *     declare the event + context.
 *
 * Per-recipient `notify()` reads the user's preference matrix and
 * enqueues one outbox row per enabled transport. Per-user errors
 * are caught and logged in `notifyEvent` so one bad pref doc can't
 * suppress the whole broadcast.
 */
import type {
  NotificationEventType,
  NotificationSeverity,
} from '@server/db/models/Notification.js'
import type { RunType } from '@server/db/models/TestExecution.js'
import * as outboxRepo from '@server/domain/notifications/notificationOutboxRepository.js'
import * as prefRepo from '@server/domain/notifications/notificationPreferenceRepository.js'
import { canSend } from '@server/infrastructure/email/transport.js'
import { getEventMetadata } from './events/metadata.js'
import {
  resolveScopedRecipients,
  type RecipientContext,
} from './recipients.js'
import { enqueueSlackForEvent } from './slackFanout.js'

export interface NotifyInput {
  /** Recipient user ID. */
  userId: string
  /** Event type. Must be one of the declared types. */
  eventType: NotificationEventType
  /** Severity — drives bell-badge color, email subject prefix, etc.
   * Set by the emitter, not derived from event type. */
  severity: NotificationSeverity
  /** Free-form payload; the transport renderers consume it. */
  payload: Record<string, unknown>

  // Sparse FK columns — surfaced on the outbox row so renderers can
  // build deep links + filter-chip queries land cleanly later.
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runId?: string
  testCaseId?: string
  agentRunId?: string
}

export interface NotifyResult {
  /** Number of outbox rows created. 0 means the user has opted out
   * of every transport for this event type. */
  enqueued: number
}

export async function notify(input: NotifyInput): Promise<NotifyResult> {
  const prefs = await prefRepo.resolveForEvent(input.userId, input.eventType)

  let enqueued = 0
  if (prefs.inApp) {
    await outboxRepo.enqueue({ ...input, transport: 'inApp' })
    enqueued++
  }
  // With email off there is nowhere to send, so no email row is
  // queued. The in-app row above still goes out.
  if (prefs.email && canSend()) {
    await outboxRepo.enqueue({ ...input, transport: 'email' })
    enqueued++
  }
  return { enqueued }
}

/** Input for the metadata-driven fan-out. Every workflow emit site
 * uses this — the scope decision is encoded in the event's metadata,
 * not at the call site. */
export interface NotifyEventInput {
  eventType: NotificationEventType
  severity: NotificationSeverity
  payload: Record<string, unknown>

  // Recipient context. The metadata-driven scope resolver reads
  // only the fields its scope kind needs (workspace scope reads
  // workspaceId, creatorAndTeam reads creatorUserId + workspaceId,
  // etc.). Surfacing them all here keeps the call sites uniform.
  workspaceId?: string
  orgId?: string
  /** For creatorAndTeam scope: the user whose action triggered the
   * event (e.g. the scheduler for `schedule.dispatch_failed`). */
  creatorUserId?: string
  /** For direct team scope (no v1 event uses this; first-class
   * primitive for future events). */
  teamId?: string

  // FK columns copied onto every emitted outbox row.
  applicationId?: string
  variantId?: string
  /** Run-type discriminator (`'discovery' | 'replay'`) — used by the
   * Slack fan-out's post-match runType filter. Sourced from the
   * originating `TestExecution.runType` already stamped by the
   * Playwright reporter (the orchestrator threads
   * `isAiMode ? 'discovery' : 'replay'` at every notifyEvent call
   * site that fires a run.* event). Events that don't carry a
   * runType (org-tier events, `schedule.dispatch_failed`) won't
   * fan out to Slack channels — the routing rule's `runTypes` array
   * filter requires a runType to check `.includes()` against. */
  runType?: RunType
  runId?: string
  testCaseId?: string
  agentRunId?: string

  /** Users the scope resolver returns who must not be told this time,
   * because an earlier run already told them. Used by events that go out
   * once per person, such as `release.available`. */
  skipUserIds?: ReadonlySet<string>
  /** Runs after each recipient's notice is queued (or after their
   * preferences turned every transport off), before the next recipient.
   * A once-per-person event records the recipient here, so a restart
   * part-way through the list skips the ones already done. Not run for a
   * recipient whose `notify()` failed, so they are tried again next
   * time. A failure here is logged and does not stop the fan-out. */
  onRecipientNotified?: (userId: string) => Promise<void>
}

export interface NotifyEventResult {
  /** Recipients the scope resolver returned (deduped, role-filtered),
   * less any in `skipUserIds`. */
  recipients: number
  /** Total notification outbox rows enqueued across all recipients.
   * Bounded above by `recipients × 2` (in-app + email). */
  enqueued: number
  /** Slack outbox rows enqueued for this event (one per matching
   * channel's routing rule). Always 0 for events without a Slack-
   * eligible scope or without (applicationId, variantId). Slack
   * failures NEVER block email + in-app delivery — a Slack-side
   * problem here surfaces as `slackEnqueued: 0` plus a warn log. */
  slackEnqueued: number
}

/** Fire an event. Looks up the event's scope from metadata, resolves
 * recipients via the matching scoped resolver, then fans out per
 * user. Per-user `notify()` failures log + continue — one user's
 * broken pref doc can't suppress the broadcast.
 *
 * Returns recipient + outbox-row counts for observability; the
 * caller logs them where useful. */
export async function notifyEvent(input: NotifyEventInput): Promise<NotifyEventResult> {
  const meta = getEventMetadata(input.eventType)
  const ctx: RecipientContext = {
    workspaceId: input.workspaceId,
    orgId: input.orgId,
    creatorUserId: input.creatorUserId,
    teamId: input.teamId,
  }
  const skip = input.skipUserIds
  const userIds = (await resolveScopedRecipients(meta.scope, ctx)).filter((id) => !skip?.has(id))

  let totalEnqueued = 0
  for (const userId of userIds) {
    try {
      const result = await notify({
        userId,
        eventType: input.eventType,
        severity: input.severity,
        payload: input.payload,
        workspaceId: input.workspaceId,
        applicationId: input.applicationId,
        variantId: input.variantId,
        runId: input.runId,
        testCaseId: input.testCaseId,
        agentRunId: input.agentRunId,
      })
      totalEnqueued += result.enqueued
    } catch (err) {
      console.error(
        `[notifications] notify failed for user ${userId} event ${input.eventType}:`,
        err,
      )
      continue
    }
    if (input.onRecipientNotified) {
      try {
        await input.onRecipientNotified(userId)
      } catch (err) {
        console.error(
          `[notifications] could not record that user ${userId} was told of ${input.eventType}:`,
          err,
        )
      }
    }
  }

  // Slack fan-out runs in parallel to (after) the per-user fan-out
  // above. Slack delivery is per-CHANNEL — one matched routing rule
  // resolves to at most one Slack outbox row, regardless of how many
  // users are in scope. The fanout helper NEVER throws; a Slack-side
  // failure here surfaces as `slackEnqueued: 0` plus a warn log and
  // doesn't propagate to the caller.
  const slackResult = input.workspaceId
    ? await enqueueSlackForEvent({
        workspaceId: input.workspaceId,
        eventType: input.eventType,
        severity: input.severity,
        payload: input.payload,
        applicationId: input.applicationId,
        variantId: input.variantId,
        runType: input.runType,
        runId: input.runId,
        suiteId: typeof input.payload.suiteId === 'string'
          ? (input.payload.suiteId as string)
          : undefined,
        runOrigin: typeof input.payload.scheduleName === 'string'
          ? (input.payload.scheduleName as string)
          : undefined,
      })
    : { rowsEnqueued: 0 }

  return {
    recipients: userIds.length,
    enqueued: totalEnqueued,
    slackEnqueued: slackResult.rowsEnqueued,
  }
}
