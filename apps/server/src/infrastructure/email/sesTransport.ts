/**
 * The AWS SES adapter (was `sesClient.ts`).
 *
 * One of the transports `transport.ts` chooses between. This file is the
 * SDK boundary, and it is the ONLY place under `apps/server/src` allowed
 * to name AWS, per principle 3 in CLAUDE.md: a supplier belongs at the
 * boundary where the dependency physically lives and in the value of a
 * setting, never in a type, a function or a branch elsewhere.
 *
 * It still owns MIME. SES sends raw messages and we build them, so
 * `buildRawMessage` and the header sanitizing stay here rather than
 * moving to the port, where they would be dead weight for a supplier
 * whose library builds its own MIME.
 *
 * Settings:
 *   - EMAIL_FROM         read by `transport.ts`; the domain must be a
 *                        verified SES identity (see `.env.example`)
 *   - AWS_SES_REGION     e.g. `us-east-1`
 *   - AWS credentials    picked up through the standard SDK chain
 *
 * The subject prefix and sender-name override are applied by
 * `transport.ts` before a message reaches here, so every transport gets
 * them without each one remembering to.
 */
import { SendRawEmailCommand, SESClient } from '@aws-sdk/client-ses'
import type {
  EmailAttachment,
  EmailTransport,
  OutboundMessage,
  ParsedFrom,
} from './transportTypes.js'

let cachedClient: SESClient | null = null

function getClient(): SESClient {
  if (!cachedClient) {
    cachedClient = new SESClient({
      region: process.env.AWS_SES_REGION || 'us-east-1',
    })
  }
  return cachedClient
}

/**
 * Strip MIME-header-unsafe characters from a value that will be
 * interpolated into a raw MIME header. Removes CR / LF (would
 * inject new headers), control characters (RFC 5322 forbids them
 * in headers), and `"` (would break our quoted-string wrapping).
 * Returns the `fallback` when the cleaned value is empty so the
 * resulting MIME stays valid. */
function sanitizeAttachmentHeader(value: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\r\n\x00-\x1f\x7f"]/g, '').trim()
  return cleaned.length > 0 ? cleaned : fallback
}

/**
 * Build the raw MIME body. Two shapes depending on whether
 * attachments are present:
 *
 *   - **No attachments (the existing path):** single
 *     `multipart/alternative` with text + HTML parts, the same
 *     shape emails had before attachments were supported.
 *
 *   - **With attachments:** `multipart/mixed` outer container,
 *     with `multipart/alternative` as the FIRST inner part (text
 *     + HTML body), followed by one `Content-Disposition:
 *     attachment` part per attachment. RFC 2045/2046 spec-shape;
 *     SES `SendRawEmailCommand` passes the bytes through
 *     unchanged so we own the framing.
 *
 * Attachment base64 is wrapped at 76 chars per RFC 2045 — some
 * gateways reject longer lines. The body text/HTML parts are
 * NOT wrapped (one-line base64) because they're typically
 * short and gateways are far more lenient about body parts than
 * attachments.
 */
function buildRawMessage(
  from: ParsedFrom,
  to: string,
  subject: string,
  html: string,
  text?: string,
  attachments?: EmailAttachment[],
): string {
  const hasAttachments = !!attachments && attachments.length > 0
  const outerBoundary = `----=_Part_${Date.now()}_${Math.random().toString(36).slice(2)}`
  const innerBoundary = hasAttachments
    ? `----=_Inner_${Date.now()}_${Math.random().toString(36).slice(2)}`
    : outerBoundary
  const fromHeader = from.displayName
    ? `"${from.displayName}" <${from.email}>`
    : from.email

  const headers = [
    `From: ${fromHeader}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
    'MIME-Version: 1.0',
    hasAttachments
      ? `Content-Type: multipart/mixed; boundary="${outerBoundary}"`
      : `Content-Type: multipart/alternative; boundary="${outerBoundary}"`,
  ].join('\r\n')

  const bodyParts: string[] = []
  if (text) {
    bodyParts.push(
      `--${innerBoundary}\r\n` +
        'Content-Type: text/plain; charset=UTF-8\r\n' +
        'Content-Transfer-Encoding: base64\r\n\r\n' +
        Buffer.from(text).toString('base64'),
    )
  }
  bodyParts.push(
    `--${innerBoundary}\r\n` +
      'Content-Type: text/html; charset=UTF-8\r\n' +
      'Content-Transfer-Encoding: base64\r\n\r\n' +
      Buffer.from(html).toString('base64'),
  )
  bodyParts.push(`--${innerBoundary}--`)

  if (!hasAttachments) {
    return `${headers}\r\n\r\n${bodyParts.join('\r\n')}`
  }

  // multipart/mixed: first part is the multipart/alternative body
  // (with its own boundary), then one attachment per file.
  const parts: string[] = []
  parts.push(
    `--${outerBoundary}\r\n` +
      `Content-Type: multipart/alternative; boundary="${innerBoundary}"\r\n\r\n` +
      bodyParts.join('\r\n'),
  )
  for (const att of attachments) {
    // RFC 2045: base64 must be wrapped at 76 chars max per line.
    const base64 = att.content.toString('base64')
    const wrapped = base64.match(/.{1,76}/g)?.join('\r\n') ?? base64
    // Sanitize header-interpolated values so a hostile / sloppy
    // filename can't inject MIME headers or corrupt delivery.
    const safeName = sanitizeAttachmentHeader(att.filename, 'attachment.bin')
    const safeType = sanitizeAttachmentHeader(
      att.contentType,
      'application/octet-stream',
    )
    parts.push(
      `--${outerBoundary}\r\n` +
        `Content-Type: ${safeType}; name="${safeName}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n` +
        `Content-Disposition: attachment; filename="${safeName}"\r\n\r\n` +
        wrapped,
    )
  }
  parts.push(`--${outerBoundary}--`)

  return `${headers}\r\n\r\n${parts.join('\r\n')}`
}

/**
 * Send one message through SES.
 *
 * Everything supplier-independent has already happened: the subject
 * carries its prefix and `from` is resolved. What is left is the part
 * only SES needs, which is raw MIME and a `SendRawEmailCommand`.
 */
export const sesTransport: EmailTransport = {
  name: 'ses',
  async send(message: OutboundMessage): Promise<void> {
    const raw = buildRawMessage(
      message.from,
      message.to,
      message.subject,
      message.html,
      message.text,
      message.attachments,
    )
    await getClient().send(new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(raw) } }))
  },
}

/** Test-only: drop the cached SES client so a test can re-init with a
 * mock or different region. Not for production code paths. */
export function _resetClientForTests(): void {
  cachedClient = null
}
