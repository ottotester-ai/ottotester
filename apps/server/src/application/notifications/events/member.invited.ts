/**
 * Renderer for the `member.invited` event (ADR 0012).
 *
 * Fires to EXISTING workspace members when someone new is invited
 * to a workspace they belong to. The transactional invite-to-the-
 * recipient email is a separate flow (Better Auth invitation) and
 * does NOT route through notify() — see ADR 0012 "Consequences"
 * for why.
 */
import type { EventRenderer } from './types.js'

interface MemberInvitedPayload {
  invitedEmail?: string
  invitedBy?: string
  /** Org display name. Used in the title since the event is
   * org-scoped (Better Auth's invitation is org-tier — see ADR 0012
   * Consequences and the betterAuth.ts hook). Field kept as
   * `workspaceName` for backward compat with the older copy; the
   * value passed in by the emit site is the org name. */
  workspaceName?: string
  /** Org id, populated by the emit site for deep-link construction.
   * Better Auth's invitation flow is org-scoped; the recipient may
   * not have any specific workspace context. We route the email
   * button at `/orgs/:orgId/settings`, which redirects per-user to
   * their earliest workspace under the org. */
  orgId?: string
}

export const renderMemberInvited: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as MemberInvitedPayload
  const who = p.invitedEmail ?? 'Someone'
  const inviter = p.invitedBy ? ` by ${p.invitedBy}` : ''
  const ws = p.workspaceName ? ` to ${p.workspaceName}` : ' to your organization'

  const title = `${who} was invited${ws}`
  const body = `Invitation sent${inviter}. They'll appear in the members list once they accept.`

  // Org-scoped redirect — OrgSettingsRedirect lands the user on
  // their earliest workspace's settings page. Falls back to /account
  // (always a valid identity-tier path) if orgId wasn't supplied.
  const deepLinkPath = p.orgId
    ? `/orgs/${p.orgId}/settings`
    : '/account'

  return { title, body, deepLinkPath }
}
