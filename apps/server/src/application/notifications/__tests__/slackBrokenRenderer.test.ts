/**
 * In-app + customer-facing copy test for `slack.integration_broken`.
 *
 * The notification fires when a Slack post fails with a
 * deauthorization-class error code. The renderer's job is to
 * translate Slack's internal code into customer-readable copy with
 * an actionable remediation hint.
 */
import { describe, it, expect } from 'vitest'
import { renderSlackIntegrationBroken, explainSlackError } from '../events/slack.integration_broken.js'
import type { NotificationOutboxRow } from '@server/db/models/NotificationOutbox.js'

function rowFor(payload: Record<string, unknown>): NotificationOutboxRow {
  return {
    _id: 'outbox-1',
    userId: 'u-1',
    eventType: 'slack.integration_broken',
    transport: 'inApp',
    severity: 'warning',
    payload,
    workspaceId: 'ws-1',
    status: 'inFlight',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

describe('renderSlackIntegrationBroken', () => {
  it('names the broken channel + links to the Notifications settings page', () => {
    const out = renderSlackIntegrationBroken(rowFor({
      channelName: 'qa-alerts',
      slackTeamName: 'Acme',
      slackError: 'channel_not_found',
    }))
    expect(out.title).toContain('qa-alerts')
    expect(out.body.toLowerCase()).toMatch(/channel|invite/)
    expect(out.deepLinkPath).toBe('/workspaces/ws-1/settings/notifications')
  })

  it('falls through to a generic explanation for unknown Slack error codes', () => {
    const out = renderSlackIntegrationBroken(rowFor({
      channelName: 'qa-alerts',
      slackError: 'something_new',
    }))
    expect(out.body).toMatch(/Slack rejected|reconnect|repair/i)
  })
})

describe('explainSlackError', () => {
  it('uses customer-readable plain language for each known error code', () => {
    expect(explainSlackError('channel_not_found')).toMatch(/channel|bot/i)
    expect(explainSlackError('invalid_auth')).toMatch(/token|reconnect/i)
    expect(explainSlackError('account_inactive')).toMatch(/team/i)
    expect(explainSlackError('not_in_channel')).toMatch(/invite/i)
    // No dev-speak — the strings should never use terms like
    // "401" / "OAuth" / "deauthorize" in the customer-facing copy.
    for (const code of ['channel_not_found', 'invalid_auth', 'account_inactive', 'not_in_channel']) {
      const msg = explainSlackError(code)
      expect(msg.toLowerCase()).not.toContain('oauth')
      expect(msg.toLowerCase()).not.toContain('401')
    }
  })
})
