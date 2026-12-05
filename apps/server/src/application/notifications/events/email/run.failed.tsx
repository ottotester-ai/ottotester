/**
 * Email renderer for `run.failed`.
 *
 * Two phrasings driven by `errorMessage` presence in the payload:
 *   - Set → "crashed" tone, severity-critical caller
 *   - Absent → "failed" tone with the count summary
 *
 * Subject mirrors the inApp title's phrasing so a recipient who gets
 * BOTH transports doesn't see two unrelated-looking strings.
 */
import * as React from 'react'
import { Button, Link, Text } from '@react-email/components'

import type { EmailRenderer } from './types.js'
import { resolveAppUrl } from './types.js'
import { generationFailedSentence, setupFailedSentence } from '@ottotester/shared-types'
import { renderEmail } from '@server/infrastructure/email/render.js'
import {
  NotificationLayout,
  buttonStyle,
  textStyle,
  mutedTextStyle,
  DEFAULT_OPT_OUT_FOOTER,
} from './_layout.js'

interface RunFailedPayload {
  failedCount?: number
  totalCount?: number
  setupFailedCount?: number
  /** Tests the generator could not write. They did not run, so the counts leave them out. */
  generationFailedCount?: number
  errorMessage?: string
  applicationName?: string
}

export const renderRunFailedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as RunFailedPayload
  const appUrl = resolveAppUrl(opts?.appUrl)
  // Frontend route is `/workspaces/:wid/variants/:vid/runs/:rid`
  // (App.tsx). Fall back to the workspace results page if variantId
  // is unexpectedly missing, then to app root.
  const deepLink = row.workspaceId
    ? row.variantId && row.runId
      ? `${appUrl}/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `${appUrl}/workspaces/${row.workspaceId}/results`
    : appUrl

  const appBit = p.applicationName ? ` in ${p.applicationName}` : ''
  let subject: string
  let heading: string
  let summary: string

  if (p.errorMessage) {
    subject = `Test run crashed${appBit}`
    heading = subject
    summary = p.errorMessage
  } else {
    const failed = typeof p.failedCount === 'number' ? p.failedCount : 0
    const total = typeof p.totalCount === 'number' ? p.totalCount : 0
    subject = `Test run failed${appBit}`
    heading = subject
    const counts = total > 0
      ? `${failed} of ${total} tests failed in this run.`
      : `${failed} test${failed === 1 ? '' : 's'} failed in this run.`
    const setup = setupFailedSentence(p.setupFailedCount)
    summary = !setup ? counts : failed > 0 ? `${counts} ${setup}` : setup
  }
  // Said after the crash reason too: a run that crashed may already have
  // lost tests that were never written.
  const notWritten = generationFailedSentence(p.generationFailedCount)
  if (notWritten) summary = `${summary}${/[.!?…]$/.test(summary) ? '' : '.'} ${notWritten}`

  const component = (
    <NotificationLayout
      preview={subject}
      heading={heading}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      <Button href={deepLink} style={buttonStyle}>View run</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
