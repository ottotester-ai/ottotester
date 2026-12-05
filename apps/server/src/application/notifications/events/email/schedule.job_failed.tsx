/**
 * Email renderer for `schedule.job_failed`.
 *
 * Default email-on for Global Admins: a background maintenance job
 * that errors or runs over its time limit can silently stop a platform
 * safety net (the model-health sweep, the pricing refresh, the
 * single-use-row sweep). The body carries the captured error summary
 * so the operator has the gist before opening the app.
 */
import * as React from 'react'
import { Button, Link, Text } from '@react-email/components'

import type { EmailRenderer } from './types.js'
import { resolveAppUrl } from './types.js'
import { renderEmail } from '@server/infrastructure/email/render.js'
import {
  NotificationLayout,
  buttonStyle,
  textStyle,
  mutedTextStyle,
  DEFAULT_OPT_OUT_FOOTER,
} from './_layout.js'

interface ScheduleJobFailedPayload {
  jobId?: string
  jobName?: string
  status?: 'failed' | 'timed-out' | string
  errorSummary?: string
}

export const renderScheduleJobFailedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as ScheduleJobFailedPayload
  const name = p.jobName ?? p.jobId ?? 'A scheduled job'
  const timedOut = p.status === 'timed-out'
  const appUrl = resolveAppUrl(opts?.appUrl)
  const deepLink = p.jobId
    ? `${appUrl}/admin/scheduled-jobs/${p.jobId}`
    : `${appUrl}/admin/scheduled-jobs`

  const subject = timedOut ? `${name} ran out of time` : `${name} failed`
  const summary = timedOut
    ? `${name} ran longer than its time limit and was stopped.`
    : `${name} stopped with an error.`

  const component = (
    <NotificationLayout
      preview={subject}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      {p.errorSummary ? (
        <Text style={textStyle}>Details: {p.errorSummary}</Text>
      ) : null}
      <Text style={textStyle}>
        Open the job's page to see its recent runs and the full error log.
      </Text>
      <Button href={deepLink} style={buttonStyle}>View job</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
