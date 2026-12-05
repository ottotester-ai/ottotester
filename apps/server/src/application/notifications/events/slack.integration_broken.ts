/**
 * In-app renderer for `slack.integration_broken`.
 *
 * Fires when a Slack post fails with one of the deauthorization error
 * codes (`channel_not_found`, `invalid_auth`, `account_inactive`,
 * `not_in_channel`). The workspace admins are notified so they can
 * reconnect the Slack workspace or re-invite the bot.
 *
 * The payload carries the channel name + the Slack error code so the
 * admin sees Slack's own remediation guidance verbatim. Deep link
 * goes to the workspace's Notifications settings where the broken
 * channel surfaces with a Reconnect affordance.
 *
 * Payload shape:
 *   - `channelName: string` — the channel name (e.g. "qa-alerts")
 *   - `slackTeamName?: string` — the parent Slack team name for context
 *   - `slackError: string` — the Slack error code verbatim
 */
import type { EventRenderer } from './types.js'

interface SlackBrokenPayload {
  channelName?: string
  slackTeamName?: string
  slackError?: string
}

export const renderSlackIntegrationBroken: EventRenderer = (row) => {
  const p = (row.payload ?? {}) as SlackBrokenPayload
  const channelBit = p.channelName ? ` #${p.channelName}` : ''
  const teamBit = p.slackTeamName ? ` (${p.slackTeamName})` : ''

  const title = `Slack channel${channelBit} can't receive notifications`
  const body = explainSlackError(p.slackError)
    + (teamBit ? ` Slack workspace${teamBit}.` : '')

  const deepLinkPath = row.workspaceId
    ? `/workspaces/${row.workspaceId}/settings/notifications`
    : undefined

  return { title, body, deepLinkPath }
}

/** Translate Slack's error code into a customer-readable explanation.
 * Slack's own strings are technically accurate but cryptic to a
 * non-Slack-power-user; the customer-facing notification should read
 * like product copy. */
export function explainSlackError(slackError?: string): string {
  switch (slackError) {
    case 'channel_not_found':
      return 'The channel was deleted or the OttoTester bot was kicked from it. Re-add the channel or invite the bot back.'
    case 'invalid_auth':
      return 'The Slack token was revoked. Reconnect the Slack workspace to restore notifications.'
    case 'account_inactive':
      return 'The Slack team was deactivated. Reconnect once the team is active again.'
    case 'not_in_channel':
      return 'The OttoTester bot is no longer in the channel. In Slack, run `/invite @ottotester` from the channel.'
    default:
      return 'Slack rejected the last delivery. Open Workspace settings to reconnect or repair the channel.'
  }
}
