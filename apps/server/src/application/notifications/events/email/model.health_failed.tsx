/**
 * Email renderer for `model.health_failed`.
 *
 * Default email-on for Global Admins: a configured model dropping out
 * of health degrades every run that depends on it, and the operator
 * needs to know promptly. The body carries the plain-language fix
 * message the verifier produced so the operator can act without first
 * opening the app.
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

interface ModelHealthFailedPayload {
  displayName?: string
  modelId?: string
  fixMessage?: string
  errorMessage?: string
}

export const renderModelHealthFailedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as ModelHealthFailedPayload
  const name = p.displayName ?? 'A configured model'
  const appUrl = resolveAppUrl(opts?.appUrl)
  const deepLink = `${appUrl}/admin/models/assignment`

  const subject = `${name} failed its health check`
  const summary = p.modelId
    ? `${name} (${p.modelId}) stopped passing its automatic check.`
    : `${name} stopped passing its automatic check.`

  const component = (
    <NotificationLayout
      preview={subject}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>{summary}</Text>
      {p.fixMessage ? <Text style={textStyle}>{p.fixMessage}</Text> : null}
      <Text style={textStyle}>
        This usually means a rejected key, an unknown model, or being over
        quota. Open the Models page to see the failing target and the suggested
        fix.
      </Text>
      <Button href={deepLink} style={buttonStyle}>View model health</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
