/**
 * Verification email — sent on signup. Recipient must click the link
 * before they can sign in. Better Auth invokes the
 * `sendVerificationEmail` callback with this template's URL.
 *
 * Uses the IN-TRIBE footer WITHOUT a helper link — security /
 * transactional emails don't have anything for the recipient to
 * "manage."
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 *
 * Explicit `React` import: the server runtime (tsx/esbuild) doesn't
 * always honor tsconfig's `jsx: react-jsx` setting for .tsx files
 * outside the standard React app shape, falling back to the classic
 * `React.createElement` transform. Importing React keeps JSX working
 * under both transforms.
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

export interface VerifyEmailProps {
  /** The Better Auth verification URL — full absolute URL with token. */
  verificationUrl: string
  /** Optional first name; falls back to "there" when absent. */
  recipientName?: string
}

export function VerifyEmail({ verificationUrl, recipientName }: VerifyEmailProps) {
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,'

  return (
    <Html>
      <Head />
      <Preview>Verify your email to finish setting up your OttoTester account.</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Text style={textStyle}>{greeting}</Text>
          <Text style={textStyle}>
            Thanks for signing up for OttoTester. Click the button below to verify your email address. This link
            expires in 24 hours.
          </Text>
          <Section style={buttonSectionStyle}>
            <Button href={verificationUrl} style={buttonStyle}>
              Verify email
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
              "If you didn't create an OttoTester account, you can safely ignore this email — " +
              "your address won't be added to anything."
            }
          />
        </Container>
      </Body>
    </Html>
  )
}
