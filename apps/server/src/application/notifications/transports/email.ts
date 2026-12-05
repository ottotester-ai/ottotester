/**
 * Email transport — real implementation (ADR 0012).
 *
 * Per-dispatch flow:
 *   0. If email is off, flip the row to `dead` before anything is
 *      rendered or built. A row queued while email was on would
 *      otherwise wait for email to return and send a stale notice
 *      weeks later, and building a PDF for it is wasted work.
 *   1. Resolve the recipient's email address via the user repo
 *      (`findUsersByIds`). If the user is gone OR has no email,
 *      flip the row to `dead` immediately — retries don't help,
 *      and an outbox row addressed to a deleted account is
 *      operationally useless.
 *   2. Render the event-specific React Email template via the
 *      registry. Renderers are async (the React Email render
 *      helper produces HTML + plain-text in parallel).
 *   3. Send via `infrastructure/email/transport.sendEmail`.
 *   4. Translate exceptions:
 *       - `[email] EMAIL_FROM not set` in prod → `dead` (a config
 *         miss; no retry will fix it without a deploy)
 *       - Anything else thrown by the SDK → `failed` (transient
 *         until proven otherwise — SES throttles, transient DNS,
 *         etc. are real and should retry per the dispatcher's
 *         backoff curve)
 */
import type { Transport } from './types.js'
import { findUsersByIds } from '@server/infrastructure/auth/userRepository.js'
import { canSend, sendEmail, type EmailAttachment } from '@server/infrastructure/email/transport.js'
import { getEmailRenderer } from '../events/email/index.js'
import { getAttachmentsBuilder } from '../events/email/attachments/index.js'

export const emailTransport: Transport = {
  name: 'email',
  async dispatch(row) {
    if (!canSend()) return { kind: 'dead', reason: 'email is off' }

    const users = await findUsersByIds([row.userId])
    const user = users.get(row.userId)
    if (!user || !user.email) {
      return {
        kind: 'dead',
        reason: user ? 'user has no email address' : 'user not found',
      }
    }

    const renderer = getEmailRenderer(row.eventType)
    const rendered = await renderer(row)

    // Attachments are opt-in per event via the attachment-builder
    // registry. Most events have no builder registered and skip
    // this branch entirely. The try/catch is intentional: a render
    // failure on the attachment (Chromium crash, snapshot timeout,
    // missing screenshot bytes) is logged and the email is sent
    // WITHOUT the attachment. The body alone is still useful (has
    // the summary + a deep link), and a permanent render bug
    // shouldn't dead-letter the whole notification row.
    const attachmentsBuilder = getAttachmentsBuilder(row.eventType)
    let attachments: EmailAttachment[] | undefined
    if (attachmentsBuilder) {
      try {
        const built = await attachmentsBuilder(row)
        if (built.length > 0) attachments = built
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        console.warn(
          `[email-transport] attachment builder failed for ${row.eventType} ` +
            `row=${row._id}: ${reason} — sending email without attachment`,
        )
      }
    }

    try {
      await sendEmail({
        to: user.email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        eventType: 'notification',
        ...(attachments ? { attachments } : {}),
      })
      return { kind: 'sent' }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      // EMAIL_FROM strict-fail in production is a config miss, not
      // transient — flipping to dead avoids 5 wasted retries before
      // the row gives up.
      if (reason.includes('EMAIL_FROM not set')) {
        return { kind: 'dead', reason }
      }
      return { kind: 'failed', reason }
    }
  },
}
