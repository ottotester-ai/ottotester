/**
 * Email renderer for `run.regressed`.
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

interface RunRegressedPayload {
  regressedCount?: number
  applicationName?: string
}

export const renderRunRegressedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as RunRegressedPayload
  const n = typeof p.regressedCount === 'number' ? p.regressedCount : 0
  const appUrl = resolveAppUrl(opts?.appUrl)
  // See run.failed.tsx for the route shape rationale.
  const deepLink = row.workspaceId
    ? row.variantId && row.runId
      ? `${appUrl}/workspaces/${row.workspaceId}/variants/${row.variantId}/runs/${row.runId}`
      : `${appUrl}/workspaces/${row.workspaceId}/results`
    : appUrl

  const appBit = p.applicationName ? ` in ${p.applicationName}` : ''
  const subject = `Regression detected${appBit}`

  const component = (
    <NotificationLayout
      preview={`${n} test${n === 1 ? '' : 's'} passed last run but failed this run`}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>
        {n} test{n === 1 ? '' : 's'} that passed on the prior run failed this run.
        The previously-passing tests are the ones most likely to point to a recent change.
      </Text>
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
