/**
 * Slack composer contract.
 *
 * Parallel to `events/types.ts` (in-app renderer) and
 * `events/email/types.ts` (email renderer). One composer per
 * Slack-eligible event type lives in this directory; the transport
 * looks up the matching composer at dispatch time and invokes it with
 * the outbox row (FK columns + payload).
 *
 * Composers are pure functions of the row — no I/O. They produce the
 * Block Kit payload Slack accepts plus a fallback `text` (used by
 * Slack surfaces that can't render Block Kit — mobile push, email
 * digest). Every composer emits the same SHAPE: header + context +
 * summary + action button.
 *
 * The headline emoji + framing is per-event and customer-facing —
 * keep the strings in plain English so a Slack user (not necessarily
 * an OttoTester power user) reads it the same way regardless of
 * which event fired. No dev-speak in the rendered text.
 */
import type { SlackOutboxRow } from '@server/db/models/SlackOutbox.js'

/** Block Kit message payload accepted by `chat.postMessage`. The
 * `blocks` array is the structured renderable view; `text` is the
 * fallback string Slack falls back to where Block Kit can't render
 * (mobile push body, email digest). */
export interface SlackComposedMessage {
  /** Fallback plain-text body. Renders as the push notification body
   * on mobile. */
  text: string
  /** Block Kit blocks — see https://api.slack.com/block-kit. The
   * composer builds these as plain JSON; the WebClient SDK accepts
   * them as `unknown[]`. */
  blocks: unknown[]
}

export type SlackComposer = (
  row: SlackOutboxRow,
  opts: { frontendUrl: string },
) => SlackComposedMessage
