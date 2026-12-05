/**
 * Welcome email — sent after the first successful sign-in (i.e., after
 * email verification + first session). Pure UX polish; the auth flow
 * itself doesn't need it. See email/index.ts → sendWelcomeEmail() for
 * the trigger point.
 *
 * Threads its caller-provided `appUrl` to BOTH the body's `<Link>`
 * elements (`${appUrl}/applications`, `${appUrl}/runner`) AND the
 * shared `EmailHeader` + `EmailFooter` so the wordmark, body links,
 * and footer link all resolve against the same origin. The other
 * templates don't need this thread-through because they derive
 * everything from `frontendBaseUrl()` at the same render moment.
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 *
 * See VerifyEmail.tsx header for why React is explicitly imported.
 */
import * as React from 'react'
import { Body, Container, Head, Html, Link, Preview, Text } from '@react-email/components'
import { EmailFooter } from '@server/infrastructure/email/components/EmailFooter.js'
import { EmailHeader } from '@server/infrastructure/email/components/EmailHeader.js'
import {
  bodyStyle,
  containerStyle,
  linkStyle,
  textStyle,
} from '@server/infrastructure/email/styles.js'

export interface WelcomeProps {
  /** Optional first name; falls back to "there" when absent. */
  recipientName?: string
  /** The base app URL the recipient can click into (e.g.,
   * https://ottotester.example.com or http://localhost:8090 in dev). */
  appUrl: string
}

export function Welcome({ recipientName, appUrl }: WelcomeProps) {
  const greeting = recipientName ? `Welcome, ${recipientName}.` : 'Welcome.'

  return (
    <Html>
      <Head />
      <Preview>You're all set with OttoTester.</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader linkBaseUrl={appUrl} />
          <Text style={greetingStyle}>{greeting}</Text>
          <Text style={textStyle}>
            Your account is verified and ready. OttoTester writes, runs, and maintains end-to-end
            tests for your web apps — so your team catches regressions sooner with less manual effort.
          </Text>
          <Text style={textStyle}>
            Some places to start:
          </Text>
          <Text style={listStyle}>
            • Open the{' '}
            <Link href={`${appUrl}/applications`} style={linkStyle}>
              Applications
            </Link>{' '}
            page to add the first app you want to test.
            <br />
            • Hit{' '}
            <Link href={`${appUrl}/runner`} style={linkStyle}>
              Runner
            </Link>{' '}
            to kick off your first test plan.
          </Text>
          <EmailFooter
            variant="in-tribe"
            contextNote="Questions? Reply to this email or reach the team in your usual workspace channel."
            linkBaseUrl={appUrl}
          />
        </Container>
      </Body>
    </Html>
  )
}

// Template-specific overrides: the greeting is slightly larger /
// heavier than the standard `textStyle`, and the bulleted list
// uses a wider line-height for legibility.
const greetingStyle = {
  ...textStyle,
  fontSize: '16px',
  fontWeight: 600,
  lineHeight: 1.4,
}
const listStyle = {
  ...textStyle,
  lineHeight: 1.7,
}
