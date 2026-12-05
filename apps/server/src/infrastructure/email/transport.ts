/**
 * How mail leaves this system, and the one place that decides.
 *
 * **What was wrong.** AWS SES was not a choice, it was the only way. A
 * self-hoster had to open an AWS account and verify a domain before the
 * first person could create a user, because signing up sends a
 * verification mail and signing in requires the address to be verified.
 * Their own mail server would not do. Worse, `.env.example` shipped our
 * own sender address, so a first run tried to send through SES with no
 * credentials and stopped there.
 *
 * **The seam.** `EMAIL_PROVIDER` names the supplier as a value, so
 * changing suppliers costs a setting rather than a rewrite. That is the
 * rule in CLAUDE.md that a name like `AWS_SES_REGION` breaks. The shape
 * follows `infrastructure/search/searchProvider.ts`, which already does
 * this for web search.
 *
 * **What lives here rather than in an adapter.** Everything that does not
 * depend on the supplier: the subject prefix and sender name from
 * AppSettings, and reading `EMAIL_FROM`. An adapter that had to remember
 * those would be a place for two adapters to drift apart.
 */
import { resolveEmailTemplateOverrides } from '@server/db/models/AppSettings.js'
import type {
  EmailAttachment,
  EmailEventType,
  EmailTransport,
  OutboundMessage,
} from './transportTypes.js'

export type {
  EmailAttachment,
  EmailEventType,
  EmailTransport,
  OutboundMessage,
  ParsedFrom,
} from './transportTypes.js'

export interface SendEmailParams {
  to: string
  subject: string
  html: string
  text?: string
  /** What this message is for. Logged when mail is off; the recipient
   * and the subject never are. */
  eventType: EmailEventType
  /** Optional attachments (e.g. PDF reports). Switches the MIME
   * structure from `multipart/alternative` to `multipart/mixed`. */
  attachments?: EmailAttachment[]
}

/**
 * The transport that drops everything.
 *
 * Not a stub and not a dev convenience: it is what `.env.example` ships,
 * and it is what makes a first run work with no mail server anywhere. It
 * logs what kind of message it dropped, so an admin whose invitation went
 * nowhere gets a signal at the moment it happens, and it logs nothing
 * else, so that signal costs no privacy.
 */
const noneTransport: EmailTransport = {
  name: 'none',
  send(message: OutboundMessage): Promise<void> {
    console.log(`[email] not sent, mail is off: ${message.eventType}`)
    return Promise.resolve()
  },
}

/** Supplier names this understands. The value names the supplier; the
 * setting name never does. */
export type EmailProviderName = 'ses' | 'smtp' | 'none'

/**
 * Which supplier is selected.
 *
 * Absent means `ses`. Nothing sets this setting today, so absent has to
 * mean "nobody has chosen yet", and the answer that changes nothing is
 * what happens now. A fresh `.env.example` carries `none` explicitly, so
 * a newcomer still gets a first run that works, while an install that
 * upgrades without editing its config keeps sending.
 */
export function resolveProviderName(): EmailProviderName {
  const raw = (process.env.EMAIL_PROVIDER ?? '').trim().toLowerCase()
  if (raw === '') return 'ses'
  if (raw === 'ses' || raw === 'smtp' || raw === 'none') return raw
  throw new Error(
    `[email] EMAIL_PROVIDER is "${raw}", which is not one of ses, smtp or none.`,
  )
}

let cached: EmailTransport | null = null

/**
 * The selected transport, loaded the first time it is needed.
 *
 * Loaded lazily rather than imported at the top, so an install only pays
 * for the supplier it actually uses. That matters most for the shipped
 * default: `none` is what `.env.example` sets, and it has no business
 * pulling in the AWS SDK and a mail library to send nothing.
 */
async function getTransport(): Promise<EmailTransport> {
  if (!cached) {
    const name = resolveProviderName()
    if (name === 'none') {
      cached = noneTransport
    } else if (name === 'smtp') {
      cached = (await import('./smtpTransport.js')).smtpTransport
    } else {
      cached = (await import('./sesTransport.js')).sesTransport
    }
  }
  return cached
}

/**
 * Whether mail can actually go out.
 *
 * Asked by the auth module, which will not let anyone sign in until they
 * have verified their address. Requiring that on an install with no way
 * to send the verification mail locks the first user out of a system
 * running on their own machine.
 */
export function canSend(): boolean {
  return resolveProviderName() !== 'none'
}

/** One line at boot, so an install with mail off says so plainly instead
 * of looking broken later. */
export function describeEmailSetup(): string {
  const name = resolveProviderName()
  return name === 'none'
    ? '[email] mail is off (EMAIL_PROVIDER=none). Nothing will be sent, and new users do not have to verify their address.'
    : `[email] sending through ${name}.`
}

export async function sendEmail(params: SendEmailParams): Promise<void> {
  const { to, subject, html, text, eventType, attachments } = params
  const overrides = resolveEmailTemplateOverrides()
  // Apply the AppSettings subject prefix (single trailing space so
  // `[Staging]` renders as `[Staging] Verify your OttoTester email`,
  // not `[Staging]Verify…`). Empty / unset prefix passes through
  // untouched.
  const finalSubject = overrides.subjectPrefix.value
    ? `${overrides.subjectPrefix.value} ${subject}`
    : subject

  const transport = await getTransport()

  // Nothing below matters when there is nowhere to send, and resolving a
  // sender address we will not use would turn "mail is off" into a
  // configuration error.
  if (transport.name === 'none') {
    await transport.send({
      from: { email: '', displayName: '' },
      to,
      subject: finalSubject,
      html,
      text,
      eventType,
      attachments,
    })
    return
  }

  const from = resolveSender()
  if (!from) {
    // A real supplier was chosen, so an unset sender is a configuration
    // error rather than a reason to quietly do nothing. The old dev
    // no-op lived here; `EMAIL_PROVIDER=none` is what says "do not send"
    // now, and saying it outright beats inferring it from a blank.
    throw new Error(
      `[email] EMAIL_FROM is not set and EMAIL_PROVIDER is ${transport.name}. Set a sender address, or set EMAIL_PROVIDER=none to turn mail off.`,
    )
  }

  try {
    await transport.send({ from, to, subject: finalSubject, html, text, eventType, attachments })
    const attachmentNote = attachments?.length ? ` attachments=${attachments.length}` : ''
    console.log(`[email] sent to=${to} subject="${finalSubject}"${attachmentNote}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[email] send failed to=${to}: ${msg}`)
    throw err
  }
}

/**
 * The sender every message goes out as, or null when email is off or
 * `EMAIL_FROM` is unset.
 *
 * `sendEmail` uses this, and so does anything that tells a person who
 * their mail will come from, so the two cannot disagree. The display
 * name saved in AppSettings wins over the one in `EMAIL_FROM`, but the
 * address never changes: a supplier verifies the sender by its address,
 * so overriding it would break delivery.
 */
export function resolveSender(): { email: string; displayName: string } | null {
  if (!canSend()) return null
  const fromRaw = process.env.EMAIL_FROM?.trim()
  if (!fromRaw) return null
  const parsed = parseFromAddress(fromRaw)
  const senderName = resolveEmailTemplateOverrides().senderName.value
  return senderName ? { email: parsed.email, displayName: senderName } : parsed
}

/** "Display Name <email@example.com>" → { email, displayName }. Bare
 * emails pass through with an empty displayName. Lives here rather than
 * in an adapter because every supplier needs the same answer. */
export function parseFromAddress(raw: string): { email: string; displayName: string } {
  const match = raw.match(/^(.+?)\s*<(.+)>$/)
  if (!match) return { email: raw, displayName: '' }
  return {
    displayName: match[1]!.replace(/^["']|["']$/g, ''),
    email: match[2]!,
  }
}

/** Test-only: drop the cached transport so a test can select another. */
export function _resetTransportForTests(): void {
  cached = null
}
