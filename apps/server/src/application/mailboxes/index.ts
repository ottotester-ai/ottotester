/**
 * The workspace's test mailbox: connect, update, test and disconnect.
 *
 * Layer: `application/`. It joins the repository (`domain/mailboxes`) to
 * the sign-in check (`infrastructure/email/imapClient`), the way
 * `application/issueTracking` joins the tracker connection to its
 * adapters, and the routes stay a thin layer over it. Reading mail is
 * here too (`findEmail`), so tests and agents have one way to reach the
 * mailbox.
 *
 * **Sign in first, then save.** Connect and update sign in with the new
 * details before anything is written, so a mistake never replaces details
 * that work. An update that leaves the password out signs in with the
 * saved one and keeps it.
 *
 * **Messages.** Every plain-language message about a failed sign-in comes
 * from `signInFailureMessage`, here, for the API and the screen alike, so
 * the two can't drift apart. Logs carry only the failure's code.
 */
import * as mailboxes from '@server/domain/mailboxes/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { checkSignIn, findMessage, markRead, SIGN_IN_TIMEOUT_MS, type SignInFailure } from '@server/infrastructure/email/imapClient.js'
import { parseEmail, type EmailAttachment, type ParsedEmail } from '@server/infrastructure/email/parseEmail.js'
import { getVirusScanner } from '@server/infrastructure/virusScanning/index.js'
import { downloadCheckLimitBytes } from '@server/application/fixtures/runtime.js'
import { findCode, findLinks, hideCode } from './emailContent.js'

export type { SignInFailure }

/** What an admin sends to connect or update. On update, a missing
 * `password` keeps the saved one. */
export interface MailboxInput extends mailboxes.MailboxDetails {
  password?: string
}

/** The mailbox as the API returns it: the redacted view plus the message
 * for the last failed check, when there was one. */
export type MailboxView = mailboxes.RedactedMailboxConnection & { lastCheckMessage?: string }

export type SaveOutcome =
  | { status: 'saved'; mailbox: MailboxView }
  | { status: 'refused'; reason: SignInFailure; message: string }
  | { status: 'exists' }
  | { status: 'missing' }
  | { status: 'changed' }

export type CheckOutcome =
  | { status: 'checked'; ok: true; mailbox: MailboxView }
  | { status: 'checked'; ok: false; reason: SignInFailure; message: string; mailbox: MailboxView }
  | { status: 'missing' }

// ── Input ──────────────────────────────────────────────────────────────

const ADDRESS = /^[^\s@+]+@[^\s@]+\.[^\s@]+$/
/** A host name or an IPv4 address: labels of letters, digits and
 * hyphens. An IPv6 address is accepted separately, in brackets or bare. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i
const IPV6 = /^\[?[0-9a-f:.]+\]?$/i

/**
 * Read and check a connect or update body. With `passwordRequired`
 * (connect) the password must be there; otherwise a missing one means
 * "keep the saved one". An empty password is refused either way. Returns
 * the details, or a message saying what to fix.
 */
export function parseMailboxInput(
  body: unknown,
  { passwordRequired }: { passwordRequired: boolean },
): { ok: true; input: MailboxInput } | { ok: false; message: string } {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>
  const address = typeof b.address === 'string' ? b.address.trim().toLowerCase() : ''
  if (!address || address.length > 320 || !ADDRESS.test(address)) {
    return {
      ok: false,
      message: address.includes('+')
        ? "Use the mailbox's own address, without a + part. Each run adds its own."
        : "Enter the mailbox's email address, such as casey@acme.com.",
    }
  }
  const host = typeof b.host === 'string' ? b.host.trim() : ''
  if (!host || !(HOST_NAME.test(host) || (host.includes(':') && IPV6.test(host)))) {
    return { ok: false, message: "Enter the mail server's name only, such as imap.gmail.com, with no imap:// or port." }
  }
  const port = typeof b.port === 'string' && /^\d+$/.test(b.port) ? Number(b.port) : b.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: 'Enter a port between 1 and 65535. Most mail servers use 993.' }
  }
  if (typeof b.secure !== 'boolean') {
    return { ok: false, message: 'Say whether to use a secure connection (true or false).' }
  }
  const username = typeof b.username === 'string' ? b.username.trim() : ''
  if (!username || username.length > 320) {
    return { ok: false, message: 'Enter the username the mail server signs in with, usually the email address.' }
  }
  let password: string | undefined
  if (b.password !== undefined) {
    if (typeof b.password !== 'string' || b.password.length === 0) {
      return { ok: false, message: "The password can't be empty. Leave it out to keep the saved one." }
    }
    password = b.password
  } else if (passwordRequired) {
    return { ok: false, message: "Enter the mailbox's password. For Gmail, use an app password." }
  }
  return {
    ok: true,
    input: { address, host: host.replace(/^\[|\]$/g, ''), port, secure: b.secure, username, ...(password !== undefined ? { password } : {}) },
  }
}

// ── Messages ───────────────────────────────────────────────────────────

/**
 * The plain-language message for a failed sign-in. `saved` words it for a
 * check of details that are already saved, where the fix is Update
 * credentials, rather than for the form being filled in.
 */
export function signInFailureMessage(
  reason: SignInFailure,
  where: { host: string; port: number },
  { saved = false }: { saved?: boolean } = {},
): string {
  switch (reason) {
    case 'wrong-password':
      return saved
        ? 'The mail server refused the username or password. Update credentials with a new app password.'
        : 'The mail server refused the username or password. For Gmail, use an app password, not your normal password.'
    case 'unreachable':
      return `OttoTester couldn't reach ${where.host} on port ${where.port}. Check the server name and port.`
    case 'timeout':
      return `${where.host} didn't answer within ${SIGN_IN_TIMEOUT_MS / 1000} seconds. Check the server name and port, then try again.`
    case 'certificate':
      return "The mail server's security certificate couldn't be checked, so OttoTester didn't sign in."
    case 'no-secure-connection':
      return "This mail server doesn't offer a secure connection. OttoTester signs in without one only to a server on your own network."
    case 'oauth-only':
      return "This mail server only allows sign-in through Microsoft or Google. That isn't supported yet. This includes Microsoft 365 and Outlook.com."
    case 'address-refused':
      return "OttoTester doesn't connect to that server's address. Use your mail server's own name."
    case 'failed':
      return "OttoTester couldn't sign in to the mailbox. Check the details and try again."
  }
}

/** The redacted view, with the message for the last failed check. */
function viewOf(doc: mailboxes.IMailboxConnection): MailboxView {
  const view = mailboxes.toRedactedView(doc)
  return view.lastCheckError
    ? { ...view, lastCheckMessage: signInFailureMessage(view.lastCheckError, view, { saved: true }) }
    : view
}

function logRefusal(action: string, where: { host: string; port: number }, reason: SignInFailure): void {
  // The code only: the server's reply and the username stay out of logs.
  console.warn(`[mailboxes] ${action}: sign-in to ${where.host}:${where.port} failed (${reason})`)
}

// ── Use cases ──────────────────────────────────────────────────────────

/** The workspace's test mailbox, or `null` when none is connected. */
export async function getMailbox(workspaceId: string): Promise<MailboxView | null> {
  const doc = await mailboxes.findByWorkspace(workspaceId)
  return doc ? viewOf(doc) : null
}

/** Connect the workspace's test mailbox: sign in, then save. */
export async function connect(workspaceId: string, input: MailboxInput & { password: string }): Promise<SaveOutcome> {
  if (await mailboxes.findByWorkspace(workspaceId)) return { status: 'exists' }
  const result = await checkSignIn(input)
  if (!result.ok) {
    logRefusal('connect', input, result.reason)
    return { status: 'refused', reason: result.reason, message: signInFailureMessage(result.reason, input) }
  }
  try {
    const doc = await mailboxes.create(workspaceId, input, new Date())
    return { status: 'saved', mailbox: viewOf(doc) }
  } catch (err) {
    if (err instanceof mailboxes.MailboxExistsError) return { status: 'exists' }
    throw err
  }
}

/** Update the saved details: sign in with them (and the saved password
 * when none is given), then save. A failed sign-in changes nothing. */
export async function update(workspaceId: string, input: MailboxInput): Promise<SaveOutcome> {
  const stored = await mailboxes.findByWorkspace(workspaceId)
  if (!stored) return { status: 'missing' }
  const password = input.password ?? mailboxes.decryptMailboxSecret(stored.secret)
  const result = await checkSignIn({ ...input, password })
  if (!result.ok) {
    logRefusal('update', input, result.reason)
    return { status: 'refused', reason: result.reason, message: signInFailureMessage(result.reason, input) }
  }
  try {
    const doc = await mailboxes.replaceDetails(workspaceId, input, new Date(), {
      ...savedDetailsOf(stored),
      address: stored.address,
    })
    return doc ? { status: 'saved', mailbox: viewOf(doc) } : { status: 'missing' }
  } catch (err) {
    // Another admin changed the mailbox while this sign-in ran. Saving now
    // could pair their password with these details, or undo their change.
    if (err instanceof mailboxes.MailboxChangedError) return { status: 'changed' }
    throw err
  }
}

/** The saved details a sign-in reads, to hand to the write that follows
 * it. */
function savedDetailsOf(doc: mailboxes.IMailboxConnection): mailboxes.CheckedDetails {
  return { host: doc.host, port: doc.port, secure: doc.secure, username: doc.username, secret: doc.secret }
}

/** Sign in with the saved details and record when, and whether it
 * worked. A failure keeps the mailbox. */
export async function check(workspaceId: string): Promise<CheckOutcome> {
  const stored = await mailboxes.findByWorkspace(workspaceId)
  if (!stored) return { status: 'missing' }
  const result = await checkSignIn({
    host: stored.host,
    port: stored.port,
    secure: stored.secure,
    username: stored.username,
    password: mailboxes.decryptMailboxSecret(stored.secret),
  })
  if (!result.ok) logRefusal('test', stored, result.reason)
  const recorded = await mailboxes.recordCheck(workspaceId, savedDetailsOf(stored), {
    at: new Date(),
    ...(result.ok ? {} : { error: result.reason }),
  })
  // The details changed while the check ran, so its result belongs to
  // details that are gone. Answer with the mailbox as it is now.
  const now = recorded ?? (await mailboxes.findByWorkspace(workspaceId))
  if (!now) return { status: 'missing' }
  return result.ok
    ? { status: 'checked', ok: true, mailbox: viewOf(now) }
    : {
        status: 'checked',
        ok: false,
        reason: result.reason,
        message: signInFailureMessage(result.reason, stored, { saved: true }),
        mailbox: viewOf(now),
      }
}

/** Delete the workspace's test mailbox and its saved password. */
export async function disconnect(workspaceId: string): Promise<boolean> {
  return mailboxes.deleteByWorkspace(workspaceId)
}

// ── Reading an email ───────────────────────────────────────────────────

/** How long one look in the mailbox may take: connecting, searching and
 * fetching one email. */
export const MAIL_READ_TIMEOUT_MS = 30_000

/** The largest email read, in bytes: twice the largest file the virus
 * check takes, so an attachment of that size still fits once the email
 * has encoded it. */
export function largestEmailBytes(): number {
  return 2 * downloadCheckLimitBytes()
}

/** What a test or an agent asks for. */
export interface EmailQuery {
  /** The address the email was sent to, `+tag` included. */
  to: string
  /** Text the subject must contain, in any letter case. */
  subject?: string
  /** The earliest arrival time that counts. */
  since: Date
  /** Emails this caller was already given, by id. */
  skip?: readonly string[]
  /** Stops the look early, when the caller has gone. */
  signal?: AbortSignal
}

export interface FoundEmail {
  /** The mailbox's own name for the email, to pass back in `skip`. */
  id: string
  from: string
  subject: string
  /** The subject with any one-time code hidden, for a report. */
  shownSubject: string
  receivedAt: Date
  text: string
  links: string[]
  code: string | null
  attachments: EmailAttachment[]
}

/** Why the mailbox couldn't be read, when trying again later can help. */
const PASSING_TROUBLE: ReadonlySet<SignInFailure> = new Set(['unreachable', 'timeout', 'failed'])

export type FindEmailOutcome =
  | { status: 'found'; email: FoundEmail }
  | { status: 'none' }
  | { status: 'no-mailbox'; message: string }
  | { status: 'wrong-address'; message: string }
  | { status: 'unreadable'; reason: SignInFailure; retry: boolean; message: string }
  | { status: 'too-large'; message: string }
  | { status: 'attachment-refused'; message: string }

/** Whether `to` is the mailbox's address once any `+tag` is taken off. */
function isMailboxAddress(to: string, mailboxAddress: string): boolean {
  const at = to.lastIndexOf('@')
  if (at < 1) return false
  const local = to.slice(0, at).split('+')[0]
  return `${local}${to.slice(at)}`.toLowerCase() === mailboxAddress.toLowerCase()
}

/** The virus check for one attachment, by the download check's rules: an
 * infected, too large or unchecked file stops the email from being
 * opened. Returns the message when it does. */
async function attachmentRefusal(attachment: EmailAttachment, orgId: string | null): Promise<string | null> {
  const name = attachment.name
  if (attachment.content.length === 0) return null
  if (attachment.content.length > downloadCheckLimitBytes()) {
    return `${name}, attached to the email, is too large to check for viruses, so the email was not opened.`
  }
  if (!orgId) {
    return `${name}, attached to the email, couldn't be checked for viruses, so the email was not opened. This workspace has no organization.`
  }
  const result = await getVirusScanner({ orgId }).scan(attachment.content)
  if (result.kind === 'clean') return null
  if (result.kind === 'infected') {
    const found = result.signatures.length > 0 ? result.signatures.join(', ') : 'a virus'
    return `${name}, attached to the email, has a virus (${found}), so the email was not opened.`
  }
  return `${name}, attached to the email, couldn't be checked for viruses, so the email was not opened. The virus scanner is not available.`
}

/**
 * Find the email a test or an agent asked for, in the workspace's test
 * mailbox: the one way mail is read. The rules for which email counts are
 * `pickMessage`'s. Every attachment passes the virus check before the
 * email is returned. Only an email that is returned is marked read, and
 * nothing is ever deleted.
 *
 * Nothing from the email is logged or saved: logs carry only failure
 * codes, and the email exists only in what this returns.
 */
export async function findEmail(workspaceId: string, query: EmailQuery): Promise<FindEmailOutcome> {
  const stored = await mailboxes.findByWorkspace(workspaceId)
  if (!stored) {
    return {
      status: 'no-mailbox',
      message: 'No test mailbox is connected to this workspace. An admin can connect one in Workspace Settings → Integrations.',
    }
  }
  if (!isMailboxAddress(query.to, stored.address)) {
    return {
      status: 'wrong-address',
      message: `${query.to} isn't the test mailbox's address. Use ${stored.address}, or a "new value each run" Test Data column whose value is that address.`,
    }
  }
  const signIn = {
    host: stored.host,
    port: stored.port,
    secure: stored.secure,
    username: stored.username,
    password: mailboxes.decryptMailboxSecret(stored.secret),
  }
  const result = await findMessage(
    signIn,
    { to: query.to, since: query.since, subject: query.subject, skip: query.skip, maxBytes: largestEmailBytes() },
    { timeoutMs: MAIL_READ_TIMEOUT_MS, signal: query.signal },
  )
  if (!result.ok) {
    logRefusal('read', stored, result.reason)
    return {
      status: 'unreadable',
      reason: result.reason,
      retry: PASSING_TROUBLE.has(result.reason),
      message: signInFailureMessage(result.reason, stored, { saved: true }),
    }
  }
  const found = result.found
  if (found.kind === 'none') return { status: 'none' }
  if (found.kind === 'too-large') {
    const mb = Math.round((largestEmailBytes() / (1024 * 1024)) * 100) / 100
    return { status: 'too-large', message: `The email to ${query.to} is larger than ${mb} MB, the most OttoTester reads.` }
  }
  let parsed: ParsedEmail
  try {
    parsed = await parseEmail(found.source)
  } catch {
    console.warn('[mailboxes] read: an email could not be parsed')
    return { status: 'unreadable', reason: 'failed', retry: false, message: `The email to ${query.to} couldn't be read.` }
  }
  if (parsed.attachments.length > 0) {
    const orgId = await getOrgIdForWorkspace(workspaceId)
    for (const attachment of parsed.attachments) {
      const refusal = await attachmentRefusal(attachment, orgId)
      if (refusal) return { status: 'attachment-refused', message: refusal }
    }
  }
  // Marked read only now, once the email passed every check and is being
  // handed on, and only while the caller still waits for it. A failure to
  // mark it doesn't hold the email back: which email counts never depends
  // on whether it was read.
  if (!query.signal?.aborted) {
    const marked = await markRead(signIn, found.id, { timeoutMs: MAIL_READ_TIMEOUT_MS, signal: query.signal })
    if (!marked.ok) logRefusal('mark read', stored, marked.reason)
  }
  const code = findCode(parsed.subject, parsed.text, parsed.markedCode)
  return {
    status: 'found',
    email: {
      id: found.id,
      from: parsed.from,
      subject: parsed.subject,
      shownSubject: code ? hideCode(parsed.subject, code) : parsed.subject,
      receivedAt: found.receivedAt,
      text: parsed.text,
      links: findLinks(parsed.text, parsed.html),
      code,
      attachments: parsed.attachments,
    },
  }
}
