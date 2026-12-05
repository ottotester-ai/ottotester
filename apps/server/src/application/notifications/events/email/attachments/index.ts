/**
 * Per-event email-attachment builder registry.
 *
 * Parallel to the email renderer registry — for each event type
 * that wants to ship attachments with its email, register a
 * builder here. The transport calls `getAttachmentsBuilder(type)`
 * at dispatch time; absence means "no attachments for this event"
 * (the existing transport behavior).
 *
 * Adding a new attachment-bearing event:
 *   1. Add the event type to `NOTIFICATION_EVENT_TYPES` + the
 *      EVENT_METADATA + the email/in-app renderer registries
 *      (same drill as any new event).
 *   2. Write a builder file under `attachments/<eventType>.ts`
 *      that exports a NAMED `EmailAttachmentBuilder` function
 *      (codebase convention; no default exports anywhere in the
 *      notification module).
 *   3. Register it in the map below.
 *
 * The map is intentionally `Partial<>` — most events have no
 * attachments and shouldn't be forced to declare one.
 */
import type { NotificationEventType } from '@server/db/models/Notification.js'
import type { NotificationOutboxRow } from '@server/domain/notifications/notificationOutboxRepository.js'
import type { EmailAttachment } from '@server/infrastructure/email/transport.js'
import { buildRunCompletedAttachments } from './run.completed.js'

/**
 * Builds zero or more attachments for an outbox row. May return
 * an empty array (treated identically to "no builder registered").
 * Errors thrown bubble up to the transport, which logs them and
 * sends the email WITHOUT attachments rather than failing the
 * row outright — the body alone is still useful, and a permanent
 * render failure shouldn't dead-letter the whole notification.
 */
export type EmailAttachmentBuilder = (
  row: NotificationOutboxRow,
) => Promise<EmailAttachment[]>

const BUILDERS: Partial<Record<NotificationEventType, EmailAttachmentBuilder>> = {
  'run.completed': buildRunCompletedAttachments,
}

/** Returns the attachment builder for an event type, or `null`
 * when no builder is registered. */
export function getAttachmentsBuilder(
  eventType: NotificationEventType,
): EmailAttachmentBuilder | null {
  return BUILDERS[eventType] ?? null
}
