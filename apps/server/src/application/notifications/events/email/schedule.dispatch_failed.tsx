/**
 * Email renderer for `schedule.dispatch_failed`.
 *
 * Default email-on for this event (per the ADR's preference table):
 * a scheduled run silently failing to dispatch is the operationally-
 * critical case email exists for.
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

interface DispatchFailedPayload {
  scheduleName?: string
  errorMessage?: string
}

export const renderScheduleDispatchFailedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as DispatchFailedPayload
  const appUrl = resolveAppUrl(opts?.appUrl)
  // The app has no page of its own for a workspace's schedules, so the
  // link goes to the Results page, where they show.
  const deepLink = row.workspaceId
    ? `${appUrl}/workspaces/${row.workspaceId}/results`
    : appUrl

  const name = p.scheduleName ? ` "${p.scheduleName}"` : ''
  const subject = `Scheduled run${name} couldn't start`
  const summary = p.errorMessage
    || "The dispatcher couldn't kick off the scheduled run. The template may be missing or the variant may be gone."

  const component = (
    <NotificationLayout
      preview={subject}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      <Text style={textStyle}>
        Check the schedule's configuration — the most common cause is a deleted
        template, a removed variant, or a recently-changed branch reference.
      </Text>
      <Button href={deepLink} style={buttonStyle}>View results</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
