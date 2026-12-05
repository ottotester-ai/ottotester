/**
 * Pipeline-ordering test for the App-binding fan-out path.
 *
 * **Why this exists.** This slice makes the Slack fan-out depend on
 * TWO phases having stamped their data BEFORE it can resolve a
 * channel:
 *
 *   1. The App entity carries `slack.defaultChannelId` and
 *      `slack.defaultEventSubscriptions`.
 *   2. The Variant entity carries `notificationOverrides` (this
 *      slice's own addition).
 *
 * Per the CLAUDE.md "pipeline-ordering tests for cross-phase
 * contracts" rule, unit tests of each individual phase aren't enough
 * — the slice's contract is "given app default + variant override
 * are both on disk, the fan-out walks variant override → app
 * default → silent in that order." A contract regression here
 * (e.g. someone flipping the resolution order, or a future refactor
 * dropping the variant lookup) would slip past phase-local unit
 * tests but surface here.
 *
 * Repositories are mocked at the module boundary so the test
 * focuses on the ordering contract, not Mongo. Three branches
 * pinned:
 *
 *   - App default + variant override BOTH set → override wins
 *   - App default set + no variant override → app default fires
 *   - App default set + event not in subscriptions + no override → silent
 *   - No app binding at all → falls through to the legacy routing-
 *     rule loop (regression guard for apps that haven't migrated)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const {
  integrationsMock,
  rulesMock,
  outboxMock,
  appsMock,
  variantsMock,
  installsMock,
} = vi.hoisted(() => ({
  integrationsMock: {
    listByWorkspace: vi.fn<
      (...a: unknown[]) => Promise<
        Array<{ _id: string; channelId: string; channelName: string }>
      >
    >(),
    ensureForChannel: vi.fn<
      (...a: unknown[]) => Promise<{
        _id: string
        channelId: string
        slackInstallId: string
      }>
    >(),
  },
  rulesMock: {
    findExactRoute: vi.fn<
      (...a: unknown[]) => Promise<
        | {
            _id: string
            runTypes: Array<'discovery' | 'replay'>
            events: Record<string, boolean>
          }
        | null
      >
    >(),
  },
  outboxMock: {
    enqueue: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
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
  variantsMock: {
    findOneByIdInWorkspace: vi.fn<
      (...a: unknown[]) => Promise<
        | {
            _id: string
            applicationId: string
            notificationOverrides?: Array<{ event: string; channelId: string }>
          }
        | null
      >
    >(),
  },
  installsMock: {
    listByWorkspace: vi.fn<
      (...a: unknown[]) => Promise<Array<{ _id: string }>>
    >(),
  },
}))

vi.mock('@server/domain/slack/channels/index.js', () => integrationsMock)
vi.mock('@server/domain/slack/routingRules/index.js', () => rulesMock)
vi.mock('@server/domain/slack/outbox/index.js', () => outboxMock)
vi.mock(
  '@server/domain/applications/applicationRepository.js',
  () => appsMock,
)
vi.mock('@server/domain/variants/variantRepository.js', () => variantsMock)
vi.mock('@server/domain/slack/installs/index.js', () => installsMock)

import { enqueueSlackForEvent } from '../slackFanout.js'

beforeEach(() => {
  integrationsMock.listByWorkspace.mockReset()
  integrationsMock.ensureForChannel.mockReset()
  rulesMock.findExactRoute.mockReset()
  outboxMock.enqueue.mockReset()
  outboxMock.enqueue.mockResolvedValue({ _id: 'sout-1' })
  appsMock.findById.mockReset()
  variantsMock.findOneByIdInWorkspace.mockReset()
  installsMock.listByWorkspace.mockReset()

  // Sensible defaults for the App-binding path: one install present,
  // ensureForChannel materializes a deterministic integration.
  installsMock.listByWorkspace.mockResolvedValue([{ _id: 'inst-1' }])
  integrationsMock.ensureForChannel.mockImplementation(async (input) => ({
    _id: 'int-auto',
    channelId: (input as { channelId: string }).channelId,
    slackInstallId: 'inst-1',
  }))
  // Default: no legacy integrations or rules in the workspace so the
  // legacy loop short-circuits to empty when it runs at all.
  integrationsMock.listByWorkspace.mockResolvedValue([])
  rulesMock.findExactRoute.mockResolvedValue(null)
})

describe('App-binding fan-out — ordering: variant override → app default → silent', () => {
  it('variant override wins over app default when both are set for the firing event', async () => {
    // Phase A: App entity has the binding set (Slice 2's contract).
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_APP_DEFAULT',
        defaultEventSubscriptions: ['run.failed'],
      },
    })
    // Phase B: Variant entity has an override for run.failed
    // (this slice's contract).
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      notificationOverrides: [
        { event: 'run.failed', channelId: 'C_RELEASE_INCIDENTS' },
      ],
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: { failedCount: 1 },
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'replay',
      runId: 'r-1',
    })

    expect(result.resolvedViaAppBinding).toBe(true)
    expect(result.appBindingTier).toBe('variant-override')
    expect(result.rowsEnqueued).toBe(1)
    expect(integrationsMock.ensureForChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        slackInstallId: 'inst-1',
        channelId: 'C_RELEASE_INCIDENTS',
      }),
    )
    expect(outboxMock.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        integrationId: 'int-auto',
        eventType: 'run.failed',
        applicationId: 'app-1',
        variantId: 'var-1',
        runId: 'r-1',
      }),
    )
    // Legacy path MUST NOT run when the App-binding path resolved.
    expect(rulesMock.findExactRoute).not.toHaveBeenCalled()
  })

  it('app default fires when the variant has no override AND the event is in subscriptions', async () => {
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_WEBAPP_QA',
        defaultEventSubscriptions: ['run.failed', 'run.errored'],
      },
    })
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      // No overrides at all.
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.resolvedViaAppBinding).toBe(true)
    expect(result.appBindingTier).toBe('app-default')
    expect(result.rowsEnqueued).toBe(1)
    expect(integrationsMock.ensureForChannel).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'C_WEBAPP_QA' }),
    )
    expect(rulesMock.findExactRoute).not.toHaveBeenCalled()
  })

  it('silent-drops when the App has a binding but no tier matches (event not subscribed + no override)', async () => {
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_WEBAPP_QA',
        // Only subscribes to run.failed.
        defaultEventSubscriptions: ['run.failed'],
      },
    })
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
      // No override for run.completed either.
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.completed',
      severity: 'info',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'replay',
    })

    expect(result.resolvedViaAppBinding).toBe(true)
    expect(result.appBindingTier).toBe('silent')
    expect(result.rowsEnqueued).toBe(0)
    // Legacy path MUST be short-circuited even on silent — the
    // contract is "App-binding owns the routing decision when the
    // App has the binding set" (no double-delivery during the
    // migration window).
    expect(rulesMock.findExactRoute).not.toHaveBeenCalled()
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('falls through to the legacy routing-rule loop when the App has no slack binding', async () => {
    // App entity exists but `slack` is absent — app hasn't been
    // migrated to the new binding. The legacy loop should run.
    appsMock.findById.mockResolvedValue({ _id: 'app-1' })
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-legacy', channelId: 'C_LEGACY', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-1',
      runTypes: ['discovery'],
      events: { 'run.failed': true },
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.resolvedViaAppBinding).toBe(false)
    expect(result.appBindingTier).toBeNull()
    expect(result.rowsEnqueued).toBe(1)
    expect(rulesMock.findExactRoute).toHaveBeenCalled()
    expect(outboxMock.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: 'int-legacy',
        eventType: 'run.failed',
      }),
    )
  })

  it('silent-drops with no install when the App-binding path resolves but the workspace has no Slack install', async () => {
    appsMock.findById.mockResolvedValue({
      _id: 'app-1',
      slack: {
        defaultChannelId: 'C_WEBAPP_QA',
        defaultEventSubscriptions: ['run.failed'],
      },
    })
    variantsMock.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'var-1',
      applicationId: 'app-1',
    })
    // Customer's Slack install was uninstalled after the app picked
    // its default channel. There's nowhere to post — silent.
    installsMock.listByWorkspace.mockResolvedValue([])

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.resolvedViaAppBinding).toBe(true)
    expect(result.appBindingTier).toBe('silent')
    expect(result.rowsEnqueued).toBe(0)
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })
})
