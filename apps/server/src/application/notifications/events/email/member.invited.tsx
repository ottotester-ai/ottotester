/**
 * Email renderer for `member.invited`.
 *
 * Fires to EXISTING workspace members when someone new is invited.
 * NOT the invite-to-the-recipient email — that's a separate
 * transactional flow handled by `infrastructure/email/templates/
 * Invitation.tsx` via Better Auth.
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

interface MemberInvitedPayload {
  invitedEmail?: string
  invitedBy?: string
  /** Org display name (the value stuffed in by the emit site is the
   * org name; field kept as workspaceName for backward compat with
   * the older copy). */
  workspaceName?: string
  /** Org id, populated by the emit site for deep-link construction.
   * Better Auth's invitation flow is org-scoped — `/orgs/:orgId/
   * settings` redirects per-user to their earliest workspace under
   * the org. */
  orgId?: string
}

export const renderMemberInvitedEmail: EmailRenderer = async (row, opts) => {
  const p = (row.payload ?? {}) as MemberInvitedPayload
  const who = p.invitedEmail ?? 'Someone'
  const ws = p.workspaceName ?? 'your organization'
  const inviter = p.invitedBy ? ` by ${p.invitedBy}` : ''
  const appUrl = resolveAppUrl(opts?.appUrl)
  // Org-scoped: link to `/orgs/:orgId/settings` (OrgSettingsRedirect
  // resolves to first-workspace settings). Fall back to /account
  // when orgId wasn't supplied — always a valid identity-tier path.
  const deepLink = p.orgId
    ? `${appUrl}/orgs/${p.orgId}/settings`
    : `${appUrl}/account`

  const subject = `${who} was invited to ${ws}`

  const component = (
    <NotificationLayout
      preview={`A new member was invited${inviter}`}
      heading={subject}
      footer={DEFAULT_OPT_OUT_FOOTER}
    >
      <Text style={textStyle}>
        {who} was invited{inviter} to join {ws} on OttoTester. They'll appear
        in the members list once they accept.
      </Text>
      <Button href={deepLink} style={buttonStyle}>Open settings</Button>
      <Text style={mutedTextStyle}>
        Or open this link directly:{' '}
        <Link href={deepLink}>{deepLink}</Link>
      </Text>
    </NotificationLayout>
  )

  const { html, text } = await renderEmail(component)
  return { subject, html, text }
}
