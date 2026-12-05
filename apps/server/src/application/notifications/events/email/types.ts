/**
 * Email renderer contract (ADR 0012).
 *
 * Parallel to `events/types.ts` (the in-app renderer) but produces
 * the richer `{subject, html, text}` triple a transactional email
 * needs. Implemented as a React Email component per file under
 * `events/email/` — same convention as the auth templates in
 * `infrastructure/email/templates/`.
 *
 * The renderer is async because `renderEmail` (the existing
 * infrastructure helper) returns html + plain-text in parallel via
 * `Promise.all`. Subject is a pure string function of the row.
 *
 * The frontend URL prefix for deep links comes from the shared
 * `frontendBaseUrl()` helper in `infrastructure/web/frontendUrl.ts`,
 * which reads `FRONTEND_URL` (the same env var auth verification +
 * reset emails use — single source of truth). Each renderer accepts
 * an optional `appUrl` override for testing.
 */
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

export interface EmailRendered {
  subject: string
  html: string
  text: string
}

export type EmailRenderer = (
  row: NotificationOutboxRow,
  opts?: { appUrl?: string },
) => Promise<EmailRendered>

/** Resolve the public frontend URL for deep-link construction. Thin
 * wrapper around `frontendBaseUrl()` that lets renderers + tests pass
 * an explicit override. No hardcoded production-looking fallback —
 * the underlying helper falls back to a CORS origin or
 * `http://localhost:8090` if `FRONTEND_URL` is unset, so dev/local
 * emails fail visibly rather than shipping prod-looking URLs. */
export function resolveAppUrl(override?: string): string {
  if (override) return override.replace(/\/+$/, '')
  return frontendBaseUrl()
}
