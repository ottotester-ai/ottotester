/**
 * Redact secret-looking query-parameter VALUES from a captured URL, keeping
 * everything else intact — host, path, every parameter NAME, and non-sensitive
 * values.
 *
 * Captured resource URLs are now kept in full and surface in three places that
 * can leave the operator's control: the in-app Issues card, the PDF export, and
 * the run-completed email. Query strings routinely carry tokens, signed-URL
 * signatures, and session ids, so we scrub the VALUES of sensitive-named params
 * at capture time — the secret never reaches storage, the report, the export,
 * or the analyzer prompt, while the URL stays fully readable ("which resource,
 * with which params"). We intentionally redact conservatively: better to blank
 * a value that turned out to be harmless than to leak one that wasn't.
 *
 * Shared by the network-log and console-log loaders (peers), so it lives in its
 * own small module rather than in either one.
 */

/** Exact, unambiguously-secret parameter names (case-insensitive). */
const SENSITIVE_NAMES = new Set([
  'token', 'access_token', 'id_token', 'refresh_token',
  'auth', 'authorization', 'sig', 'signature', 'secret', 'client_secret',
  'password', 'passwd', 'pwd', 'session', 'sessionid', 'sid', 'jwt',
  'apikey', 'api_key', 'credential',
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'x-goog-signature',
])

/** Compound names like `csrf_token`, `app_secret`, `hmac_signature`. Kept
 * narrow (word-boundary on `_`/`-`) so it doesn't swallow `monkey` or a sort
 * `key` / country `code`. */
const SENSITIVE_PATTERN = /(^|[_-])(token|secret|signature|password|credential)([_-]|$)/i

function isSensitive(name: string): boolean {
  const n = name.toLowerCase()
  return SENSITIVE_NAMES.has(n) || SENSITIVE_PATTERN.test(n)
}

/** The same names in code, less the ones that name a form's fields there,
 * and what only code calls a secret. */
const CODE_NAMES = new Set([...SENSITIVE_NAMES, 'passphrase', 'otp', 'totp', 'pin', 'cookie', 'bearer', 'access_key', 'private_key', 'session_id'])
for (const name of ['auth', 'sig', 'signature', 'session', 'sid']) CODE_NAMES.delete(name)

/** Whether some code's name says that what it is given is a secret: any of
 * its words, or two in a row, is one of those names. */
export function namesSecret(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).map(w => w.replace(/(?<!s)s$/, ''))
  return words.some((w, i) => CODE_NAMES.has(w) || CODE_NAMES.has(`${w}_${words[i + 1]}`))
}

/**
 * Return `rawUrl` with the values of sensitive query params replaced by
 * `[redacted]`. No query string → returned unchanged. Parses the query by hand
 * (rather than via `URL`) so it works on absolute URLs, path-only URLs, and
 * unparseable schemes alike, and never re-encodes the parts it keeps.
 */
export function redactUrlSecrets(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf('#')
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ''
  const beforeHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl

  const qIdx = beforeHash.indexOf('?')
  if (qIdx < 0) return rawUrl
  const base = beforeHash.slice(0, qIdx)
  const query = beforeHash.slice(qIdx + 1)

  const redacted = query
    .split('&')
    .map(pair => {
      const eq = pair.indexOf('=')
      if (eq < 0) return pair // bare flag param, no value to leak
      const name = pair.slice(0, eq)
      return isSensitive(name) ? `${name}=[redacted]` : pair
    })
    .join('&')

  return `${base}?${redacted}${hash}`
}

/**
 * Reduce a URL to its origin and path: `https://u:p@site/cb?code=abc#t=1`
 * becomes `https://site/cb`. Returns `undefined` when the URL doesn't
 * parse or isn't a web address (`about:`, `data:`, `blob:` have no
 * origin).
 *
 * For saying which page something was on, where the parameters aren't
 * needed. Unlike {@link redactUrlSecrets}, which keeps the query and
 * fragment and scrubs only names it knows, this drops them whole: a
 * sign-in callback carries its secrets in `code`, `state` and the
 * fragment, which a name list can miss.
 */
export function originAndPath(rawUrl: string): string | undefined {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
  return `${u.origin}${u.pathname}`
}
