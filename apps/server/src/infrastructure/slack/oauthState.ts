/**
 * Signed `state` token for the Slack OAuth install flow.
 *
 * The Slack OAuth round-trip is a cookie-authenticated GET sequence:
 * the frontend POSTs `/initiate` (workspace-permission gated), the
 * server returns a Slack authorize URL carrying our `state` token,
 * the browser visits Slack, Slack redirects to our `GET
 * /api/slack/oauth/callback?state=...&code=...`. If `state` were just
 * the raw workspaceId, a crafted link
 * `/api/slack/oauth/callback?state=<victimWs>&code=<attackerCode>`
 * could trick a logged-in admin into binding the attacker's Slack
 * workspace to the victim OttoTester workspace (classic CSRF on a
 * state-mutating GET).
 *
 * So `/initiate` mints an HMAC-signed token over `{ workspaceId,
 * userId, expiry, nonce }` and `/callback` verifies it: an attacker
 * can't forge a token for someone else's workspace, the token
 * expires, and it's bound to the user who started the flow.
 *
 * Mirrors the shape used by the GitHub App install flow
 * (`infrastructure/github/installState.ts`) — same primitive, fresh
 * file so a future Slack-specific extension (e.g. additional
 * resume-data smuggled through the state) doesn't bleed back into
 * GitHub's surface.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto'

/** Install flows are short — 10 minutes is ample for the Slack
 * round-trip (user clicks Allow, Slack redirects back) and bounds
 * the replay window. */
const STATE_TTL_MS = 10 * 60 * 1000

export interface SlackOAuthState {
  workspaceId: string
  userId: string
}

interface StatePayload {
  /** workspaceId */
  w: string
  /** userId who initiated the flow */
  u: string
  /** Absolute expiry, epoch ms. */
  e: number
  /** Random nonce — prevents identical-payload tokens from being
   * indistinguishable (the same user starting a flow for the same
   * workspace twice in the same minute would otherwise produce
   * identical state strings, defeating any replay-detection logic a
   * future iteration adds). */
  n: string
}

/** Resolve the signing secret. Reusing `BETTER_AUTH_SECRET` is a
 * deliberate trade-off: it's an environment-scoped high-entropy
 * value already part of the boot contract, so we don't introduce a
 * new env knob for a security primitive that has no functional
 * differentiation from other CSRF signing keys in the codebase. The
 * GitHub install flow signs with `GITHUB_APP_WEBHOOK_SECRET` for the
 * same shape — a Slack-specific equivalent would be net-new code
 * complexity with no operational benefit. If a future deploy split
 * (Slack OAuth in one process, session signing in another) ever
 * surfaces, fork to a dedicated env var then. */
function getStateSigningSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim()
  if (!secret) {
    throw new Error(
      '[slack] BETTER_AUTH_SECRET is required to sign OAuth state tokens — set it in .env',
    )
  }
  return secret
}

/** Mint a signed, expiring `state` token binding the install flow to
 * a workspace + the user who started it. */
export function signSlackOAuthState(
  workspaceId: string,
  userId: string,
): string {
  const secret = getStateSigningSecret()
  const payload: StatePayload = {
    w: workspaceId,
    u: userId,
    e: Date.now() + STATE_TTL_MS,
    n: randomBytes(8).toString('base64url'),
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

/** Read the embedded workspaceId from a Slack OAuth state token
 * WITHOUT verifying the signature or expiry — caller MUST treat the
 * value as untrusted user input, NOT an authorization assertion.
 *
 * Mirrors the GitHub install-state peek. The only legitimate
 * use is friendly routing on the post-callback error path: when
 * `verifySlackOAuthState` returned null (forged / expired /
 * wrong-secret), we still want to land the user back on their
 * workspace's notifications tab with a status banner rather than a
 * bare HTTP error. Peeking at the unverified payload lets us recover
 * the workspaceId for the redirect URL; nothing inside the peeked
 * value is treated as authoritative.
 *
 * Returns null on any parse failure — caller should fall back to a
 * generic landing in that case. */
export function peekSlackOAuthStateWorkspaceId(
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
    // Mirrors the equivalent guard on the GitHub install-state peek.
    if (!/^[A-Za-z0-9_-]+$/.test(parsed.w) || parsed.w.length > 64) return null
    return parsed.w
  } catch {
    return null
  }
}

/** Verify + parse a Slack-OAuth state token. Returns null if the
 * token is missing, malformed, has a bad signature, or has expired.
 * Caller decides whether a null means 400 (forged) or "redirect
 * cleanly back to empty state" (user clicked Cancel — the latter
 * surfaces as a missing `code` query param, not a tampered state). */
export function verifySlackOAuthState(
  token: string | undefined,
): SlackOAuthState | null {
  if (!token) return null
  const secret = getStateSigningSecret()
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(body).digest('base64url')
  const received = Buffer.from(sig)
  const computed = Buffer.from(expected)
  if (received.length !== computed.length || !timingSafeEqual(received, computed)) {
    return null
  }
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
