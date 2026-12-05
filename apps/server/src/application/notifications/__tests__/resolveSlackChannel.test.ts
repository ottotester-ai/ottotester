/**
 * Slack channel resolver tests — three-tier inheritance.
 *
 * Pins the resolution order:
 *   1. variant override → use the override's channelId, source = 'variant-override'
 *   2. app default subscribes to the event → use app.slack.defaultChannelId, source = 'app-default'
 *   3. else → null (silent drop)
 *
 * Variant + Application repositories are mocked at the module
 * boundary so the test focuses on resolver logic, not Mongo. The
 * ordering test (in `slackFanout.ordering.test.ts`) drives the
 * resolver through the fan-out for the end-to-end contract.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { variantsMock, appsMock } = vi.hoisted(() => ({
  variantsMock: {
    findOneByIdInWorkspace: vi.fn<
      (...a: unknown[]) => Promise<
        | {
            _id: string
            applicationId: string
            notificationOverrides?: Array<{
              event: string
              channelId: string
            }>
          }
        | null
      >
    >(),
  },
  appsMock: {
    findById: vi.fn<
      (...a: unknown[]) => Promise<
        | {
            _id: string
            slack?: {
              defaultChannelId?: string
              defaultEventSubscriptions?: string[]
            }
          }
        | null
      >
    >(),
  },
}))

vi.mock('@server/domain/variants/variantRepository.js', () => variantsMock)
vi.mock(
  '@server/domain/applications/applicationRepository.js',
  () => appsMock,
)

import {
  resolveSlackChannelForEvent,
  resolveVariantSlackChannels,
  isSlackBindingEvent,
} from '../resolveSlackChannel.js'

beforeEach(() => {
  variantsMock.findOneByIdInWorkspace.mockReset()
  appsMock.findById.mockReset()
})

describe('resolveSlackChannelForEvent — three-tier resolution', () => {
  it('returns the variant override when one matches the firing event', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      notificationOverrides: [
        { event: 'run.failed', channelId: 'C_OVERRIDE' },
      ],
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        defaultEventSubscriptions: ['run.failed'],
      },
    })

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      eventType: 'run.failed',
    })

    expect(result).toEqual({
      channelId: 'C_OVERRIDE',
      source: 'variant-override',
    })
    // The app fetch SHOULD be skipped on the variant-override path
    // — short-circuit is part of the "variant override wins outright"
    // contract per the issue spec.
    expect(appsMock.findById).not.toHaveBeenCalled()
  })

  it('returns the app default when no override matches AND the app subscribes to the event', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      // No overrides at all.
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        defaultEventSubscriptions: ['run.failed', 'run.errored'],
      },
    })

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      eventType: 'run.failed',
    })

    expect(result).toEqual({
      channelId: 'C_APP_DEFAULT',
      source: 'app-default',
    })
  })

  it('silent-drops when no override matches AND the app does not subscribe to the event', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        // Only subscribes to run.failed, but run.completed is firing.
        defaultEventSubscriptions: ['run.failed'],
      },
    })

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      eventType: 'run.completed',
    })

    expect(result).toBeNull()
  })

  it('silent-drops when the variant does not exist', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue(null)

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-gone',
      eventType: 'run.failed',
    })

    expect(result).toBeNull()
    expect(appsMock.findById).not.toHaveBeenCalled()
  })

  it('silent-drops when the application does not exist (stale variant FK)', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-gone',
    })
    appsMock.findById.mockResolvedValue(null)

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-gone',
      variantId: 'var-1',
      eventType: 'run.failed',
    })

    expect(result).toBeNull()
  })

  it('silent-drops when the app has no slack binding at all', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      // No slack subdoc.
    })

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      eventType: 'run.failed',
    })

    expect(result).toBeNull()
  })

  it('silent-drops when the caller\'s applicationId disagrees with the variant\'s stored FK (defensive guard)', async () => {
    // Variant carries app-canonical-1, caller claims app-attacker.
    // Trust the variant's stored FK and silent-drop rather than
    // resolve against the attacker's app's Slack binding.
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-canonical-1',
    })
    // appsMock NOT seeded — the resolver must short-circuit before
    // reaching the app fetch.

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-attacker',
      variantId: 'var-1',
      eventType: 'run.failed',
    })

    expect(result).toBeNull()
    expect(appsMock.findById).not.toHaveBeenCalled()
  })

  it('an override for an event the app default doesn\'t subscribe to still fires — the variant opts in', async () => {
    // This is the load-bearing case for "Also send run.completed →
    // #release-team (this event isn't on by default)" in the mockup.
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      notificationOverrides: [
        { event: 'run.completed', channelId: 'C_RELEASE_TEAM' },
      ],
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        // App default does NOT subscribe to run.completed.
        defaultEventSubscriptions: ['run.failed'],
      },
    })

    const result = await resolveSlackChannelForEvent({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      variantId: 'var-1',
      eventType: 'run.completed',
    })

    expect(result).toEqual({
      channelId: 'C_RELEASE_TEAM',
      source: 'variant-override',
    })
  })
})

describe('resolveVariantSlackChannels — full Notifications-section view', () => {
  it('returns app default + overrides when the app has a Slack binding', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      notificationOverrides: [
        { event: 'run.failed', channelId: 'C_OVERRIDE' },
      ],
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        defaultEventSubscriptions: ['run.failed', 'run.errored'],
      },
    })

    const result = await resolveVariantSlackChannels({
      workspaceId: 'ws-1',
      variantId: 'var-1',
    })

    expect(result).not.toBeNull()
    expect(result!.appHasSlackBinding).toBe(true)
    expect(result!.appDefault).toEqual({
      channelId: 'C_APP_DEFAULT',
      events: ['run.failed', 'run.errored'],
    })
    expect(result!.overrides).toEqual([
      { event: 'run.failed', channelId: 'C_OVERRIDE' },
    ])
    expect(result!.applicationId).toBe('app-1')
  })

  it('returns appDefault=null but appHasSlackBinding=true when binding is partial', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
    })
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        defaultEventSubscriptions: [],
      },
    })

    const result = await resolveVariantSlackChannels({
      workspaceId: 'ws-1',
      variantId: 'var-1',
    })

    expect(result!.appHasSlackBinding).toBe(true)
    expect(result!.appDefault).toBeNull()
  })

  it('returns null when the variant does not exist', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue(null)
    const result = await resolveVariantSlackChannels({
      workspaceId: 'ws-1',
      variantId: 'var-gone',
    })
    expect(result).toBeNull()
  })

  it('returns empty overrides + null appDefault when the app has no slack binding', async () => {
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
    })
    appsMock.findById.mockResolvedValue({ _id: 'app-1' })

    const result = await resolveVariantSlackChannels({
      workspaceId: 'ws-1',
      variantId: 'var-1',
    })

    expect(result!.appHasSlackBinding).toBe(false)
    expect(result!.appDefault).toBeNull()
    expect(result!.overrides).toEqual([])
  })
})

describe('isSlackBindingEvent — vocabulary guard', () => {
  it('accepts the four canonical run.* events', () => {
    expect(isSlackBindingEvent('run.completed')).toBe(true)
    expect(isSlackBindingEvent('run.failed')).toBe(true)
  })

  it('rejects events outside the App-binding vocabulary', () => {
    expect(isSlackBindingEvent('member.invited')).toBe(false)
    expect(isSlackBindingEvent('agent.budget_tripped')).toBe(false)
    expect(isSlackBindingEvent('slack.integration_broken')).toBe(false)
  })
})
