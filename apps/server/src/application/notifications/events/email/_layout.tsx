/**
 * Shared React Email layout for notification templates.
 *
 * Extracts the OttoTester-branded shell (body background, container
 * card, header logo, body heading, footer) from each per-event
 * template. Mirrors the style choices in
 * `infrastructure/email/templates/Invitation.tsx` so notification
 * emails and the auth emails read as one family.
 *
 * Visual / style consolidation lives in
 * `infrastructure/email/styles.ts` — `bodyStyle`, `containerStyle`,
 * `headingStyle` here come from there, kept in sync across every
 * email surface.
 *
 * Not exported from the events/email barrel — only the 7 event
 * templates consume it.
 */
import * as React from 'react'
import { Body, Container, Head, Heading, Html, Preview } from '@react-email/components'
import {
  EmailFooter,
  MANAGE_NOTIFICATIONS_LINK,
} from '@server/infrastructure/email/components/EmailFooter.js'
import { EmailHeader } from '@server/infrastructure/email/components/EmailHeader.js'
import {
  bodyStyle,
  buttonStyle as sharedButtonStyle,
  containerStyle,
  headingStyle,
  mutedTextStyle,
  textStyle as sharedTextStyle,
} from '@server/infrastructure/email/styles.js'

interface LayoutProps {
  /** Email preview text (the "preheader" snippet most clients show
   * next to the subject in the inbox list). */
  preview: string
  /** Headline rendered at the top of the card. Usually mirrors the
   * subject. */
  heading: string
  /** Body content — usually a couple of `<Text>` paragraphs + a
   * `<Button>` for the deep link. */
  children: React.ReactNode
  /** Footer line below the divider — used to remind the recipient
   * how to opt out. */
  footer?: string
}

export function NotificationLayout({ preview, heading, children, footer }: LayoutProps) {
  return (
    <Html>
      <Head />
      <Preview>{preview}</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Heading as="h2" style={headingStyle}>{heading}</Heading>
          {children}
          {footer && (
            <EmailFooter
              variant="in-tribe"
              contextNote={footer}
              helperLink={MANAGE_NOTIFICATIONS_LINK}
            />
          )}
        </Container>
      </Body>
    </Html>
  )
}

// Re-export the shared body styles under the names the notification
// event templates already import. Backward-compatible aliasing so
// the 7 event templates don't need touching during this refactor.
export const buttonStyle = sharedButtonStyle
export const textStyle = sharedTextStyle
export { mutedTextStyle }

/** Common opt-out footer copy. Templates that want a custom footer
 * (e.g. crash-path with "investigate now" emphasis) pass their own
 * string; everything else uses this default.
 *
 * Trimmed in the shared-footer migration — the "Manage notifications"
 * action used to be inline in this sentence but now lives as a live
 * `helperLink` on the EmailFooter component, so this string is just
 * the WHY ("you opted in"). The component renders the WHAT ("click
 * here to opt out"). Repeating both was visual noise. */
export const DEFAULT_OPT_OUT_FOOTER =
  "You're receiving this because notifications for this event are on."
