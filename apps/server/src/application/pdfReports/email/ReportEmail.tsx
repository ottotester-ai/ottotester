/**
 * React Email template for the per-report "email me this PDF"
 * affordance — the body of the email that lands when a user
 * clicks the Mail icon on a report page.
 *
 * Body shape (link + attachment):
 *
 *   - **Wordmark** at the top (shared `EmailHeader` — same
 *     wordmark, same 28px size as the in-app Header).
 *   - **Headline** matching the report kind ("Your quality
 *     report", "Your run summary", "Your detailed test results").
 *   - **One-sentence note** + a CTA button that links back to
 *     the live report in the app. Recipient is the same user
 *     who clicked; the link skips the auth wall for them.
 *   - **PDF attachment line** acknowledging the file the email
 *     carries (the actual attachment is added by the SES path,
 *     not embedded here).
 *   - **Footer** via the shared `EmailFooter` in `in-tribe` mode
 *     with the standard "Manage notifications" link.
 *
 * Why link + attachment (not one or the other): per the SaaS
 * industry pattern — the link is the authoritative source for
 * the same-user case (always current data, mobile-friendly);
 * the attachment is the archive / forwarding artifact. Both
 * costs nothing extra here since we already build the PDF for
 * the attachment.
 *
 * Recipient is always the requesting user (no multi-recipient
 * in v1). The footer uses `in-tribe` because the recipient is
 * by definition an authenticated OttoTester user at this
 * surface.
 *
 * Styles come from the shared `infrastructure/email/styles.ts`
 * module — kept in sync with every other email surface.
 */
import * as React from 'react'
import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Section,
  Text,
} from '@react-email/components'
import {
  EmailFooter,
  MANAGE_NOTIFICATIONS_LINK,
} from '@server/infrastructure/email/components/EmailFooter.js'
import { EmailHeader } from '@server/infrastructure/email/components/EmailHeader.js'
import {
  bodyStyle,
  buttonSectionStyle,
  buttonStyle,
  containerStyle,
  headingStyle,
  mutedTextStyle,
  textStyle,
} from '@server/infrastructure/email/styles.js'

export interface ReportEmailProps {
  /** Human-readable label for the report kind — drives the
   * headline and the attachment-line copy. Examples:
   * "quality report", "run summary", "detailed test results". */
  reportLabel: string
  /** Filename of the PDF attached by the SES transport. Surfaced
   * in the body so the recipient sees what file they got. */
  pdfFilename: string
  /** Public URL of the live report inside the app. Used as the
   * "View live report" CTA button target. Caller resolves
   * against the public frontend URL (NOT the internal print
   * URL). */
  liveReportUrl: string
}

export function ReportEmail({
  reportLabel,
  pdfFilename,
  liveReportUrl,
}: ReportEmailProps) {
  const headline = `Your ${reportLabel}`
  return (
    <Html>
      <Head />
      <Preview>{headline}</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <EmailHeader />
          <Heading as="h2" style={headingStyle}>{headline}</Heading>
          <Text style={textStyle}>
            You requested this report from inside OttoTester. The PDF is attached,
            and you can also open the live report in the app — it always reflects
            the current data.
          </Text>
          <Section style={buttonSectionStyle}>
            <Button href={liveReportUrl} style={buttonStyle}>
              View live report
            </Button>
          </Section>
          <Text style={mutedTextStyle}>
            Attached: <strong>{pdfFilename}</strong>
          </Text>
          <EmailFooter
            variant="in-tribe"
            contextNote={
              "You're receiving this because you clicked the email icon on this report. " +
              "OttoTester only sends this when you ask."
            }
            helperLink={MANAGE_NOTIFICATIONS_LINK}
          />
        </Container>
      </Body>
    </Html>
  )
}
