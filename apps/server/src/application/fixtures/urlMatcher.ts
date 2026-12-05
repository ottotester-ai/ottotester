/**
 * URL matching for SystemFixture auto-detect.
 *
 * ## v2 — what changed and why
 *
 * v1 matched on a raw **hostname substring** and returned match/no-match.
 * Two problems surfaced in review before the catalog grows past Login.gov:
 *
 *   1. Substring matching false-positives on look-alike hosts —
 *      `mylogin.govt.uk` *contains* `login.gov`. v2 matches on a
 *      **subdomain boundary**: a pattern matches a hostname only when it
 *      equals the hostname or is a dotted suffix of it. `login.gov`
 *      matches `secure.login.gov` ✓ and `login.gov` ✓, but NOT
 *      `mylogin.govt.uk` ✗.
 *   2. A boolean can't carry "how sure are we." v2 returns a RESULT
 *      ({ fixtureKey, confidence, matchedOn, candidateUrl, matchedPattern,
 *      reason }) so the run-start resolver, the planner tool, and the
 *      Slice-2 save-time preview can all reason about confidence instead
 *      of a yes/no — the preview presents detection by confidence
 *      (commit on high, propose on low) rather than over-claiming.
 *
 * The **Q4 bias still holds**: a wrong match is worse than a missed one
 * (a miss falls through to the next selection layer), so matching stays
 * conservative and NEGATIVE patterns only ever *veto* a match — they
 * never force one. Negatives veto on the URL **path** (docs / help /
 * logout / error / signup pages on an IdP's own domain shouldn't trigger
 * its login helper).
 *
 * Page-title and visible-login-form-text signals are deliberately NOT
 * here — they need a loaded page (planner/scanner path only) and are
 * unavailable at save time. They land when a second fixture needs them.
 *
 * See ADR 0020 (matcher-contract amendment).
 */

/** How sure the match is. Today a clean subdomain-boundary host match is
 * `high`; `low` is reserved for the weaker signals that arrive with the
 * catalog's growth (and for callers — e.g. the Slice-2 preview — that
 * downgrade an *unconfirmed* discovered address regardless of host
 * strength). */
export type MatchConfidence = 'high' | 'low'

/** Which normalized URL component produced the match. Only `host` today;
 * widens to `host+path` etc. when path-positive signals land. The path is
 * already read here for negative vetoes. */
export type MatchedOn = 'host'

export interface FixtureMatchInput {
  /** Stable fixture id. */
  id: string
  /** Positive host patterns — matched at a subdomain boundary. */
  urlPatterns: string[]
  /** Optional path substrings that VETO a match (e.g. 'logout',
   * 'signup', '/help'). Checked against the URL path, lowercased.
   * Negatives only prevent a match, never force one (Q4). */
  negativePatterns?: string[]
}

export interface FixtureMatchResult {
  /** The matched fixture's id. */
  fixtureKey: string
  confidence: MatchConfidence
  matchedOn: MatchedOn
  /** The URL that produced the match (for audit / write-back). */
  candidateUrl: string
  /** The specific positive pattern that matched (for logging). */
  matchedPattern: string
  /** Human-readable why, for audit + the operator-facing preview. */
  reason: string
}

/** True when `pattern` matches `hostname` at a subdomain boundary —
 * exact host, or a dotted suffix. Prevents look-alike-host false
 * positives that a raw substring would allow. Both args must be
 * lowercased/trimmed by the caller. */
function hostMatchesPattern(hostname: string, pattern: string): boolean {
  return hostname === pattern || hostname.endsWith('.' + pattern)
}

/** Returns the first pattern whose subdomain-boundary form appears in
 * `url`'s hostname, or null. Exported (and kept boolean-ish) because the
 * pattern-set semantics are worth locking in their own focused tests,
 * separate from the fixture-level result shape below. */
export function matchUrlPattern(url: string, patterns: readonly string[]): string | null {
  if (!url || patterns.length === 0) return null
  let hostname: string
  try {
    hostname = new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
  for (const p of patterns) {
    const trimmed = p.trim().toLowerCase()
    if (!trimmed) continue
    if (hostMatchesPattern(hostname, trimmed)) return p
  }
  return null
}

/** True when two URLs share the same host (incl. port) and path, ignoring
 * scheme case, query string, hash, and a trailing slash. This is
 * the strictness chosen for the saved-login replay: it matches the
 * planner's current page against a saved `loginUrl` (the replay trigger)
 * and confirms replay reached the saved `reachedUrl` (the success oracle).
 *
 * Host+path is deliberate: login pages are stable on origin+path but
 * routinely carry transient query params (redirect targets, CSRF tokens,
 * OIDC state) that exact-URL matching would choke on, while host-only
 * would fire on every page of the app. Port is included so two dev apps on
 * the same host but different ports don't collide. Returns false when
 * either URL is unparseable. */
export function urlHostPathEquals(a: string, b: string): boolean {
  const norm = (u: string): string | null => {
    try {
      const url = new URL(u)
      const path = url.pathname.replace(/\/+$/, '') || '/'
      return `${url.host.toLowerCase()}${path}`
    } catch {
      return null
    }
  }
  const na = norm(a)
  return na !== null && na === norm(b)
}

/** True when any negative pattern appears in the URL's path (lowercased).
 * A veto: the host matched a known IdP, but this is a docs/logout/etc.
 * page on that IdP, not its sign-in entry point. */
function isVetoed(url: string, negativePatterns: readonly string[] | undefined): string | null {
  if (!negativePatterns || negativePatterns.length === 0) return null
  let path: string
  try {
    const u = new URL(url)
    path = (u.pathname + u.search).toLowerCase()
  } catch {
    return null
  }
  for (const n of negativePatterns) {
    const trimmed = n.trim().toLowerCase()
    if (trimmed && path.includes(trimmed)) return n
  }
  return null
}

/** Pick the first catalog fixture whose positive host patterns match
 * `url` and whose negative patterns do NOT veto it. Returns the full
 * result shape, or null when nothing matches (or every host match is
 * vetoed). Conservative by Q4: a veto drops the candidate rather than
 * downgrading it, so a wrong match is never returned. */
export function pickMatchingFixture<T extends FixtureMatchInput>(
  fixtures: readonly T[],
  url: string,
): FixtureMatchResult | null {
  for (const f of fixtures) {
    const matchedPattern = matchUrlPattern(url, f.urlPatterns)
    if (matchedPattern === null) continue
    const veto = isVetoed(url, f.negativePatterns)
    if (veto !== null) continue // host matched but path vetoes — try next fixture
    return {
      fixtureKey: f.id,
      confidence: 'high',
      matchedOn: 'host',
      candidateUrl: url,
      matchedPattern,
      reason: `host matched pattern '${matchedPattern}'`,
    }
  }
  return null
}
