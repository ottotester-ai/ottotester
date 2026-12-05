/**
 * HIBP (Have I Been Pwned) password screening via the k-anonymity
 * Pwned Passwords range API. Closes the NIST SP 800-63B
 * §5.1.1.2(8) gap captured as a follow-up in
 * docs/adrs/README.md#0011-password-policy.
 *
 * Protocol (k-anonymity):
 *
 *   1. SHA-1 the candidate password client-side (here, server-side
 *      from HIBP's POV).
 *   2. Send only the first 5 hex chars of the hash to
 *      `https://api.pwnedpasswords.com/range/<5-hex>`.
 *   3. HIBP returns every full-hash suffix in their corpus that
 *      starts with those 5 chars — typically ~470 candidates per
 *      prefix — formatted as `SUFFIX:OCCURRENCE_COUNT` lines.
 *   4. Scan the response locally for the remaining 35 hex chars.
 *      A hit means the password is in the breach corpus.
 *
 * The full hash (and obviously the plaintext password) NEVER leaves
 * this server. HIBP cannot tell which specific password was being
 * checked — they only see the 5-char prefix that's shared by ~470
 * other hashes.
 *
 * Pricing / auth: the range API is **free, unauthenticated, no key
 * required**, fronted by Cloudflare. No rate limit worth worrying
 * about for a per-password-change use case.
 *
 * Fail-safe semantics: if HIBP is unreachable, slow, or returns an
 * unexpected shape, we treat the password as NOT compromised (i.e.
 * the check is best-effort, not a hard gate). The alternative — fail
 * closed and reject every password during an HIBP outage — would lock
 * users out of legitimate password changes. NIST 800-63B is silent on
 * the failure-mode choice; modern practice (1Password, Cloudflare's
 * own implementation in their dashboard) is fail-open.
 *
 * Disabled in test runs via `HIBP_SCREENING_ENABLED=false` so unit
 * tests don't depend on outbound network. Integration tests that
 * specifically exercise the screening path mock the helper directly.
 *
 * Env flag is the POSITIVE name (`HIBP_SCREENING_ENABLED`), defaulting
 * to enabled when unset. The check below treats explicit
 * `=false` as the opt-out — any other value (including unset, `=true`,
 * `=1`, garbage) leaves screening on. Naming it positively avoids the
 * double-negative trap of "set DISABLED=false to enable."
 */
import { createHash } from 'node:crypto'

/** Endpoint base URL — public, no auth. Hardcoded rather than env-
 * driven because (a) there is no alternative HIBP-compatible host
 * worth swapping to and (b) keeping it inline makes the call site
 * obvious to a reader. */
const HIBP_RANGE_BASE = 'https://api.pwnedpasswords.com/range/'

/** Network timeout. The range API is consistently <250ms; 3s is a
 * generous ceiling that still avoids hanging a password-change
 * request behind a flaky network. On timeout we fail-open (return
 * false). */
const HIBP_TIMEOUT_MS = 3000

/** Check the password against the HIBP Pwned Passwords corpus via
 * the k-anonymity range API.
 *
 * Returns `true` ONLY when the hash appears in the corpus AND the
 * environment opts into the check. Returns `false` for:
 *   - password not found in the corpus (the happy path);
 *   - `HIBP_SCREENING_ENABLED=false` env var set (test / offline);
 *   - network error, timeout, non-2xx response, or unexpected body
 *     (fail-open per the file header).
 *
 * The fail-open paths are logged via `console.warn` so an ops
 * investigator can see HIBP unreachability without it being a
 * user-facing error.
 */
export async function isPasswordCompromised(password: string): Promise<boolean> {
  if (process.env.HIBP_SCREENING_ENABLED === 'false') {
    return false
  }

  // SHA-1 the password. HIBP uses SHA-1 (not because it's
  // collision-resistant — which doesn't matter for set-membership —
  // but because the corpus has been published in SHA-1 for over a
  // decade and changing it would break every downstream consumer).
  const fullHash = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase()
  const prefix = fullHash.slice(0, 5)
  const suffix = fullHash.slice(5)

  let response: Response
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HIBP_TIMEOUT_MS)
    try {
      response = await fetch(HIBP_RANGE_BASE + prefix, {
        method: 'GET',
        signal: controller.signal,
        // `Add-Padding: true` asks HIBP to pad responses to a uniform
        // size, defending against traffic-analysis attacks that could
        // narrow which password was checked based on response length.
        // No-op when the consumer (us) doesn't care about that
        // attacker model, but a no-cost win to include. Documented at
        // https://haveibeenpwned.com/API/v3#PwnedPasswords
        headers: { 'Add-Padding': 'true' },
      })
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    console.warn(
      '[hibp] range API unreachable; failing open (treating password as not compromised):',
      err instanceof Error ? err.message : String(err),
    )
    return false
  }

  if (!response.ok) {
    console.warn(`[hibp] range API returned ${response.status}; failing open`)
    return false
  }

  let body: string
  try {
    body = await response.text()
  } catch (err) {
    console.warn(
      '[hibp] failed to read range API response body; failing open:',
      err instanceof Error ? err.message : String(err),
    )
    return false
  }

  // Response shape: lines of `HEX_SUFFIX:COUNT` separated by CRLF.
  // The padding-added rows have `COUNT=0` and synthetic suffixes;
  // we ignore them by treating any count ≤ 0 as "not a real hit"
  // even if the suffix happens to match (it won't — padding rows
  // use random suffixes by design).
  let sawAnyParseableLine = false
  for (const line of body.split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    sawAnyParseableLine = true
    const lineSuffix = line.slice(0, colon)
    if (lineSuffix !== suffix) continue
    const count = Number(line.slice(colon + 1))
    if (Number.isFinite(count) && count > 0) return true
  }
  // A 200 OK with zero parseable `SUFFIX:COUNT` lines means HIBP
  // returned an unexpected shape — empty body, an HTML error page,
  // or a future schema change. Surface it as a warning so ops can
  // see the drift even though we still fail open.
  if (!sawAnyParseableLine) {
    console.warn(
      '[hibp] range API returned 200 OK with no parseable SUFFIX:COUNT lines; failing open',
    )
  }
  return false
}
