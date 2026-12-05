/**
 * Email renderer for `release.available`. Same words as the in-app
 * notice (see `../release.available.ts`). Off by default: an admin turns
 * it on in their notification settings.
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
import { releaseAvailableText, type ReleaseAvailablePayload } from '../release.available.js'

export const renderReleaseAvailableEmail: EmailRenderer = async (row, opts) => {
  const { title, body } = releaseAvailableText((row.payload ?? {}) as ReleaseAvailablePayload)
  const appUrl = resolveAppUrl(opts?.appUrl)
  const deepLink = `${appUrl}/admin`

  const component = (
    <NotificationLayout preview={title} heading={title} footer={DEFAULT_OPT_OUT_FOOTER}>
      <Text style={textStyle}>{body}</Text>
      <Button href={deepLink} style={buttonStyle}>Open Global Admin</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject: title, html, text }
}
