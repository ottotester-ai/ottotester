/**
 * slackIntegrationRepository — schema-shape tests.
 *
 * The Slack-integration repo is mostly thin Mongoose calls; the
 * branches worth pinning are the schema shape (defense-in-depth
 * against a future re-add of the removed `eventSubscriptions` field)
 * and the workspace-scoping seams.
 *
 * `eventSubscriptions` was dropped — routing is now
 * per-(channel, app, variant) rule rows in `SlackChannelRoutingRule`.
 * The test below asserts the field is NOT present on the live
 * Mongoose schema so a stray re-add (intentional or accidental)
 * surfaces in test rather than as a silent schema drift.
 */
import { describe, it, expect } from 'vitest'
import { SlackIntegration } from '@server/db/models/SlackIntegration.js'

describe('SlackIntegration schema — legacy field cleanup', () => {
  it('does NOT carry the legacy `eventSubscriptions` field', () => {
    // Mongoose Schema exposes paths via `schema.paths`. A re-added
    // `eventSubscriptions` field would show up here and fail the
    // test — defense-in-depth so a future contributor can't quietly
    // resurrect the dropped routing surface.
    const paths = Object.keys(SlackIntegration.schema.paths)
    expect(paths).not.toContain('eventSubscriptions')
  })

  it('carries the channel-identity + delivery-diagnostic fields the routing surface depends on', () => {
    const paths = Object.keys(SlackIntegration.schema.paths)
    // Sanity-check: the fields the routing-rule + dispatcher surfaces
    // read are still present. If a future cleanup accidentally drops
    // one of these, the route + dispatcher tests would also break,
    // but pinning here makes the intent explicit.
    expect(paths).toContain('channelId')
    expect(paths).toContain('channelName')
    expect(paths).toContain('slackInstallId')
    expect(paths).toContain('lastDeliveryAt')
    expect(paths).toContain('lastDeliveryStatus')
  })
})
