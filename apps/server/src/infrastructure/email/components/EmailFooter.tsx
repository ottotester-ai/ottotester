/**
 * Shared email footer — used by every email template the server
 * sends (auth + notifications + ad-hoc per-report).
 *
 * Two variants by intended-audience trust posture:
 *
 *   - `in-tribe`  — the recipient is a known OttoTester user
 *                   (notifications, account/security mail, the
 *                   per-report email button). Brand is established
 *                   at the top of the message; the footer reinforces
 *                   identity and optionally surfaces one helper link
 *                   (e.g. "Manage notifications" for opt-out-able
 *                   mail; nothing for security mail like a password
 *                   reset, which the user can't "manage").
 *
 *   - `growth`    — the recipient may be a non-user (workspace
 *                   invitations today; any future CC-a-teammate
 *                   share later). The footer carries a "Powered by
 *                   OttoTester" loop so the brand introduces itself
 *                   in inboxes that aren't ours.
 *
 * The `contextNote` slot above the divider is template-specific
 * (e.g. "If you weren't expecting this, ignore it" vs "You're
 * receiving this because notifications are on"). Below the
 * divider is fixed per variant — that's the consistency this
 * component buys.
 *
 * Why infrastructure, not application: this is a horizontal
 * primitive every email surface needs. Same shape as
 * `sesTransport.ts` — a different system would replicate it almost
 * verbatim under a different name. Per the project layering
 * rules, that's infrastructure.
 */
import * as React from 'react'
import { Hr, Link, Text } from '@react-email/components'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import {
  footerBrandLineStyle,
  footerContextStyle,
  hrStyle,
  linkStyle,
} from '@server/infrastructure/email/styles.js'

export type EmailFooterVariant = 'in-tribe' | 'growth'

export interface EmailFooterProps {
  variant: EmailFooterVariant
  /** Template-specific note rendered above the divider in muted
   * text. Sets the trust context for the recipient — e.g.
   * "If you weren't expecting this, ignore it" or "You're
   * receiving this because notifications for this event are on."
   *
   * Typed `ReactNode` (not `string`) so templates can pass rich
   * content — e.g. `<strong>{currentEmail}</strong>` when the
   * note benefits from emphasis. Plain strings work too. */
  contextNote: React.ReactNode
  /** Optional helper link surfaced inline after the brand on the
   * in-tribe variant. Notification-class emails should pass
   * `MANAGE_NOTIFICATIONS_LINK`. Security/transactional emails
   * (password reset, email verify) leave it off — there's nothing
   * for the recipient to "manage" about a security email.
   *
   * Ignored when `variant === 'growth'` (growth footer has its
   * own fixed link to the marketing landing). */
  helperLink?: { label: string; href: string }
  /** Base URL the footer's helper link resolves against when the
   * link's `href` is relative. Defaults to `frontendBaseUrl()`.
   *
   * Pass when your template's body links use a non-default base
   * URL — keeps the footer link consistent with body links.
   *
   * Concrete example: the Welcome template receives `appUrl`
   * from its caller (Better Auth threads the deploy's frontend
   * URL) and threads it to BOTH the body's `<Link>` elements
   * (e.g., `${appUrl}/applications`) AND this footer prop, so
   * the body and footer always point at the same origin. If
   * Welcome's caller ever passes a non-default `appUrl` (per-
   * tenant frontend, staging environment, etc.), the footer
   * would otherwise drift to whatever `frontendBaseUrl()`
   * happens to be at render time.
   *
   * Templates whose body links already use `frontendBaseUrl()`
   * at the SAME render moment (today: the notification layout
   * and ReportEmail) don't need to pass this — the footer's
   * default and the body's resolution coincide. */
  linkBaseUrl?: string
}

/** Marketing landing the `growth` variant points at. Pinned to the
 * "what is OttoTester" docs page (the canonical public landing)
 * rather than the app URL so a non-user clicks through to context,
 * not a login wall. */
const LEARN_MORE_URL = 'https://docs.ottotester.ai/what-is-ottotester/'

/** Reusable href descriptor for notification-class in-tribe emails.
 * Pinned here so a future refactor of the settings route catalog
 * only has to update one place. */
export const MANAGE_NOTIFICATIONS_LINK = {
  label: 'Manage notifications',
  href: '/settings/account/notifications',
} as const

export function EmailFooter({
  variant,
  contextNote,
  helperLink,
  linkBaseUrl,
}: EmailFooterProps) {
  const base = (linkBaseUrl ?? frontendBaseUrl()).replace(/\/+$/, '')
  return (
    <>
      <Text style={footerContextStyle}>{contextNote}</Text>
      <Hr style={hrStyle} />
      {variant === 'in-tribe' ? (
        <Text style={footerBrandLineStyle}>
          OttoTester
          {helperLink && (
            <>
              {' · '}
              <Link
                href={
                  /^https?:\/\//.test(helperLink.href)
                    ? helperLink.href
                    : `${base}${helperLink.href.startsWith('/') ? '' : '/'}${helperLink.href}`
                }
                style={linkStyle}
              >
                {helperLink.label}
              </Link>
            </>
          )}
        </Text>
      ) : (
        <Text style={footerBrandLineStyle}>
          Powered by{' '}
          <Link href={LEARN_MORE_URL} style={linkStyle}>
            OttoTester
          </Link>{' '}
          — automated end-to-end testing for web apps
        </Text>
      )}
    </>
  )
}
