/**
 * The SMTP adapter.
 *
 * **Why this exists.** SES was the only way out, so a team running the
 * engine behind their own firewall could not create a user without an AWS
 * account and a verified domain. A relay is usually the only thing such a
 * network allows, and it is what an on-premise install will use.
 *
 * **Why it earns its keep beyond that.** A seam with one real supplier and
 * a do-nothing option is not a proven seam. This is the second real
 * implementation, and it is what shows the port's shape is right: it takes
 * a structured message and lets nodemailer build its own MIME, rather than
 * unpicking the raw MIME the SES adapter builds.
 *
 * Settings, none of which names a supplier:
 *   - EMAIL_SMTP_HOST      the server to hand mail to
 *   - EMAIL_SMTP_PORT      587 for STARTTLS, 465 for implicit TLS
 *   - EMAIL_SMTP_USER      optional; a local mail catcher wants no login
 *   - EMAIL_SMTP_PASSWORD  optional, and only read when a user is set
 *   - EMAIL_SMTP_SECURE    optional override of the port-based guess
 *
 * **What has been checked, and what has not.** An in-process server proves
 * the wiring in CI, where there is no network, and one run by hand against
 * a real server proves the handshake, the login, and that the message
 * survives a real hop. Neither covers a self-signed certificate, implicit
 * TLS on 465, or an unusual login method, which is what a corporate relay
 * is most likely to have. That gap is named here rather than left to be
 * discovered.
 */
import nodemailer, { type Transporter } from 'nodemailer'
import type { EmailTransport, OutboundMessage } from './transportTypes.js'

let cached: Transporter | null = null

/**
 * Whether to open the connection with TLS already on.
 *
 * Port 465 expects TLS from the first byte; 587 starts in the clear and
 * upgrades with STARTTLS. Guessing from the port is right nearly always,
 * and `EMAIL_SMTP_SECURE` exists for the relay where it is not.
 */
function useImplicitTls(port: number): boolean {
  const raw = (process.env.EMAIL_SMTP_SECURE ?? '').trim().toLowerCase()
  if (raw === 'true') return true
  if (raw === 'false') return false
  return port === 465
}

function getTransporter(): Transporter {
  if (!cached) {
    const host = process.env.EMAIL_SMTP_HOST
    if (!host) {
      throw new Error(
        '[email] EMAIL_PROVIDER=smtp but EMAIL_SMTP_HOST is not set. Set the mail server to hand messages to, or set EMAIL_PROVIDER=none to turn mail off.',
      )
    }
    // Blank and unset both mean 587, because a `.env` file cannot express
    // "unset": commenting a line out leaves the variable absent, while
    // clearing its value leaves an empty string. `Number('')` is 0, so
    // reading it directly would reject a blank line as port zero and
    // contradict what `.env.example` promises.
    const portRaw = (process.env.EMAIL_SMTP_PORT ?? '').trim()
    const port = portRaw === '' ? 587 : Number(portRaw)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`[email] EMAIL_SMTP_PORT is "${portRaw}", which is not a port number.`)
    }
    // No user means no login. A local mail catcher accepts anything, and
    // sending it an empty username fails the handshake rather than
    // skipping it, so the whole `auth` block has to be absent.
    const user = process.env.EMAIL_SMTP_USER
    cached = nodemailer.createTransport({
      host,
      port,
      secure: useImplicitTls(port),
      ...(user ? { auth: { user, pass: process.env.EMAIL_SMTP_PASSWORD ?? '' } } : {}),
    })
  }
  return cached
}

export const smtpTransport: EmailTransport = {
  name: 'smtp',
  async send(message: OutboundMessage): Promise<void> {
    await getTransporter().sendMail({
      from: { name: message.from.displayName, address: message.from.email },
      to: message.to,
      subject: message.subject,
      html: message.html,
      ...(message.text ? { text: message.text } : {}),
      ...(message.attachments?.length
        ? {
            attachments: message.attachments.map(a => ({
              filename: a.filename,
              content: a.content,
              contentType: a.contentType,
            })),
          }
        : {}),
    })
  },
}

/** Test-only: drop the cached transporter so a test can point at another
 * server. */
export function _resetTransporterForTests(): void {
  cached = null
}
