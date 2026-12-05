/**
 * Single source of truth for "where is the frontend served?" — used to
 * build absolute URLs that go INTO outbound channels (verification +
 * reset emails, invitation emails, notification deep links, etc.).
 *
 * Resolution order:
 *   1. `process.env.FRONTEND_URL` — the canonical value, set in every
 *      deployment env (terraform writes `https://${local.hostname}`).
 *      It may list several addresses the app is served at, separated
 *      by semicolons; links use the first one.
 *   2. First entry of `process.env.CORS_ORIGINS` (comma-separated) —
 *      sensible dev fallback since the frontend origin must be a
 *      permitted CORS origin anyway.
 *   3. `http://localhost:8090` — last-ditch local-dev default that
 *      matches the docker-compose port mapping.
 *
 * Why this lives at the infrastructure layer: it's a horizontal
 * primitive that reads env vars. Auth (`infrastructure/auth/`) +
 * notification emails (`application/notifications/`) both consume it.
 * The earlier setup had two parallel env vars (`FRONTEND_URL` for
 * auth, `APP_URL` for notification emails) which silently drifted —
 * a single operator-set wins / unset → broken link on the other path,
 * which is exactly how a stale `APP_URL=https://app.ottotester.ai`
 * lingered on dev and emitted wrong links from the notification
 * pipeline. One env var, one resolver, no drift.
 */

/** Resolve the public frontend URL with no trailing slash. */
export function frontendBaseUrl(): string {
  // Trim whitespace defensively — accidental leading/trailing spaces in
  // .env files produce broken URLs that fail in the recipient's mail
  // client (which is hard to debug from a single missing email).
  const explicit = (process.env.FRONTEND_URL || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)[0]
  if (explicit) return explicit.replace(/\/+$/, '')
  const fromCors = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)[0]
  return (fromCors || 'http://localhost:8090').replace(/\/+$/, '')
}

/**
 * The run page's full address, for links that leave OttoTester: the
 * GitHub check's "View full report", the run-finished hook. Every place
 * that starts a run hands one to the CI reporters, so they share this
 * builder rather than each writing the path out.
 *
 * Always absolute. These links used to be built from `APP_BASE_URL`, a
 * second setting for the same address that nothing set, so they came out
 * relative and led nowhere from a GitHub page.
 */
export function runPageUrl(workspaceId: string, variantId: string, runId: string): string {
  return `${frontendBaseUrl()}/workspaces/${workspaceId}/variants/${variantId}/runs/${runId}`
}

/**
 * Say once, at startup, that `APP_BASE_URL` is ignored when it is still
 * set, and what to set instead. Returns whether it warned. Called from
 * the server's boot sequence, beside the other retired-setting warnings,
 * so an install that set the old name learns why its links changed on
 * its next restart instead of guessing.
 */
export function warnRetiredAddressSetting(): boolean {
  if (!process.env.APP_BASE_URL?.trim()) return false
  console.warn(
    '[settings] APP_BASE_URL is no longer read and is ignored. ' +
      'Run links use FRONTEND_URL, like every other link OttoTester sends. Set FRONTEND_URL instead.',
  )
  return true
}
