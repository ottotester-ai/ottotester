/**
 * Email-change verification email — sent when a signed-in user
 * requests changing their account email via Better Auth's
 * `changeEmail` API. Goes to the NEW address; clicking the link
 * applies the change.
 *
 * Mirrors `VerifyEmail` but with copy that's specifically about
 * a change-from-X-to-Y action (the user already has a verified
 * account at the old address — this isn't a fresh signup).
 *
 * Uses the IN-TRIBE footer WITHOUT a helper link — security /
 * transactional emails don't have anything for the recipient to
 * "manage." The footer's `contextNote` slot accepts JSX so the
 * `currentEmail` address can stay bolded (regression-guarded in
 * `render.test.ts`).
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 *
 * Explicit `React` import for the same JSX-runtime reason
 * documented in VerifyEmail.
 */
import * as React from 'react'
import { Body, Button, Container, Head, Html, Link, Preview, Section, Text } from '@react-email/components'
import { EmailFooter } from '@server/infrastructure/email/components/EmailFooter.js'
import { EmailHeader } from '@server/infrastructure/email/components/EmailHeader.js'
import {
  bodyStyle,
  buttonSectionStyle,
  buttonStyle,
  containerStyle,
  mutedTextStyle,
  textStyle,
  wrappingLinkStyle,
} from '@server/infrastructure/email/styles.js'

export interface VerifyEmailChangeProps {
  /** Better Auth's email-change verification URL — full absolute URL
   * carrying the token. */
  verificationUrl: string
  /** The address the change is moving FROM. Surfaced in body copy so
   * the recipient can confirm this is the change they expected. */
  currentEmail: string
  /** Optional first name; falls back to "there" when absent. */
  recipientName?: string
}

export function VerifyEmailChange({
  verificationUrl,
  currentEmail,
  recipientName,
}: VerifyEmailChangeProps) {
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,'

  return (
    <Html>
      <Head />
      <Preview>Confirm your new email address for OttoTester.</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Text style={textStyle}>{greeting}</Text>
          <Text style={textStyle}>
            We received a request to change your OttoTester email
            address from <strong>{currentEmail}</strong> to this address.
            Click below to confirm the change. This link expires in 24
            hours.
          </Text>
          <Section style={buttonSectionStyle}>
            <Button href={verificationUrl} style={buttonStyle}>
              Confirm new email
            </Button>
          </Section>
          <Text style={mutedTextStyle}>
            Or paste this URL into your browser:{' '}
            <Link href={verificationUrl} style={wrappingLinkStyle}>
              {verificationUrl}
            </Link>
          </Text>
          <EmailFooter
            variant="in-tribe"
            contextNote={
              <>
                If you didn't request this change, ignore this email and the
                change won't happen. Your existing account at{' '}
                <strong>{currentEmail}</strong> is unaffected.
              </>
            }
          />
        </Container>
      </Body>
    </Html>
  )
}
