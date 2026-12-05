/**
 * Password-reset email — sent when the user requests a reset from the
 * /auth/reset screen. Better Auth invokes `sendResetPassword` with the
 * URL that lands on /auth/reset-confirm with a token query param.
 *
 * Uses the IN-TRIBE footer WITHOUT a helper link — security /
 * transactional emails don't have anything for the recipient to
 * "manage."
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 *
 * See VerifyEmail.tsx header for why React is explicitly imported.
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

export interface PasswordResetProps {
  /** The Better Auth reset URL — full absolute URL with token. */
  resetUrl: string
  /** Optional first name; falls back to "there" when absent. */
  recipientName?: string
}

export function PasswordReset({ resetUrl, recipientName }: PasswordResetProps) {
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,'

  return (
    <Html>
      <Head />
      <Preview>Reset your OttoTester password.</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Text style={textStyle}>{greeting}</Text>
          <Text style={textStyle}>
            Someone requested a password reset for your OttoTester account. If that was you, click the button below
            to set a new password. The link expires in 1 hour.
          </Text>
          <Section style={buttonSectionStyle}>
            <Button href={resetUrl} style={buttonStyle}>
              Reset password
            </Button>
          </Section>
          <Text style={mutedTextStyle}>
            Or paste this URL into your browser:{' '}
            <Link href={resetUrl} style={wrappingLinkStyle}>
              {resetUrl}
            </Link>
          </Text>
          <EmailFooter
            variant="in-tribe"
            contextNote={
              "If you didn't request a password reset, ignore this email — your password stays the same. " +
              "If you keep getting these messages and didn't ask, contact your workspace admin."
            }
          />
        </Container>
      </Body>
    </Html>
  )
}
