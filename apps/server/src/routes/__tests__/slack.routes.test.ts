/**
 * /api/workspaces/:wid/slack/* — Slack notifications routes.
 *
 * Mocks the auth middleware (passthrough w/ injected user + org +
 * workspace), the slackClient at the infrastructure boundary, both
 * repository modules, and the plan-feature gate. Asserts:
 *
 *   - state token returned by /oauth/initiate verifies via the real
 *     primitive (so the CSRF gate is genuinely exercised end-to-end
 *     when combined with the /callback test in slackOAuth.test.ts)
 *   - the plan-feature gate fires on initiate / create / test-message
 *   - the channel-list endpoint filters out private channels where
 *     `is_member: false`
 *   - the test-message route calls `chat.postMessage` with a non-
 *     empty `blocks` array
 *   - bot tokens are never returned via the list endpoint (defensive
 *     projection check)
 *   - every role may read, and only a workspace admin may change
 *     anything (`chatIntegrations`, through the real permission check)
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PASS_USER = { id: 'u-1' }
const PASS_ORG = { _id: 'org-1' }
const PASS_WS = { _id: 'ws-1', orgId: 'org-1', name: 'QA Engineering' }

// The caller is a workspace member with `member.role` (admin unless a test
// says otherwise). The permission check is the real one, reading the real
// matrix, so a test that sets another role sees the API's own refusal.
const member = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'tester' | 'reviewer' }))

vi.mock('@server/infrastructure/auth/middleware.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/auth/middleware.js')>(
    '@server/infrastructure/auth/middleware.js',
  )
  return {
    requireWorkspaceMember: (req: Request, _res: Response, next: NextFunction) => {
      const r = req as unknown as {
        user: typeof PASS_USER
        org: typeof PASS_ORG
        workspace: typeof PASS_WS
        workspaceId: string
        workspaceRole: typeof member.role
      }
      r.user = PASS_USER
      r.org = PASS_ORG
      r.workspace = PASS_WS
      r.workspaceId = PASS_WS._id
      r.workspaceRole = member.role
      next()
    },
    requireWorkspacePermission: actual.requireWorkspacePermission,
  }
})

vi.mock('@server/infrastructure/slack/slackClient.js', () => ({
  listConversations: vi.fn(),
  postChatMessage: vi.fn(),
  // `postChatMessageWithJoinRetry` is what the test-message route
  // actually calls — it wraps the proactive-join + retry-on-
  // `not_in_channel` choreography. Tests assert against it directly;
  // the lower-level `postChatMessage` mock above stays for any test
  // that still drives the raw post path.
  postChatMessageWithJoinRetry: vi.fn(),
  // `joinChannel` is invoked by the channel-add path (best-effort
  // proactive join at add-time). Mocked here so the unit test doesn't
  // hit the real Slack SDK when exercising the create flow.
  joinChannel: vi.fn(),
}))

vi.mock('@server/domain/slack/installs/index.js', () => ({
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
  deleteWithCascade: vi.fn(),
  decryptSlackBotToken: vi.fn((envelope: string) => `decrypted:${envelope}`),
  redactSlackInstall: vi.fn((doc: Record<string, unknown>) => {
    const { botToken: _bt, ...rest } = doc
    return rest
  }),
}))

vi.mock('@server/domain/slack/channels/index.js', () => ({
  listByWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
  findOneByInstallAndChannel: vi.fn(),
  create: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  recordDelivery: vi.fn(),
  updateEventSubscriptions: vi.fn(),
}))

vi.mock('@server/domain/slack/routingRules/index.js', () => ({
  listForIntegration: vi.fn(),
  findOneByIdInIntegration: vi.fn(),
  createRow: vi.fn(),
  bulkCreate: vi.fn(),
  updateEvents: vi.fn(),
  updateRunTypes: vi.fn(),
  deleteRow: vi.fn(),
  cascadeIntegrationDelete: vi.fn(),
  cascadeApplicationDelete: vi.fn(),
  cascadeVariantArchive: vi.fn(),
  cascadeVariantsHardDelete: vi.fn(),
  cascadeIntegrationsHardDelete: vi.fn(),
  findExactRoute: vi.fn(),
}))
vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: async <T>(_ctx: unknown, fn: () => Promise<T>) => fn(),
  AUDIT_ACTIONS: {
    slack: {
      installed: 'slack.installed',
      disconnected: 'slack.disconnected',
      channel_added: 'slack.channel_added',
      channel_removed: 'slack.channel_removed',
      test_message_sent: 'slack.test_message_sent',
      subscriptions_updated: 'slack.subscriptions_updated',
      routing_row_added: 'slack.routing_row_added',
      routing_rows_added: 'slack.routing_rows_added',
      routing_row_updated: 'slack.routing_row_updated',
      routing_row_removed: 'slack.routing_row_removed',
    },
  },
  AUDIT_TARGET_TYPES: {
    slack_install: 'slack_install',
    slack_integration: 'slack_integration',
    slack_routing_rule: 'slack_routing_rule',
  },
}))

// The route asks the entitlement port, not billing directly.
// The refusal type is the real one, so the route's error handling and the
// status it maps to are exercised rather than stubbed.
// `vi.hoisted` so the factory below always sees an initialized function.
// vitest hoists `vi.mock` above the file's own declarations, so a plain
// `const` declared after it is a time-bomb that happens to work while the
// factory stays lazy.
const requireFeatureMock = vi.hoisted(() => vi.fn())

vi.mock('@server/application/entitlement/index.js', async () => {
  const refusal = await vi.importActual<typeof import('@server/application/entitlement/refusal.js')>(
    '@server/application/entitlement/refusal.js',
  )
  return {
    PlanError: refusal.PlanError,
    entitlement: () => ({ requireFeature: requireFeatureMock }),
  }
})

const slackClient = await import('@server/infrastructure/slack/slackClient.js')
const slackInstallsRepo = await import('@server/domain/slack/installs/index.js')
const slackIntegrationsRepo = await import('@server/domain/slack/channels/index.js')
const slackRoutingRepo = await import('@server/domain/slack/routingRules/index.js')
const { PlanError } = await import('@server/application/entitlement/refusal.js')
const { verifySlackOAuthState } = await import('@server/infrastructure/slack/oauthState.js')
const router = (await import('@server/routes/slack.js')).default

const ENV_KEYS = [
  'SLACK_CLIENT_ID',
  'SLACK_CLIENT_SECRET',
  'SLACK_REDIRECT_URI',
  'BETTER_AUTH_SECRET',
] as const

let server: ReturnType<typeof createServer> | null = null
let base = ''
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  vi.clearAllMocks()
  member.role = 'admin'
  // Re-stub the redactSlackInstall mock that clearAllMocks just wiped
  vi.mocked(slackInstallsRepo.redactSlackInstall).mockImplementation(
    (doc) => {
      const { botToken: _bt, ...rest } = doc as unknown as Record<string, unknown>
      return rest as never
    },
  )
  vi.mocked(slackInstallsRepo.decryptSlackBotToken).mockImplementation(
    (env) => `decrypted:${env}`,
  )
  // Default: plan-feature gate passes
  requireFeatureMock.mockResolvedValue(undefined)
  // Default: routing-rule cascade returns 0 deleted (no-op) so routes
  // that fire it as a side-effect don't choke on an undefined result.
  vi.mocked(slackRoutingRepo.cascadeIntegrationDelete).mockResolvedValue({ deleted: 0 })

  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.SLACK_CLIENT_ID = 'test-client-id'
  process.env.SLACK_CLIENT_SECRET = 'test-client-secret'
  process.env.SLACK_REDIRECT_URI = 'http://localhost:9999/api/slack/oauth/callback'
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret'

  const app: Express = express()
  app.use(express.json())
  app.use('/api/workspaces', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/workspaces/ws-1/slack`
})

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
})

describe('POST /oauth/initiate', () => {
  it('503s when Slack is not configured', async () => {
    delete process.env.SLACK_CLIENT_ID
    const res = await fetch(`${base}/oauth/initiate`, { method: 'POST' })
    expect(res.status).toBe(503)
  })

  it('403s when the org plan does not entitle integration.slack', async () => {
    requireFeatureMock.mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: 'feature not entitled',
        upgradeHint: 'Upgrade plan',
      }),
    )
    const res = await fetch(`${base}/oauth/initiate`, { method: 'POST' })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('plan-feature-not-entitled')
  })

  it('returns a Slack authorize URL carrying a signed, verifiable state token', async () => {
    const res = await fetch(`${base}/oauth/initiate`, { method: 'POST' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { url: string }
    const url = new URL(body.url)
    expect(url.hostname).toBe('slack.com')
    expect(url.pathname).toBe('/oauth/v2/authorize')
    const state = url.searchParams.get('state') ?? ''
    expect(state).not.toBe('')
    expect(state).not.toBe('ws-1')
    // Round-trip: the state token verifies back to the workspace + user.
    expect(verifySlackOAuthState(state)).toEqual({
      workspaceId: 'ws-1',
      userId: 'u-1',
    })
  })
})

describe('GET /installs', () => {
  it('omits bot tokens from the response shape', async () => {
    vi.mocked(slackInstallsRepo.listByWorkspace).mockResolvedValueOnce([
      {
        _id: 'install-1',
        workspaceId: 'ws-1',
        slackTeamId: 'T1',
        slackTeamName: 'Acme Corp',
        botToken: 'enc:v1:SECRET',
        botUserId: 'U-BOT',
        scopes: ['chat:write'],
        installedBy: 'u-1',
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-01'),
      } as never,
    ])
    const res = await fetch(`${base}/installs`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<Record<string, unknown>>
    expect(body).toHaveLength(1)
    expect(body[0]).not.toHaveProperty('botToken')
    expect(JSON.stringify(body)).not.toContain('SECRET')
  })
})

describe('GET /installs/:installId/channels', () => {
  beforeEach(() => {
    vi.mocked(slackInstallsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'install-1',
      workspaceId: 'ws-1',
      slackTeamId: 'T1',
      slackTeamName: 'Acme Corp',
      botToken: 'enc:v1:x',
      botUserId: 'U-BOT',
      scopes: [],
      installedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('filters out private channels the bot is not a member of', async () => {
    vi.mocked(slackClient.listConversations).mockResolvedValueOnce([
      { id: 'C1', name: 'qa-alerts', is_private: false, is_member: false, num_members: 12 },
      { id: 'C2', name: 'general', is_private: false, is_member: true, num_members: 47 },
      { id: 'C3', name: 'qa-private', is_private: true, is_member: true, num_members: 5 },
      { id: 'C4', name: 'legal-compliance', is_private: true, is_member: false, num_members: 3 },
    ])
    const res = await fetch(`${base}/installs/install-1/channels`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { channels: Array<{ name: string }> }
    const names = body.channels.map((c) => c.name)
    expect(names).toContain('qa-alerts')
    expect(names).toContain('general')
    expect(names).toContain('qa-private')
    expect(names).not.toContain('legal-compliance')
  })
})

describe('POST /integrations/:integrationId/test-message', () => {
  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    vi.mocked(slackInstallsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'install-1',
      workspaceId: 'ws-1',
      slackTeamId: 'T1',
      slackTeamName: 'Acme Corp',
      botToken: 'enc:v1:x',
      botUserId: 'U-BOT',
      scopes: [],
      installedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('403s when integration.slack is not entitled', async () => {
    requireFeatureMock.mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: 'feature not entitled',
      }),
    )
    const res = await fetch(`${base}/integrations/int-1/test-message`, {
      method: 'POST',
    })
    expect(res.status).toBe(403)
    expect(slackClient.postChatMessageWithJoinRetry).not.toHaveBeenCalled()
  })

  it('calls postChatMessageWithJoinRetry with a non-empty blocks array on success', async () => {
    vi.mocked(slackClient.postChatMessageWithJoinRetry).mockResolvedValueOnce({ ts: '12345.67890' })
    const res = await fetch(`${base}/integrations/int-1/test-message`, {
      method: 'POST',
    })
    expect(res.status).toBe(200)
    expect(slackClient.postChatMessageWithJoinRetry).toHaveBeenCalledTimes(1)
    const callArgs = vi.mocked(slackClient.postChatMessageWithJoinRetry).mock.calls[0]
    const callArg = callArgs?.[1]
    expect(callArg?.channelId).toBe('C1')
    expect(Array.isArray(callArg?.blocks)).toBe(true)
    expect(callArg!.blocks.length).toBeGreaterThan(0)
    // The proactive-join opt comes through with the integration's
    // privacy flag — the route must propagate it so the helper knows
    // whether to attempt `conversations.join` at all.
    expect(callArgs?.[2]).toEqual({ channelIsPrivate: false })
    expect(slackIntegrationsRepo.recordDelivery).toHaveBeenCalledWith('int-1', 'success')
  })

  it('records broken status + user-actionable message on not_in_channel failure', async () => {
    const slackErr = Object.assign(new Error('not_in_channel'), {
      data: { error: 'not_in_channel' },
    })
    vi.mocked(slackClient.postChatMessageWithJoinRetry).mockRejectedValueOnce(slackErr)
    const res = await fetch(`${base}/integrations/int-1/test-message`, {
      method: 'POST',
    })
    expect(res.status).toBe(502)
    const body = (await res.json()) as { slackError?: string; userMessage?: string }
    expect(body.slackError).toBe('not_in_channel')
    // The customer-readable remediation string surfaces alongside the
    // raw Slack code — the toast/inline error renders this, not the
    // raw code.
    expect(body.userMessage).toContain('invite @ottotester')
    expect(body.userMessage).toContain('qa-alerts')
    expect(slackIntegrationsRepo.recordDelivery).toHaveBeenCalledWith(
      'int-1',
      'broken',
      'not_in_channel',
    )
  })
})

describe('POST /integrations', () => {
  beforeEach(() => {
    vi.mocked(slackInstallsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'install-1',
      workspaceId: 'ws-1',
      slackTeamId: 'T1',
      slackTeamName: 'Acme Corp',
      botToken: 'enc:v1:x',
      botUserId: 'U-BOT',
      scopes: [],
      installedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('403s when integration.slack is not entitled', async () => {
    requireFeatureMock.mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: 'feature not entitled',
      }),
    )
    const res = await fetch(`${base}/integrations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: 'install-1',
        channelId: 'C1',
        channelName: 'qa-alerts',
        channelIsPrivate: false,
      }),
    })
    expect(res.status).toBe(403)
    expect(slackIntegrationsRepo.create).not.toHaveBeenCalled()
  })

  it('409s when the same channel is added twice under the same install', async () => {
    vi.mocked(slackIntegrationsRepo.findOneByInstallAndChannel).mockResolvedValueOnce({
      _id: 'existing',
    } as never)
    const res = await fetch(`${base}/integrations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: 'install-1',
        channelId: 'C1',
        channelName: 'qa-alerts',
        channelIsPrivate: false,
      }),
    })
    expect(res.status).toBe(409)
  })

  it('creates the integration row on success', async () => {
    vi.mocked(slackIntegrationsRepo.findOneByInstallAndChannel).mockResolvedValueOnce(null)
    vi.mocked(slackIntegrationsRepo.create).mockResolvedValueOnce({
      _id: 'int-new',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    const res = await fetch(`${base}/integrations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: 'install-1',
        channelId: 'C1',
        channelName: 'qa-alerts',
        channelIsPrivate: false,
      }),
    })
    expect(res.status).toBe(201)
    expect(slackIntegrationsRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        slackInstallId: 'install-1',
        channelId: 'C1',
        channelName: 'qa-alerts',
        channelIsPrivate: false,
        addedBy: 'u-1',
      }),
    )
  })
})

describe('GET /events', () => {
  it('returns Slack-eligible events filtered by recipient scope', async () => {
    const res = await fetch(`${base}/events`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      events: Array<{ type: string; defaultOn: boolean; group: string }>
    }
    const types = body.events.map((e) => e.type)
    // Workspace-scoped runs events + the creatorAndTeam-scoped
    // schedule event are eligible.
    expect(types).toContain('run.failed')
    expect(types).toContain('run.regressed')
    expect(types).toContain('run.completed')
    expect(types).toContain('schedule.dispatch_failed')
    // Operator + org + user scoped events must NOT appear.
    expect(types).not.toContain('agent.budget_tripped')
    expect(types).not.toContain('member.invited')
  })

  it('marks high-signal alerts default-on', async () => {
    const res = await fetch(`${base}/events`)
    const body = (await res.json()) as {
      events: Array<{ type: string; defaultOn: boolean }>
    }
    const byType = new Map(body.events.map((e) => [e.type, e.defaultOn]))
    expect(byType.get('run.failed')).toBe(true)
    expect(byType.get('run.regressed')).toBe(true)
    expect(byType.get('schedule.dispatch_failed')).toBe(true)
    // run.completed is noisy — default OFF so the channel doesn't
    // drown in passing-run chatter.
    expect(byType.get('run.completed')).toBe(false)
  })
})

describe('PUT /integrations/:integrationId/subscriptions (deprecated)', () => {
  // The Slice 2 per-channel subscription map was replaced in Slice 2.5
  // by per-(application, variant) routing rules. The legacy endpoint
  // returns 410 with a pointer at the replacement so a stale frontend
  // sees a loud signal instead of a silent no-op.
  it('returns 410 Gone pointing at the routing-rules endpoint', async () => {
    const res = await fetch(`${base}/integrations/int-1/subscriptions`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptions: { 'run.failed': true } }),
    })
    expect(res.status).toBe(410)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('subscriptions-endpoint-gone')
    expect(body.message).toMatch(/routing/i)
  })
})

describe('DELETE /installs/:installId', () => {
  it('cascade-deletes child integration rows', async () => {
    vi.mocked(slackInstallsRepo.findOneByIdInWorkspace).mockResolvedValueOnce({
      _id: 'install-1',
      workspaceId: 'ws-1',
      slackTeamId: 'T1',
      slackTeamName: 'Acme Corp',
      botToken: 'enc:v1:x',
      botUserId: 'U-BOT',
      scopes: [],
      installedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    vi.mocked(slackInstallsRepo.deleteWithCascade).mockResolvedValueOnce({
      deleted: true,
      cascadedIntegrationRows: 2,
      cascadedRoutingRuleRows: 5,
    })
    const res = await fetch(`${base}/installs/install-1`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      cascadedIntegrationRows: number
      cascadedRoutingRuleRows: number
    }
    expect(body.cascadedIntegrationRows).toBe(2)
    expect(body.cascadedRoutingRuleRows).toBe(5)
  })
})

// ── Routing rules (Slice 2.5) ──────────────────────────────────────────

describe('GET /integrations/:integrationId/routing-rules', () => {
  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('404s when the integration id is unknown in this workspace', async () => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValueOnce(null)
    const res = await fetch(`${base}/integrations/missing/routing-rules`)
    expect(res.status).toBe(404)
  })

  it('lists routing rules with events serialized as plain objects and runTypes array present', async () => {
    vi.mocked(slackRoutingRepo.listForIntegration).mockResolvedValueOnce([
      {
        _id: 'rule-1',
        workspaceId: 'ws-1',
        integrationId: 'int-1',
        applicationId: 'app-1',
        variantId: 'v-1',
        runTypes: ['discovery', 'replay'],
        events: { 'run.failed': true, 'run.regressed': false },
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-01'),
      } as never,
    ])
    const res = await fetch(`${base}/integrations/int-1/routing-rules`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      rules: Array<{
        _id: string
        applicationId: string
        variantId: string
        runTypes: string[]
        events: Record<string, boolean>
      }>
    }
    expect(body.rules).toHaveLength(1)
    expect(body.rules[0]?.events).toEqual({
      'run.failed': true,
      'run.regressed': false,
    })
    expect(body.rules[0]?.runTypes).toEqual(['discovery', 'replay'])
  })
})

describe('POST /integrations/:integrationId/routing-rules', () => {
  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('403s when integration.slack is not entitled', async () => {
    requireFeatureMock.mockRejectedValueOnce(
      new PlanError({
        status: 403,
        code: 'plan-feature-not-entitled',
        message: 'feature not entitled',
      }),
    )
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: 'a', variantId: 'v', runTypes: ['discovery'] }),
    })
    expect(res.status).toBe(403)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on single-row create when applicationId is missing', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'v-1', runTypes: ['discovery'] }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on single-row create when variantId is missing', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: 'a-1', runTypes: ['discovery'] }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on single-row create when runTypes is missing — non-empty array is required', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: 'a-1', variantId: 'v-1' }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on single-row create when runTypes is the empty array — non-empty invariant', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        applicationId: 'a-1',
        variantId: 'v-1',
        runTypes: [],
      }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on single-row create when any runTypes entry is not in the enum', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        applicationId: 'a-1',
        variantId: 'v-1',
        runTypes: ['discovery', 'all'],
      }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
  })

  it('400s on bulk-create when any pair has an empty applicationId', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairs: [
          { applicationId: 'a-1', variantId: 'v-1', runTypes: ['discovery'] },
          { applicationId: '', variantId: 'v-2', runTypes: ['discovery'] },
        ],
      }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.bulkCreate).not.toHaveBeenCalled()
  })

  it('400s on bulk-create when any pair has a missing runTypes', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairs: [
          { applicationId: 'a-1', variantId: 'v-1', runTypes: ['discovery'] },
          { applicationId: 'a-1', variantId: 'v-2' },
        ],
      }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.bulkCreate).not.toHaveBeenCalled()
  })

  it('400s on bulk-create when any pair has an empty runTypes array', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairs: [
          { applicationId: 'a-1', variantId: 'v-1', runTypes: [] },
        ],
      }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.bulkCreate).not.toHaveBeenCalled()
  })

  it('creates a row with the default events when events is omitted', async () => {
    vi.mocked(slackRoutingRepo.createRow).mockResolvedValueOnce({
      _id: 'rule-new',
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      runTypes: ['discovery', 'replay'],
      events: {
        'run.failed': true,
        'run.regressed': true,
        'schedule.dispatch_failed': true,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        applicationId: 'a-1',
        variantId: 'v-1',
        runTypes: ['discovery', 'replay'],
      }),
    })
    expect(res.status).toBe(201)
    expect(slackRoutingRepo.createRow).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId: 'a-1',
        variantId: 'v-1',
        runTypes: ['discovery', 'replay'],
        events: expect.objectContaining({
          'run.failed': true,
          'run.regressed': true,
          'schedule.dispatch_failed': true,
        }),
      }),
    )
  })

  it('409s when the (channel, app, variant) is already present — unique-index returned to 3-tuple', async () => {
    vi.mocked(slackRoutingRepo.createRow).mockRejectedValueOnce(
      Object.assign(new Error('E11000 duplicate key'), { code: 11000 }),
    )
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        applicationId: 'a-1',
        variantId: 'v-1',
        runTypes: ['discovery'],
      }),
    })
    expect(res.status).toBe(409)
  })

  it('bulk-creates and surfaces skipped pairs', async () => {
    vi.mocked(slackRoutingRepo.bulkCreate).mockResolvedValueOnce({
      created: [
        {
          _id: 'rule-1',
          workspaceId: 'ws-1',
          integrationId: 'int-1',
          applicationId: 'a-1',
          variantId: 'v-1',
          runTypes: ['discovery'],
          events: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never,
      ],
      skipped: [
        { applicationId: 'a-1', variantId: 'v-2' },
      ],
    })
    const res = await fetch(`${base}/integrations/int-1/routing-rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairs: [
          { applicationId: 'a-1', variantId: 'v-1', runTypes: ['discovery'] },
          { applicationId: 'a-1', variantId: 'v-2', runTypes: ['discovery'] },
        ],
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as {
      created: Array<unknown>
      skipped: Array<unknown>
    }
    expect(body.created).toHaveLength(1)
    expect(body.skipped).toHaveLength(1)
  })
})

describe('PUT /integrations/:integrationId/routing-rules/:ruleId', () => {
  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    vi.mocked(slackRoutingRepo.findOneByIdInIntegration).mockResolvedValue({
      _id: 'rule-1',
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      runTypes: ['discovery'],
      events: { 'run.failed': true },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('400s when an event key is not Slack-eligible', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: { 'member.invited': true } }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.updateEvents).not.toHaveBeenCalled()
  })

  it('404s when the rule id is unknown on this channel', async () => {
    vi.mocked(slackRoutingRepo.findOneByIdInIntegration).mockResolvedValueOnce(null)
    const res = await fetch(`${base}/integrations/int-1/routing-rules/missing`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: { 'run.failed': true } }),
    })
    expect(res.status).toBe(404)
  })

  it('persists the events Map on the happy path', async () => {
    vi.mocked(slackRoutingRepo.updateEvents).mockResolvedValueOnce(true)
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        events: { 'run.failed': true, 'run.regressed': false },
      }),
    })
    expect(res.status).toBe(200)
    expect(slackRoutingRepo.updateEvents).toHaveBeenCalledWith(
      'ws-1',
      'int-1',
      'rule-1',
      { 'run.failed': true, 'run.regressed': false },
    )
  })

  it('persists a runTypes update — the matrix row’s inline Gen/Replay checkboxes use this path', async () => {
    vi.mocked(slackRoutingRepo.updateRunTypes).mockResolvedValueOnce(true)
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        runTypes: ['discovery', 'replay'],
      }),
    })
    expect(res.status).toBe(200)
    expect(slackRoutingRepo.updateRunTypes).toHaveBeenCalledWith(
      'ws-1',
      'int-1',
      'rule-1',
      ['discovery', 'replay'],
    )
  })

  it('400s when runTypes is an empty array on PUT', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runTypes: [] }),
    })
    expect(res.status).toBe(400)
    expect(slackRoutingRepo.updateRunTypes).not.toHaveBeenCalled()
  })

  it('400s when neither events nor runTypes is in the PUT body', async () => {
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
})

describe('DELETE /integrations/:integrationId/routing-rules/:ruleId', () => {
  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
      channelIsPrivate: false,

      addedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
  })

  it('404s when the rule id is unknown', async () => {
    vi.mocked(slackRoutingRepo.findOneByIdInIntegration).mockResolvedValueOnce(null)
    const res = await fetch(`${base}/integrations/int-1/routing-rules/missing`, {
      method: 'DELETE',
    })
    expect(res.status).toBe(404)
  })

  it('removes the row on the happy path', async () => {
    vi.mocked(slackRoutingRepo.findOneByIdInIntegration).mockResolvedValueOnce({
      _id: 'rule-1',
      workspaceId: 'ws-1',
      integrationId: 'int-1',
      applicationId: 'a-1',
      variantId: 'v-1',
      runTypes: ['replay'],
      events: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)
    vi.mocked(slackRoutingRepo.deleteRow).mockResolvedValueOnce(true)
    const res = await fetch(`${base}/integrations/int-1/routing-rules/rule-1`, {
      method: 'DELETE',
    })
    expect(res.status).toBe(200)
    expect(slackRoutingRepo.deleteRow).toHaveBeenCalledWith(
      'ws-1',
      'int-1',
      'rule-1',
    )
  })
})

// Who may change the workspace's Slack setup: every role reads, only a
// workspace admin changes anything. The roles go through the real
// `requireWorkspacePermission` (see the middleware mock above).
describe('chatIntegrations permission', () => {
  const WRITES: Array<[string, string]> = [
    ['POST', '/oauth/initiate'],
    ['DELETE', '/installs/install-1'],
    ['POST', '/integrations'],
    ['DELETE', '/integrations/int-1'],
    ['POST', '/integrations/int-1/test-message'],
    ['PUT', '/integrations/int-1/subscriptions'],
    ['POST', '/integrations/int-1/routing-rules'],
    ['PUT', '/integrations/int-1/routing-rules/rule-1'],
    ['DELETE', '/integrations/int-1/routing-rules/rule-1'],
  ]
  const READS: Array<[string, string]> = [
    ['GET', '/installs'],
    ['GET', '/installs/install-1/channels'],
    ['GET', '/integrations'],
    ['GET', '/events'],
    ['GET', '/integrations/int-1/routing-rules'],
  ]
  const call = (method: string, path: string) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify({}),
    })

  beforeEach(() => {
    vi.mocked(slackIntegrationsRepo.listByWorkspace).mockResolvedValue([])
    vi.mocked(slackIntegrationsRepo.findOneByIdInWorkspace).mockResolvedValue({
      _id: 'int-1',
      workspaceId: 'ws-1',
      slackInstallId: 'install-1',
      channelId: 'C1',
      channelName: 'qa-alerts',
    } as never)
    vi.mocked(slackRoutingRepo.listForIntegration).mockResolvedValue([])
    vi.mocked(slackInstallsRepo.listByWorkspace).mockResolvedValue([])
  })

  for (const role of ['reviewer', 'tester'] as const) {
    it(`refuses every change for a ${role}, and changes nothing`, async () => {
      member.role = role
      for (const [method, path] of WRITES) {
        const res = await call(method, path)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe(
          `Workspace role '${role}' cannot perform 'chatIntegrations.write'`,
        )
      }
      expect(slackIntegrationsRepo.create).not.toHaveBeenCalled()
      expect(slackIntegrationsRepo.deleteOneByIdInWorkspace).not.toHaveBeenCalled()
      expect(slackInstallsRepo.deleteWithCascade).not.toHaveBeenCalled()
      expect(slackRoutingRepo.createRow).not.toHaveBeenCalled()
      expect(slackRoutingRepo.updateEvents).not.toHaveBeenCalled()
      expect(slackRoutingRepo.updateRunTypes).not.toHaveBeenCalled()
      expect(slackRoutingRepo.deleteRow).not.toHaveBeenCalled()
      expect(slackClient.postChatMessageWithJoinRetry).not.toHaveBeenCalled()
    })

    it(`lets a ${role} read`, async () => {
      member.role = role
      for (const [method, path] of READS) {
        const res = await call(method, path)
        expect(res.status, `${method} ${path}`).not.toBe(403)
      }
      expect((await call('GET', '/integrations')).status).toBe(200)
      expect((await call('GET', '/integrations/int-1/routing-rules')).status).toBe(200)
    })
  }

  it('lets an admin through to every change', async () => {
    for (const [method, path] of WRITES) {
      const res = await call(method, path)
      expect(res.status, `${method} ${path}`).not.toBe(403)
    }
  })
})
