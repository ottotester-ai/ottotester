/**
 * imapClient — reads a test mailbox over IMAP, the standard way mail
 * programs read a mailbox: checks a sign-in, and finds one email.
 *
 * Layer: `infrastructure/`. It is network plumbing with no idea what a
 * workspace or a test is, and it sits beside `transport.ts`, which sends
 * mail: this module's job is the other half, reading it. The IMAP library
 * (`imapflow`) is imported here and nowhere else.
 *
 * **What every connection guarantees** (`checkSignIn` and `findMessage`
 * share one way of connecting):
 *   - The server name is looked up once. If any address it points to is
 *     one OttoTester never connects to (the cloud metadata addresses, as
 *     for the app scan), nothing is opened. Otherwise it connects to the
 *     addresses it checked, IPv4 first, moving to the next only when no
 *     connection could be made. The name can't be pointed somewhere else
 *     between the check and the connection.
 *   - `secure: true` connects with TLS from the start and checks the
 *     server's certificate against its name. `secure: false` asks for
 *     STARTTLS and checks the certificate the same way. It signs in
 *     without encryption only when the server's address is on the
 *     install's own network (loopback or private), where the password
 *     never crosses the internet. Anywhere else, no STARTTLS means no
 *     sign-in.
 *   - It gives up after `timeoutMs` (15 seconds by default), covering the
 *     lookup, the connection, the sign-in and any reading, or as soon as
 *     the caller's `signal` says to stop.
 *   - A sign-in check opens its own connection and closes it on every
 *     outcome. Looks for an email share at most `MAILBOX_CONNECTION_CAP`
 *     connections per mailbox, reused between looks and closed once idle
 *     for `MAILBOX_IDLE_CLOSE_MS`, so many tests waiting at once stay
 *     under the mail provider's limit. A connection that failed or ran out
 *     of time is closed, never reused.
 *   - A failure is one of `SIGN_IN_FAILURES`. The server's own reply is
 *     never returned or logged, because it can carry the username or
 *     server details.
 *
 * **Which email `findMessage` picks** is `pickMessage`, a plain function
 * so the rule can be checked without a server.
 */
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { ImapFlow } from 'imapflow'
import { APP_UNDER_TEST_POLICY, isAddressAllowed, isOwnNetworkAddress } from '@server/infrastructure/urlFetch/index.js'
import { SIGN_IN_FAILURES, type SignInFailure } from './signInFailures.js'

export { SIGN_IN_FAILURES, type SignInFailure }

export type SignInResult = { ok: true } | { ok: false; reason: SignInFailure }

/** What signing in needs. `password` is plaintext and lives only for the
 * length of the call. */
export interface ImapSignInDetails {
  host: string
  port: number
  secure: boolean
  username: string
  password: string
}

/** How long a sign-in may take, start to finish. */
export const SIGN_IN_TIMEOUT_MS = 15_000

/** The parts a connection reaches outside itself for. Tests replace them
 * to point at a fake server and to stand in for a server on the internet;
 * production uses the defaults. */
export interface MailboxDeps {
  /** Every address the server name points to. */
  resolve: (host: string) => Promise<string[]>
  /** Whether an address is on the install's own network. */
  isOwnNetwork: (ip: string) => boolean
  timeoutMs: number
  /** Stops the work early, as running out of time does. */
  signal?: AbortSignal
  /** How long a shared connection may sit unused before it is closed. */
  idleCloseMs?: number
}

const DEFAULT_DEPS: MailboxDeps = {
  resolve: async (host) => {
    if (isIP(host)) return [host]
    const answers = await dnsLookup(host, { all: true, verbatim: true })
    return answers.map((a) => a.address)
  },
  isOwnNetwork: isOwnNetworkAddress,
  timeoutMs: SIGN_IN_TIMEOUT_MS,
}

/** Node's codes for a certificate that couldn't be checked: expired, not
 * yet valid, self-signed, from an unknown issuer, or for another name. */
const CERTIFICATE_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/** Codes for a connection that never got going or was cut off. */
const UNREACHABLE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EPROTO',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'NoConnection',
  'EConnectionClosed',
  'ClosedAfterConnectText',
  'ClosedAfterConnectTLS',
])

/** Codes for running out of time at any step. */
const TIMEOUT_CODES = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'ETIMEDOUT'])

/** The capabilities a server lists when it takes a password. */
const PASSWORD_AUTH = ['AUTH=PLAIN', 'AUTH=LOGIN']

/** The capabilities a server lists for a Microsoft or Google sign-in. */
const OAUTH_AUTH = ['AUTH=XOAUTH2', 'AUTH=OAUTHBEARER']

/**
 * Which of `SIGN_IN_FAILURES` an error from the connection is. Reads only
 * the error's code and flags, never its message. `capabilities` is what
 * the server listed before it failed, used to tell "wrong password" from
 * "this server takes no password at all".
 */
export function failureOf(err: unknown, capabilities: ReadonlySet<string>): SignInFailure {
  const e = (err ?? {}) as { code?: unknown; authenticationFailed?: unknown; tlsFailed?: unknown }
  const code = typeof e.code === 'string' ? e.code : ''
  // Checked before the TLS flag: a STARTTLS upgrade that fails on the
  // certificate keeps Node's certificate code and is also flagged.
  if (CERTIFICATE_CODES.has(code)) return 'certificate'
  if (TIMEOUT_CODES.has(code)) return 'timeout'
  // Flagged with no code of its own: the server offered no STARTTLS where
  // one was required, or sent data where the secure connection should
  // have started. A flagged upgrade that broke for a network reason falls
  // through to `unreachable` below.
  if (e.tlsFailed === true && (code === '' || code === 'STARTTLS_INJECTION')) return 'no-secure-connection'
  if (UNREACHABLE_CODES.has(code) || code.startsWith('ERR_SSL_')) return 'unreachable'
  // A server that lists `LOGINDISABLED` and no password mechanism won't
  // take a password on this connection. With an OAuth mechanism listed it
  // wants a Microsoft or Google sign-in; without one, it wants the
  // connection secured first.
  const takesPassword = !capabilities.has('LOGINDISABLED') || PASSWORD_AUTH.some((c) => capabilities.has(c))
  if (capabilities.size > 0 && !takesPassword) {
    return OAUTH_AUTH.some((c) => capabilities.has(c)) ? 'oauth-only' : 'no-secure-connection'
  }
  if (e.authenticationFailed === true) return 'wrong-password'
  return 'failed'
}

/**
 * Sign in to the mailbox and sign straight out again. Resolves with
 * `{ ok: true }` or the reason it failed; it never throws for a failure
 * to sign in.
 */
export async function checkSignIn(details: ImapSignInDetails, partial: Partial<MailboxDeps> = {}): Promise<SignInResult> {
  const deps = { ...DEFAULT_DEPS, ...partial }
  const clock = clockFor(deps.timeoutMs, deps.signal)
  try {
    // Its own connection, never a shared one: it checks these details,
    // which may not be saved yet.
    const opened = await openConnection(details, deps, clock, true)
    if (!opened.ok) return opened
    closeQuietly(opened.value)
    return { ok: true }
  } finally {
    clock.stop()
  }
}

// ── Finding one email ──────────────────────────────────────────────────

/** What `findMessage` looks for. */
export interface MessageQuery {
  /** The exact address the email was sent to, `+tag` included. */
  to: string
  /** The earliest arrival time that counts, by the mailbox's own clock. */
  since: Date
  /** Text the subject must contain, in any letter case. */
  subject?: string
  /** Emails already given to this caller, by `id`, which never count. */
  skip?: readonly string[]
  /** The largest email fetched, in bytes. A bigger one is reported, not
   * fetched. */
  maxBytes: number
}

/** One email as the mailbox lists it, before its contents are fetched. */
export interface MessageCandidate {
  /** The mailbox's own name for the email, stable while the mailbox
   * keeps its numbering: `<uidValidity>:<uid>`. */
  id: string
  uid: number
  receivedAt: Date
  subject: string
  /** Every address in To and Cc, lower case. */
  recipients: string[]
  size: number
}

export type FoundMessage =
  | { kind: 'none' }
  | { kind: 'message'; id: string; receivedAt: Date; source: Buffer }
  | { kind: 'too-large'; id: string; receivedAt: Date; size: number }

export type FindMessageResult = { ok: true; found: FoundMessage } | { ok: false; reason: SignInFailure }

/**
 * Which email counts, by the rule a test relies on: sent to exactly `to`
 * (To or Cc, any letter case), received no earlier than `since`, with
 * `subject` in its subject when given, and not already given. Of those,
 * the one the mailbox received first, then the lower message number.
 * Returns `null` when none counts.
 */
export function pickMessage(candidates: readonly MessageCandidate[], query: Omit<MessageQuery, 'maxBytes'>): MessageCandidate | null {
  const to = query.to.toLowerCase()
  const subject = query.subject?.toLowerCase()
  const skip = new Set(query.skip ?? [])
  const since = query.since.getTime()
  const counted = candidates.filter(
    (c) =>
      c.recipients.includes(to) &&
      c.receivedAt.getTime() >= since &&
      (subject === undefined || c.subject.toLowerCase().includes(subject)) &&
      !skip.has(c.id),
  )
  counted.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.uid - b.uid)
  return counted[0] ?? null
}

/** imapflow reports some failed commands by returning false instead of
 * throwing. Read as "nothing found", a dropped connection would look
 * like an empty mailbox, so it is turned into an error here: one the
 * failure codes read as `unreachable` when the connection is gone. */
function commandFailed(client: ImapFlow, command: string): Error {
  const err = new Error(`The mail server didn't complete ${command}`) as Error & { code?: string }
  if (!client.usable) err.code = 'EConnectionClosed'
  return err
}

/** A day before `since`, at midnight: IMAP's arrival search goes by whole
 * days in the server's own time zone, so it is asked for a wider window
 * and the exact time is checked here. */
function searchFrom(since: Date): Date {
  const day = new Date(since.getTime() - 24 * 60 * 60 * 1000)
  day.setUTCHours(0, 0, 0, 0)
  return day
}

/**
 * Find the email `pickMessage` chooses in the inbox and fetch it whole,
 * leaving it unread, on a connection shared with every other look at the
 * same mailbox (`MAILBOX_CONNECTION_CAP`). Never deletes anything. An
 * email over `maxBytes` is reported as too large and not fetched.
 * Resolves with the reason when the mailbox can't be read; it never
 * throws for that.
 */
export async function findMessage(
  details: ImapSignInDetails,
  query: MessageQuery,
  deps: Partial<MailboxDeps> = {},
): Promise<FindMessageResult> {
  const outcome = await onPooledMailbox(details, deps, async (client): Promise<FoundMessage> => {
    const mailbox = client.mailbox && client.mailbox.path === 'INBOX' ? client.mailbox : await client.mailboxOpen('INBOX')
    // On a connection that stayed open, this is how the server reports
    // mail that arrived since the last look.
    await client.noop()
    const uids = await client.search(
      { or: [{ to: query.to }, { cc: query.to }], since: searchFrom(query.since) },
      { uid: true },
    )
    if (uids === false || uids === undefined) throw commandFailed(client, 'SEARCH')
    if (uids.length === 0) return { kind: 'none' }
    const listed = await client.fetchAll(uids.join(','), { uid: true, envelope: true, internalDate: true, size: true }, { uid: true })
    const candidates = listed.flatMap((m): MessageCandidate[] => {
      const receivedAt = m.internalDate === undefined ? null : new Date(m.internalDate)
      if (!receivedAt || Number.isNaN(receivedAt.getTime())) return []
      const addresses = [...(m.envelope?.to ?? []), ...(m.envelope?.cc ?? [])]
      return [{
        id: `${mailbox.uidValidity}:${m.uid}`,
        uid: m.uid,
        receivedAt,
        subject: m.envelope?.subject ?? '',
        recipients: addresses.map((a) => (a.address ?? '').toLowerCase()).filter((a) => a !== ''),
        size: m.size ?? 0,
      }]
    })
    const picked = pickMessage(candidates, query)
    if (!picked) return { kind: 'none' }
    if (picked.size > query.maxBytes) return { kind: 'too-large', id: picked.id, receivedAt: picked.receivedAt, size: picked.size }
    // A peek: fetching leaves the email unread. `markRead` marks it once
    // the caller has checked it and is handing it on.
    const fetched = await client.fetchOne(String(picked.uid), { uid: true, source: true }, { uid: true })
    if (!fetched || !fetched.source) throw commandFailed(client, 'FETCH')
    return { kind: 'message', id: picked.id, receivedAt: picked.receivedAt, source: fetched.source }
  })
  return outcome.ok ? { ok: true, found: outcome.value } : outcome
}

/**
 * Mark the email `findMessage` returned as read, by its `id`, on a shared
 * connection. Nothing is changed when the mailbox has renumbered its
 * emails since (its `uidValidity` moved on), since the number may now
 * belong to another email. Resolves with the reason when the mailbox
 * can't be reached; it never throws for that.
 */
export async function markRead(
  details: ImapSignInDetails,
  id: string,
  deps: Partial<MailboxDeps> = {},
): Promise<{ ok: true; marked: boolean } | { ok: false; reason: SignInFailure }> {
  const [validity, uid] = id.split(':')
  if (!validity || !uid || !/^\d+$/.test(uid)) return { ok: true, marked: false }
  const outcome = await onPooledMailbox(details, deps, async (client): Promise<boolean> => {
    const mailbox = client.mailbox && client.mailbox.path === 'INBOX' ? client.mailbox : await client.mailboxOpen('INBOX')
    if (String(mailbox.uidValidity) !== validity) return false
    if (!(await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true }))) throw commandFailed(client, 'STORE')
    return true
  })
  return outcome.ok ? { ok: true, marked: outcome.value } : outcome
}

// ── The connection ─────────────────────────────────────────────────────

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: SignInFailure }

/** One call's time limit: `outOfTime` settles when time is up or the
 * caller's signal says to stop. */
interface Clock {
  deadline: number
  outOfTime: Promise<'timeout'>
  over: () => boolean
  stop: () => void
}

function clockFor(timeoutMs: number, signal: AbortSignal | undefined): Clock {
  let over = false
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const outOfTime = new Promise<'timeout'>((settle) => {
    const end = () => {
      over = true
      settle('timeout')
    }
    timer = setTimeout(end, timeoutMs)
    if (signal) {
      if (signal.aborted) end()
      onAbort = end
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  return {
    deadline: Date.now() + timeoutMs,
    outOfTime,
    over: () => over,
    stop: () => {
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Open a signed-in connection by the rules in the header. On failure,
 * every connection it started is closed. With `verifyOnly` the library
 * signs straight out again once the sign-in worked.
 */
async function openConnection(
  details: ImapSignInDetails,
  deps: MailboxDeps,
  clock: Clock,
  verifyOnly: boolean,
): Promise<Outcome<ImapFlow>> {
  const addresses = await Promise.race([deps.resolve(details.host).catch(() => null), clock.outOfTime])
  if (addresses === 'timeout') return { ok: false, reason: 'timeout' }
  if (!addresses || addresses.length === 0) return { ok: false, reason: 'unreachable' }
  if (addresses.some((ip) => !isAddressAllowed(details.host, ip, APP_UNDER_TEST_POLICY))) {
    return { ok: false, reason: 'address-refused' }
  }
  // IPv4 first: many machines can look up an IPv6 address but not reach
  // it, and a server on this machine often listens on one family only.
  // The next address is tried only when no connection could be made.
  const ordered = [...addresses].sort((a, b) => (isIP(a) === 4 ? 0 : 1) - (isIP(b) === 4 ? 0 : 1))
  let failure: SignInFailure = 'unreachable'
  for (const ip of ordered) {
    const client = clientFor(details, ip, deps.isOwnNetwork(ip), Math.max(1, clock.deadline - Date.now()), verifyOnly)
    const connecting = client.connect().then(
      () => 'signed-in' as const,
      (err: unknown) => err,
    )
    const connected = await Promise.race([connecting, clock.outOfTime])
    if (connected === 'signed-in') return { ok: true, value: client }
    closeQuietly(client)
    if (connected === 'timeout') return { ok: false, reason: 'timeout' }
    failure = failureOf(connected, capabilitiesOf(client))
    if (failure !== 'unreachable' || Date.now() >= clock.deadline) break
  }
  return { ok: false, reason: failure }
}

// ── Shared connections ─────────────────────────────────────────────────

/** The most connections the server holds open to one mailbox at once.
 * Mail providers cap this per mailbox (Gmail at about 15), and the
 * admin's own mail app and any other OttoTester server need room too.
 * Every test waiting on that mailbox shares these. */
export const MAILBOX_CONNECTION_CAP = 3

/** A shared connection nobody has used for this long is closed. */
export const MAILBOX_IDLE_CLOSE_MS = 30_000

interface Pooled {
  client: ImapFlow
  idleTimer?: NodeJS.Timeout
}

/** The shared connections to one mailbox. `busy` and `opening` both count
 * toward the cap. */
interface Pool {
  idle: Pooled[]
  busy: number
  opening: number
  waiting: Array<() => void>
}

/** One pool per mailbox and set of sign-in details, so details that change
 * never reuse a connection signed in with the old ones. */
const pools = new Map<string, Pool>()

/** The pool's key: the details with a fingerprint of the password, so the
 * password itself is never kept as a key. */
function poolKey(details: ImapSignInDetails): string {
  return createHash('sha256')
    .update(JSON.stringify([details.host, details.port, details.secure, details.username, details.password]))
    .digest('hex')
}

function poolFor(key: string): Pool {
  let pool = pools.get(key)
  if (!pool) {
    pool = { idle: [], busy: 0, opening: 0, waiting: [] }
    pools.set(key, pool)
  }
  return pool
}

/** Let the next caller waiting for a connection try again. */
function wakeOne(pool: Pool): void {
  pool.waiting.shift()?.()
}

function forgetIfEmpty(key: string, pool: Pool): void {
  if (pool.idle.length === 0 && pool.busy === 0 && pool.opening === 0 && pool.waiting.length === 0) pools.delete(key)
}

/**
 * A signed-in connection to the mailbox: a free shared one, a new one when
 * the pool is under its cap, or the next one freed. Waits within the
 * call's own time limit. `reused` says whether it was open already.
 */
async function acquire(
  key: string,
  details: ImapSignInDetails,
  deps: MailboxDeps,
  clock: Clock,
): Promise<{ ok: true; conn: Pooled; reused: boolean } | { ok: false; reason: SignInFailure }> {
  const pool = poolFor(key)
  for (;;) {
    if (clock.over()) return { ok: false, reason: 'timeout' }
    while (pool.idle.length > 0) {
      const conn = pool.idle.pop() as Pooled
      clearTimeout(conn.idleTimer)
      if (conn.client.usable) {
        pool.busy += 1
        return { ok: true, conn, reused: true }
      }
      closeQuietly(conn.client)
    }
    if (pool.busy + pool.opening < MAILBOX_CONNECTION_CAP) {
      pool.opening += 1
      const opened = await openConnection(details, deps, clock, false).finally(() => {
        pool.opening -= 1
      })
      if (!opened.ok) {
        // The slot is free again for whoever waits next.
        wakeOne(pool)
        forgetIfEmpty(key, pool)
        return opened
      }
      opened.value.on('close', () => {
        const at = pool.idle.findIndex((c) => c.client === opened.value)
        if (at >= 0) {
          clearTimeout(pool.idle[at].idleTimer)
          pool.idle.splice(at, 1)
          forgetIfEmpty(key, pool)
        }
      })
      pool.busy += 1
      return { ok: true, conn: { client: opened.value }, reused: false }
    }
    let woken: () => void = () => {}
    const turn = new Promise<'turn'>((resolve) => {
      woken = () => resolve('turn')
      pool.waiting.push(woken)
    })
    if ((await Promise.race([turn, clock.outOfTime])) === 'timeout') {
      const at = pool.waiting.indexOf(woken)
      if (at >= 0) pool.waiting.splice(at, 1)
      forgetIfEmpty(key, pool)
      return { ok: false, reason: 'timeout' }
    }
  }
}

/** Give a connection back. A healthy one waits, idle, for the next caller
 * and is closed after `idleCloseMs` unused; any other is closed. */
function release(key: string, conn: Pooled, healthy: boolean, idleCloseMs: number): void {
  const pool = poolFor(key)
  pool.busy -= 1
  if (healthy && conn.client.usable) {
    conn.idleTimer = setTimeout(() => {
      const at = pool.idle.indexOf(conn)
      if (at >= 0) pool.idle.splice(at, 1)
      closeQuietly(conn.client)
      forgetIfEmpty(key, pool)
    }, idleCloseMs)
    conn.idleTimer.unref?.()
    pool.idle.push(conn)
  } else {
    closeQuietly(conn.client)
  }
  wakeOne(pool)
  forgetIfEmpty(key, pool)
}

/** How many connections the server holds to a mailbox right now, open or
 * opening. For tests. */
export function openMailboxConnections(details: ImapSignInDetails): number {
  const pool = pools.get(poolKey(details))
  return pool ? pool.idle.length + pool.busy + pool.opening : 0
}

/**
 * Run `work` on a shared connection to the mailbox, by the rules in the
 * header, then give the connection back. A connection that failed or ran
 * out of time mid-work is closed, never reused. When a reused connection
 * fails, the work is tried once more on a new one, since the server may
 * have dropped it while it sat idle.
 */
async function onPooledMailbox<T>(
  details: ImapSignInDetails,
  partial: Partial<MailboxDeps>,
  work: (client: ImapFlow, stillWanted: () => boolean) => Promise<T>,
): Promise<Outcome<T>> {
  const deps = { ...DEFAULT_DEPS, ...partial }
  const idleCloseMs = deps.idleCloseMs ?? MAILBOX_IDLE_CLOSE_MS
  const key = poolKey(details)
  const clock = clockFor(deps.timeoutMs, deps.signal)
  try {
    for (let attempt = 0; ; attempt += 1) {
      const got = await acquire(key, details, deps, clock)
      if (!got.ok) return got
      const working = work(got.conn.client, () => !clock.over()).then(
        (value) => ({ value }),
        (err: unknown) => ({ err }),
      )
      const done = await Promise.race([working, clock.outOfTime])
      if (done === 'timeout') {
        release(key, got.conn, false, idleCloseMs)
        return { ok: false, reason: 'timeout' }
      }
      if ('err' in done) {
        release(key, got.conn, false, idleCloseMs)
        if (got.reused && attempt === 0) continue
        return { ok: false, reason: failureOf(done.err, capabilitiesOf(got.conn.client)) }
      }
      release(key, got.conn, true, idleCloseMs)
      return { ok: true, value: done.value }
    }
  } finally {
    clock.stop()
  }
}

/** A client for one address of the server, with the secure-connection
 * rule applied. `verifyOnly` signs out straight after signing in. */
function clientFor(details: ImapSignInDetails, ip: string, ownNetwork: boolean, timeoutMs: number, verifyOnly: boolean): ImapFlow {
  const client = new ImapFlow({
    host: ip,
    // The certificate is checked against the name the admin typed, not
    // the address it was looked up to.
    ...(isIP(details.host) ? {} : { servername: details.host }),
    port: details.port,
    secure: details.secure,
    // Without TLS from the start: STARTTLS is required off the install's
    // own network, and taken when offered on it.
    ...(details.secure || ownNetwork ? {} : { doSTARTTLS: true }),
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    auth: { user: details.username, pass: details.password },
    verifyOnly,
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    clientInfo: { name: 'OttoTester' },
  })
  // A connection error is also raised as an event; without a listener Node
  // would treat it as unhandled. `connect()` reports it to the caller.
  client.on('error', () => {})
  return client
}

/** The capability names the server listed, upper case. */
function capabilitiesOf(client: ImapFlow): ReadonlySet<string> {
  const caps = (client as unknown as { capabilities?: Map<string, unknown> }).capabilities
  return new Set(caps ? [...caps.keys()].map((k) => k.toUpperCase()) : [])
}

/** Close the connection whatever state it is in. After a sign-out this
 * only closes what is left; in every other case it closes the socket. */
function closeQuietly(client: ImapFlow): void {
  try {
    client.close()
  } catch {
    // Already closed.
  }
}
