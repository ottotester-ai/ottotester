/**
 * The address the headless browser opens to print a report snapshot.
 *
 * Every PDF, downloaded or emailed, is made by opening the report's print
 * page in a headless browser. This is the only place that picks that
 * page's address. It used to be picked twice, by the download routes and
 * by the email helpers, with different fallbacks, so "Email me" on a
 * hosted dev server opened `localhost` and failed while Download worked.
 *
 * It lives in `infrastructure/pdf/` beside the renderer, in a file of its
 * own: `htmlToPdf.ts` renders whatever address it is handed, and
 * `printSnapshots.ts` stores snapshots. Neither reads settings.
 *
 * The rule, in order:
 *
 *  1. `PDF_PRINT_BASE_URL`, when set, trailing slashes dropped. The
 *     operator sets it, so it is trusted. The dev compose file sets it to
 *     the host's Vite server, `http://host.docker.internal:8090`.
 *  2. In production, refuse. A guessed address could point the browser
 *     somewhere the operator never chose.
 *  3. Otherwise `frontendBaseUrl()`, the public address from
 *     `FRONTEND_URL`. On a hosted dev server that is the site itself; on
 *     a developer's machine it defaults to `http://localhost:8090`.
 *
 * It never reads a request. A request's `Host` and `X-Forwarded-Proto`
 * headers can be spoofed, which would let a caller send the browser
 * anywhere and print what it finds into the PDF. Not needing a request
 * also lets background senders, like the email sent when a run finishes,
 * use the same rule as the buttons.
 */
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'

/** What both PDF buttons show when production has no print address.
 * Fixed text, with no address or snapshot id in it. */
export const PRINT_ADDRESS_MISSING_MESSAGE =
  'PDF reports are not set up. Ask your administrator to set PDF_PRINT_BASE_URL.'

/** The print page's address for one snapshot. Throws, with
 * `PRINT_ADDRESS_MISSING_MESSAGE`, in production when
 * `PDF_PRINT_BASE_URL` is unset, empty or only spaces. */
export function printSnapshotUrl(snapshotId: string): string {
  return `${printBaseUrl()}/print/snapshot/${snapshotId}`
}

function printBaseUrl(): string {
  const configured = process.env.PDF_PRINT_BASE_URL?.trim()
  if (configured) return configured.replace(/\/+$/, '')
  if (process.env.NODE_ENV === 'production') throw new Error(PRINT_ADDRESS_MISSING_MESSAGE)
  return frontendBaseUrl()
}
