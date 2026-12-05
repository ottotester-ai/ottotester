/**
 * Email renderer for `model.unavailable`. Same words as the in-app
 * notification and the Assignments page warning (see
 * `../model.unavailable.ts`).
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
import { modelUnavailableText, type ModelUnavailablePayload } from '../model.unavailable.js'

export const renderModelUnavailableEmail: EmailRenderer = async (row, opts) => {
  const { title, body } = modelUnavailableText((row.payload ?? {}) as ModelUnavailablePayload)
  const appUrl = resolveAppUrl(opts?.appUrl)
  const deepLink = `${appUrl}/admin/models/assignment`

  const component = (
    <NotificationLayout preview={title} heading={title} footer={DEFAULT_OPT_OUT_FOOTER}>
      <Text style={textStyle}>{body}</Text>
      <Button href={deepLink} style={buttonStyle}>Pick another model</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject: title, html, text }
}
