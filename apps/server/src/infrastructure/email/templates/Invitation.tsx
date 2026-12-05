/**
 * Invitation email — sent when an org admin invites someone to join.
 * Wired into Better Auth's
 * `organization.sendInvitationEmail` callback in betterAuth.ts.
 *
 * The recipient may not have an account yet. The accept-link lands
 * on /accept-invitation/:token which handles all four states:
 * not-signed-in (sign-in prompt), wrong-email, expired/invalid, and
 * accept-success.
 *
 * Uses the GROWTH footer variant — this is the one email that
 * definitively reaches non-user inboxes today.
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 *
 * See VerifyEmail.tsx header for why React is explicitly imported.
 */
import * as React from 'react'
import { Body, Button, Container, Head, Html, Link, Preview, Text } from '@react-email/components'
import { EmailFooter } from '@server/infrastructure/email/components/EmailFooter.js'
import { EmailHeader } from '@server/infrastructure/email/components/EmailHeader.js'
import {
  bodyStyle,
  buttonStyle,
  containerStyle,
  footerBrandLineStyle,
  mutedTextStyle,
  textStyle,
  wrappingLinkStyle,
} from '@server/infrastructure/email/styles.js'

export interface InvitationProps {
  /** Display name of the org being joined. */
  orgName: string
  /** Email or display name of whoever sent the invite — gives the
   * recipient a name to recognize. */
  inviterLabel: string
  /** Role they're being invited as (e.g. 'admin', 'tester'). */
  role: string
  /** Frontend URL with the accept token. */
  acceptUrl: string
}

export function Invitation({ orgName, inviterLabel, role, acceptUrl }: InvitationProps) {
  return (
    <Html>
      <Head />
      <Preview>{inviterLabel} invited you to {orgName}</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Text style={textStyle}>
            <strong>{inviterLabel}</strong> invited you to join{' '}
            <strong>{orgName}</strong> on OttoTester as <strong>{role}</strong>.
          </Text>
          <Button href={acceptUrl} style={buttonStyle}>
            Accept invitation
          </Button>
          <Text style={mutedTextStyle}>
            This invitation expires before long — sign in (or sign up) with the
            email it was sent to so it doesn't lapse.
          </Text>
          <Text style={fallbackStyle}>
            Trouble with the button? Paste this link into your browser:
            <br />
            <Link href={acceptUrl} style={wrappingLinkStyle}>{acceptUrl}</Link>
          </Text>
          <EmailFooter
            variant="growth"
            contextNote={
              "If you weren't expecting this invitation, you can safely ignore the email. " +
              "The button only works for the recipient's email address."
            }
          />
        </Container>
      </Body>
    </Html>
  )
}

// Template-specific style: the "Trouble with the button?" fallback
// sits between the CTA and the footer with its own muted treatment.
// Same muted register as the footer's brand line so the two read as
// a quiet pair.
const fallbackStyle = {
  ...footerBrandLineStyle,
  margin: '16px 0 0 0',
}
