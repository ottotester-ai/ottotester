/**
 * Email renderer for `slack.integration_broken`.
 *
 * Fires to workspace admins when a Slack post fails with one of the
 * deauthorization error codes. Customer-readable framing — the email
 * subject names the channel that broke, the body explains the
 * remediation in plain English, and the CTA links to the workspace's
 * Notifications settings where the admin can repair or remove the
 * channel.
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
import { explainSlackError } from '../slack.integration_broken.js'

interface SlackBrokenPayload {
  channelName?: string
  slackTeamName?: string
  slackError?: string
}

export const renderSlackIntegrationBrokenEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as SlackBrokenPayload
  const channelBit = p.channelName ? ` #${p.channelName}` : ''
  const teamBit = p.slackTeamName ? ` (${p.slackTeamName})` : ''
  const explanation = explainSlackError(p.slackError)
  const appUrl = resolveAppUrl(opts?.appUrl)

  const deepLink = row.workspaceId
    ? `${appUrl}/workspaces/${row.workspaceId}/settings/notifications`
    : appUrl

  const subject = `Slack channel${channelBit} can't receive notifications`

  const component = (
    <NotificationLayout
      preview={`We couldn't deliver to${channelBit} on Slack`}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>
        OttoTester tried to post to{channelBit ? <strong>{channelBit}</strong> : ' a channel'}{teamBit} on Slack and the post was rejected.
      </Text>
      <Text style={textStyle}>{explanation}</Text>
      <Button href={deepLink} style={buttonStyle}>Open Notifications settings</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
