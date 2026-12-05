/**
 * Slack fan-out tests — routing resolution.
 *
 * Pins the no-defaults principle at the fan-out seam:
 *   - matching (channel, app, variant) rule + runType covered + event
 *     ON → enqueues row
 *   - no rule for the (app, variant) → drops (no enqueue)
 *   - rule exists but the event's run type isn't in `runTypes` →
 *     drops with the runTypeOff counter (the load-bearing assertion
 *     for the runType-as-array reshape)
 *   - rule exists but event OFF → drops
 *   - event without applicationId/variantId/runType → drops
 *   - non-Slack-eligible event → drops
 *
 * Repositories are mocked at the module boundary so the test focuses
 * on resolution logic, not Mongo behavior.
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
    listByWorkspace: vi.fn<(...a: unknown[]) => Promise<Array<{ _id: string; channelId: string; channelName: string }>>>(),
    ensureForChannel: vi.fn<(...a: unknown[]) => Promise<{ _id: string }>>(),
  },
  rulesMock: {
    findExactRoute: vi.fn<(...a: unknown[]) => Promise<{ _id: string; runTypes: Array<'discovery' | 'replay'>; events: Record<string, boolean> } | null>>(),
  },
  outboxMock: {
    enqueue: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  },
  // The fan-out reads the Application to decide whether the
  // App-binding path is authoritative. Default the mock to return
  // `null` so existing tests (which don't seed an app binding) keep
  // falling through to the legacy routing-rule loop.
  appsMock: {
    findById: vi.fn<
      (...a: unknown[]) => Promise<
        | { _id: string; slack?: { defaultChannelId?: string; defaultEventSubscriptions?: string[] } }
        | null
      >
    >(),
  },
  // The resolver also reads the Variant for the override
  // tier. Default to null (variant gone) — the resolver short-
  // circuits to `null` and the App-binding path doesn't fire,
  // which means the legacy loop still runs as before. Existing
  // tests are unaffected.
  variantsMock: {
    findOneByIdInWorkspace: vi.fn<
      (...a: unknown[]) => Promise<
        | { _id: string; applicationId: string; notificationOverrides?: Array<{ event: string; channelId: string }> }
        | null
      >
    >(),
  },
  // The App-binding path looks up the workspace's Slack
  // install to resolve the bot token at materialize time. Default
  // to no installs.
  installsMock: {
    listByWorkspace: vi.fn<(...a: unknown[]) => Promise<Array<{ _id: string }>>>(),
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
  // Default: no app binding → fall through to legacy loop. Existing
  // suite is unchanged.
  appsMock.findById.mockResolvedValue(null)
  variantsMock.findOneByIdInWorkspace.mockReset()
  variantsMock.findOneByIdInWorkspace.mockResolvedValue(null)
  installsMock.listByWorkspace.mockReset()
  installsMock.listByWorkspace.mockResolvedValue([])
})

describe('enqueueSlackForEvent — routing resolution', () => {
  it('enqueues a row when the channel has a matching rule with both the runType covered AND the event ON', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-1',
      runTypes: ['discovery', 'replay'],
      events: { 'run.failed': true },
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: { failedCount: 1 },
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
      runId: 'r-1',
    })

    expect(result.rowsEnqueued).toBe(1)
    expect(result.channelsEvaluated).toBe(1)
    // The lookup uses the 3-tuple — no runType arg.
    expect(rulesMock.findExactRoute).toHaveBeenCalledWith(
      'ws-1',
      'int-1',
      'app-1',
      'var-1',
    )
    expect(outboxMock.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        eventType: 'run.failed',
        applicationId: 'app-1',
        variantId: 'var-1',
        runId: 'r-1',
      }),
    )
  })

  it('drops the channel when no rule matches the (app, variant) — no-defaults principle', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue(null)

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.rowsEnqueued).toBe(0)
    expect(result.channelsDroppedNoRoute).toBe(1)
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('drops a discovery event when the matched rule covers only replay — runTypes filter at post-match time', async () => {
    // The customer added a row for (app, variant) but only ticked
    // Replay. A discovery event must drop — distinct from "no rule
    // matched" so the dispatcher trace shows the difference.
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-replay-only',
      runTypes: ['replay'],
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

    expect(result.rowsEnqueued).toBe(0)
    expect(result.channelsDroppedRunTypeOff).toBe(1)
    expect(result.channelsDroppedNoRoute).toBe(0)
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('matches a replay event against a row covering replay (runTypes filter passes)', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-replay',
      runTypes: ['replay'],
      events: { 'run.failed': true },
    })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'replay',
    })

    expect(result.rowsEnqueued).toBe(1)
  })

  it('a row covering both runTypes fires for both discovery and replay events', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-both',
      runTypes: ['discovery', 'replay'],
      events: { 'run.failed': true },
    })

    const a = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })
    const b = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'replay',
    })

    expect(a.rowsEnqueued).toBe(1)
    expect(b.rowsEnqueued).toBe(1)
  })

  it('drops the channel when the matched rule has the event OFF', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-1',
      runTypes: ['discovery'],
      events: { 'run.failed': false },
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

    expect(result.rowsEnqueued).toBe(0)
    expect(result.channelsDroppedEventOff).toBe(1)
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('drops every channel when the event has no applicationId or variantId', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
    })

    expect(result.rowsEnqueued).toBe(0)
    expect(result.channelsEvaluated).toBe(0)
    expect(rulesMock.findExactRoute).not.toHaveBeenCalled()
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('drops every channel when the event has applicationId + variantId but no runType — the runType is needed for the post-match filter', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
    ])

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
    })

    expect(result.rowsEnqueued).toBe(0)
    expect(result.channelsEvaluated).toBe(0)
    expect(rulesMock.findExactRoute).not.toHaveBeenCalled()
    expect(outboxMock.enqueue).not.toHaveBeenCalled()
  })

  it('drops Slack-ineligible events even when (app, variant, runType) are provided', async () => {
    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'slack.integration_broken',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.rowsEnqueued).toBe(0)
    expect(integrationsMock.listByWorkspace).not.toHaveBeenCalled()
  })

  it('continues fan-out when one channel enqueue fails', async () => {
    integrationsMock.listByWorkspace.mockResolvedValue([
      { _id: 'int-1', channelId: 'C1', channelName: 'qa' },
      { _id: 'int-2', channelId: 'C2', channelName: 'release' },
    ])
    rulesMock.findExactRoute.mockResolvedValue({
      _id: 'rule-1',
      runTypes: ['discovery'],
      events: { 'run.failed': true },
    })
    outboxMock.enqueue
      .mockRejectedValueOnce(new Error('mongo blip'))
      .mockResolvedValueOnce({ _id: 'sout-2' })

    const result = await enqueueSlackForEvent({
      workspaceId: 'ws-1',
      eventType: 'run.failed',
      severity: 'warning',
      payload: {},
      applicationId: 'app-1',
      variantId: 'var-1',
      runType: 'discovery',
    })

    expect(result.channelsEvaluated).toBe(2)
    expect(result.rowsEnqueued).toBe(1)
  })

  it('returns gracefully when a top-level read throws — never propagates to caller', async () => {
    integrationsMock.listByWorkspace.mockRejectedValue(new Error('mongo down'))

    await expect(
      enqueueSlackForEvent({
        workspaceId: 'ws-1',
        eventType: 'run.failed',
        severity: 'warning',
        payload: {},
        applicationId: 'app-1',
        variantId: 'var-1',
        runType: 'discovery',
      }),
    ).resolves.toEqual({
      channelsEvaluated: 0,
      rowsEnqueued: 0,
      channelsDroppedNoRoute: 0,
      channelsDroppedRunTypeOff: 0,
      channelsDroppedEventOff: 0,
      // The result shape gained two App-binding axes — both
      // false / null on this top-level-throw path because the
      // failure happens BEFORE the App-binding check runs.
      resolvedViaAppBinding: false,
      appBindingTier: null,
    })
  })
})
