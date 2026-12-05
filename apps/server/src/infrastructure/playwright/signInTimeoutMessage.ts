/**
 * The plain live-feed line for a sign-in helper that timed out.
 *
 * Why its own pure module: the message must name the helper, the login role,
 * and the time limit it hit — and NOTHING else. It takes only those plain
 * values, never the subprocess error text, a sign-in URL, or any credential.
 * The helper name and role are still *authored* upstream (a planner names the
 * fixture, a credential supplies the role) and are only trimmed on the way in,
 * so this module sanitizes them before they reach the message — a web address
 * or callback parameter that somehow rode in on a name is stripped, never
 * shown.
 *
 * The domain lookup that finds the helper's name + role from the failing spec
 * lives in the orchestrator (application layer), which also filters to sign-in
 * helpers only. This stays a pure string builder + matcher over plain data, so
 * infrastructure never reaches into `domain/`.
 */

/**
 * The minimal fixture-plan shape the matcher needs — plain fields, not the
 * domain `TestCase` type, so this module stays domain-free. A sign-in-helper
 * plan row satisfies it structurally.
 */
export interface SignInHelperRef {
  file?: string
  role?: string
  name?: string
}

/**
 * Normalize a spec path for comparison: forward slashes only. The stored plan
 * `file` is relative (`tests/_fixtures/x.spec.ts`); the streamed file is the
 * absolute path Playwright reports. So we compare by tail (`endsWith`).
 */
function normalizeSpecPath(file: string): string {
  return file.replace(/\\/g, '/')
}

/**
 * Strip anything web-address- or callback-like from an untrusted label and
 * bound its length. The helper name and role are authored upstream and carry
 * no validation, so a URL or `?code=…` that rode in on one must never reach
 * the message — a sign-in helper's whole job is handling secrets.
 */
function sanitizeLabel(value: string | undefined): string {
  if (!value) return ''
  return value
    .replace(/https?:\/\/\S+/gi, '') // any web address
    .replace(/\S*[?&][\w.-]+=\S*/g, '') // any query / callback parameter
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

/**
 * Pure: the one-line message. `role` is optional — omitted from the wording
 * when we couldn't identify it, so the line still reads cleanly. Both the
 * helper name and role are sanitized here (defense in depth), so no caller can
 * push a URL or secret into the feed through them.
 */
export function signInTimeoutMessage(input: { helper?: string; role?: string; timeoutMs: number }): string {
  const seconds = Math.round(input.timeoutMs / 1000)
  const helper = sanitizeLabel(input.helper) || 'A sign-in helper'
  const role = sanitizeLabel(input.role)
  const who = role ? `${helper} (${role} login)` : helper
  return (
    `${who} ran out of time after ${seconds}s. This is the time limit, not a wrong password — ` +
    `raise the sign-in time limit if the login is just slow.`
  )
}

/**
 * Pure: if this timed-out streamed result matches one of the run's sign-in
 * helpers, return the enriched live-feed line; otherwise `null` (the caller
 * keeps its generic line). `helpers` is the run's sign-in helpers ONLY — the
 * orchestrator filters out state fixtures and ordinary tests before calling —
 * so a state-fixture or ordinary-test timeout finds no match and is left
 * alone. No domain lookup happens here; the orchestrator does the fetch and
 * passes the rows in.
 */
export function enrichSignInTimeout(input: {
  file: string | undefined | null
  timedOut: boolean
  helpers: SignInHelperRef[]
  timeoutMs: number
}): string | null {
  if (!input.timedOut || !input.file) return null
  const failing = normalizeSpecPath(input.file)
  const match = input.helpers.find((h) => h.file && failing.endsWith(normalizeSpecPath(h.file)))
  if (!match) return null
  return signInTimeoutMessage({ helper: match.name, role: match.role, timeoutMs: input.timeoutMs })
}
