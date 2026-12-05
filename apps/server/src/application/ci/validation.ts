/**
 * Shared input validation for the CI/CD webhook surface.
 *
 * `validateCallbackUrl` is invoked in two places that must agree on
 * what "a valid callback URL" looks like:
 *   - the CiIntegration CRUD route (POST/PUT body's `callbackUrl`)
 *   - the v1 trigger route's per-trigger override field
 *
 * Keeping the predicate in one place avoids a drift that once let the
 * trigger forward malformed URLs to the outbox row, where they would
 * only fail later with a generic network error.
 */

export type CallbackUrlValidation =
  | { ok: true; url: string }
  | { ok: false; error: string }

/** Parse + scheme-check a callback URL value coming off an HTTP body.
 * Returns `{ ok, error }` rather than throwing — both call sites
 * (CRUD route + v1 trigger) prefer to map directly to 400 responses
 * rather than catch. */
export function validateCallbackUrl(value: unknown): CallbackUrlValidation {
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, error: 'callbackUrl must be a non-empty string when supplied' }
  }
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'callbackUrl must use http:// or https://' }
    }
  } catch {
    return { ok: false, error: 'callbackUrl is not a valid URL' }
  }
  return { ok: true, url: value }
}
