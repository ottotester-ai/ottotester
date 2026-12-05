/**
 * ReportEmail — smoke coverage. Pins the body contract for the
 * per-report email (the one shipped by the Mail icon on every
 * report page) AND exercises the shared in-tribe footer (via the
 * template that mounts it, since the footer alone is a partial
 * and React Email's `render` wants a full document).
 *
 *   - Headline reads "Your <reportLabel>"
 *   - PDF filename surfaces in the body
 *   - Live-report URL appears as the CTA href (NOT the print/
 *     snapshot URL — that's the internal URL the headless
 *     browser navigates to render the PDF)
 *   - Shared in-tribe footer is present with the "Manage
 *     notifications" link
 *   - The growth-only "Powered by" phrase is absent
 */
import { describe, expect, it } from 'vitest'

import { renderEmail } from '@server/infrastructure/email/render.js'
import { ReportEmail } from '@server/application/pdfReports/email/ReportEmail.js'

describe('ReportEmail', () => {
  it('renders headline, filename, and live-report CTA href', async () => {
    const liveUrl = 'https://app.example.test/workspaces/W123/runs/R456'
    const { html, text } = await renderEmail(
      ReportEmail({
        reportLabel: 'run summary',
        pdfFilename: 'run-abcd1234-2026-05-24.pdf',
        liveReportUrl: liveUrl,
      }),
    )
    expect(html).toContain('Your run summary')
    expect(html).toContain('run-abcd1234-2026-05-24.pdf')
    // CTA href present in the HTML.
    expect(html).toContain(liveUrl)
    // The plain-text alternate keeps the URL. React Email's
    // text serializer upcases <Heading> content (the same
    // behavior the existing Welcome/Verify tests work around
    // by asserting on body copy rather than the heading), so
    // we assert on the URL — guaranteed to survive both
    // renderers — and on the upcased headline form.
    expect(text).toContain(liveUrl)
    expect(text).toContain('YOUR RUN SUMMARY')
  })

  it('embeds the shared in-tribe footer with the "Manage notifications" link', async () => {
    const { html } = await renderEmail(
      ReportEmail({
        reportLabel: 'quality report',
        pdfFilename: 'quality-acme-2026-05-24.pdf',
        liveReportUrl: 'https://app.example.test/workspaces/W/variants/V/dashboard',
      }),
    )
    // The shared footer's brand line + helper link are present.
    expect(html).toContain('OttoTester')
    expect(html).toContain('Manage notifications')
    // The growth-only "Powered by" framing must NOT appear on
    // this in-tribe template.
    expect(html).not.toContain('Powered by')
  })

  it('headline tracks whatever reportLabel the route layer passes', async () => {
    // The route layer constructs `reportLabel` to be the suffix
    // after "Your " in the headline AND the subject line.
    // Pin the contract: whatever reportLabel arrives at the
    // template is what appears in the headline.
    const { html, text } = await renderEmail(
      ReportEmail({
        reportLabel: 'detailed test results',
        pdfFilename: 'detailed-x.pdf',
        liveReportUrl: 'https://app.example.test/workspaces/W/runs/R/report',
      }),
    )
    expect(html).toContain('Your detailed test results')
    // Plain-text renderer upcases <Heading> content.
    expect(text).toContain('YOUR DETAILED TEST RESULTS')
  })
})
