/**
 * Signed `state` token for the GitHub App install flow.
 *
 * The install is a cookie-authenticated GET round-trip: `/install`
 * sends the browser to GitHub, GitHub sends it back to `/setup`. If
 * `state` were just the raw workspace id, a crafted link
 * `/setup?state=<victimWs>&installation_id=<attackerInstall>` could
 * trick a logged-in admin into binding the attacker's installation to
 * their workspace (classic CSRF on a state-mutating GET).
 *
 * So `/install` mints an HMAC-signed token over `{ workspaceId,
 * userId, expiry }` and `/setup` verifies it: an attacker can't forge
 * a token for someone else's workspace, the token expires, and it's
 * bound to the user who started the flow.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

/** Install flows are short — 10 minutes is ample for the GitHub
 * round-trip and bounds the replay window. */
const STATE_TTL_MS = 10 * 60 * 1000

export interface InstallState {
  workspaceId: string
  userId: string
}

interface StatePayload {
  w: string
  u: string
  /** Absolute expiry, epoch ms. */
  e: number
}

/** Mint a signed, expiring `state` token binding the install flow to
 * a workspace + the user who started it. `secret` is the GitHub App
 * webhook secret (a high-entropy, GitHub-integration-scoped value). */
export function signInstallState(
  workspaceId: string,
  userId: string,
  secret: string,
): string {
  const payload: StatePayload = { w: workspaceId, u: userId, e: Date.now() + STATE_TTL_MS }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

/** Read the embedded workspaceId from an install-state token WITHOUT
 * verifying the signature or expiry — caller MUST treat the value as
 * untrusted user input, NOT an authorization assertion.
 *
 * The only legitimate use is friendly routing on the post-callback
 * error path: when `verifyInstallState` returned null (forged /
 * expired / wrong-secret), we still want to land the user back on
 * their workspace's integrations tab with a status banner rather than
 * a bare HTTP error. Peeking at the unverified payload lets us
 * recover the workspaceId for the redirect URL; nothing inside the
 * peeked value is treated as authoritative.
 *
 * Returns null on any parse failure — caller should fall back to a
 * generic landing in that case.
 *
 * Introduced so the `/setup` invalid-state branch can redirect
 * back to the integrations tab with `?github=error-expired-state`
 * instead of emitting a plain-text 400. */
export function peekInstallStateWorkspaceId(
  token: string | undefined,
): string | null {
  if (!token) return null
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StatePayload
    if (typeof parsed.w !== 'string' || !parsed.w) return null
    // Reject anything outside the safe Mongo-id shape. The peeked
    // value flows into a redirect URL path AND a query param; without
    // this guard a crafted state token with whitespace, control
    // characters, or path delimiters could produce a malformed
    // Location header or open-redirect-adjacent routing manipulation.
    // Legit workspaceIds are ObjectId hex (24 chars) or compact
    // slug-shaped — the regex is intentionally narrow.
    if (!/^[A-Za-z0-9_-]+$/.test(parsed.w) || parsed.w.length > 64) return null
    return parsed.w
  } catch {
    return null
  }
}

/** The body of a token whose signature checks out against `signed`,
 * the exact string that was signed, or null. */
function signatureMatches(token: string, secret: string, signed: (body: string) => string): string | null {
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(signed(body)).digest('base64url')
  const received = Buffer.from(sig)
  const computed = Buffer.from(expected)
  if (received.length !== computed.length || !timingSafeEqual(received, computed)) return null
  return body
}

/** Verify + parse an install-state token. Returns null if the token
 * is missing, malformed, has a bad signature, or has expired. */
export function verifyInstallState(
  token: string | undefined,
  secret: string,
): InstallState | null {
  if (!token) return null
  const body = signatureMatches(token, secret, (b) => b)
  if (!body) return null
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StatePayload
    if (
      typeof parsed.w !== 'string' ||
      typeof parsed.u !== 'string' ||
      typeof parsed.e !== 'number'
    ) {
      return null
    }
    if (Date.now() > parsed.e) return null
    return { workspaceId: parsed.w, userId: parsed.u }
  } catch {
    return null
  }
}

// ── Confirm state: the sign-in step after install ──────────────────────
//
// GitHub's install redirect carries an `installation_id` anyone can edit,
// so where the App's client settings are set, `/setup` does not save it.
// It sends the person through GitHub's sign-in instead, and the callback
// checks the install is in that person's own list. This token carries
// what `/setup` learned across that round-trip: the workspace, the
// person, the install id, and a nonce. `/setup` stores the nonce and the
// callback consumes it, so the token works once.
//
// It is signed over `confirm.` + body, so it can never verify as an
// install-state token or the reverse: each callback accepts only its own.

export interface ConfirmState {
  workspaceId: string
  userId: string
  installationId: number
  /** Stored when the token is issued and consumed by the callback; a
   * second use finds nothing and is refused. */
  nonce: string
  /** When the token stops being accepted. Also how long its nonce must
   * be remembered. */
  expiresAt: Date
}

interface ConfirmPayload {
  w: string
  u: string
  i: number
  n: string
  e: number
}

const confirmSigned = (body: string) => `confirm.${body}`

/** Mint the confirm state for one connect. Expires with the same
 * 10-minute window as the install state. Returns the token with its nonce
 * and expiry, which the caller stores so the callback can use it once. */
export function signConfirmState(
  workspaceId: string,
  userId: string,
  installationId: number,
  secret: string,
): { token: string; nonce: string; expiresAt: Date } {
  const payload: ConfirmPayload = {
    w: workspaceId,
    u: userId,
    i: installationId,
    n: randomBytes(16).toString('base64url'),
    e: Date.now() + STATE_TTL_MS,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', secret).update(confirmSigned(body)).digest('base64url')
  return { token: `${body}.${sig}`, nonce: payload.n, expiresAt: new Date(payload.e) }
}

/** Verify + parse a confirm state. Null when missing, malformed, signed
 * as anything else, or expired. That the nonce is still unused is the
 * caller's to check, by consuming what `/setup` stored for it. */
export function verifyConfirmState(
  token: string | undefined,
  secret: string,
): ConfirmState | null {
  if (!token) return null
  const body = signatureMatches(token, secret, confirmSigned)
  if (!body) return null
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ConfirmPayload
    if (
      typeof p.w !== 'string' ||
      typeof p.u !== 'string' ||
      typeof p.n !== 'string' ||
      !Number.isInteger(p.i) || p.i <= 0 ||
      typeof p.e !== 'number'
    ) {
      return null
    }
    if (Date.now() > p.e) return null
    return { workspaceId: p.w, userId: p.u, installationId: p.i, nonce: p.n, expiresAt: new Date(p.e) }
  } catch {
    return null
  }
}
