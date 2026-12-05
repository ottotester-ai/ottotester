/**
 * /api/slack/oauth/callback — OAuth callback handler.
 *
 * Mocks the auth middleware + the Slack infrastructure module at the
 * boundary so the real signed-state primitive (`oauthState.ts`)
 * exercises its CSRF gate end to end. The exchange + persistence
 * paths are mocked to keep the test offline.
 */
import express, { type Request, type Response, type NextFunction, type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string } }).user = { id: 'u-1' }
    next()
  },
}))

vi.mock('@server/infrastructure/slack/slackClient.js', () => ({
  exchangeOAuthCode: vi.fn(),
}))

// The caller's role in ws-1, as the role lookup resolves it: admin unless a
// test says otherwise. The permission check itself is the real matrix.
const member = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'tester' | 'reviewer' | undefined }))
vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: async () => [{ _id: 'org-1', role: 'member' }],
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: async () => [{ _id: 'ws-1', orgId: 'org-1' }],
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: async () => (member.role ? { 'ws-1': member.role } : {}),
}))

vi.mock('@server/domain/slack/installs/index.js', () => ({
  upsertByWorkspaceAndTeam: vi.fn(),
}))

vi.mock('@server/infrastructure/audit/index.js', () => ({
  auditedAction: async <T>(_ctx: unknown, fn: () => Promise<T>) => fn(),
  AUDIT_ACTIONS: {
    slack: {
      installed: 'slack.installed',
      disconnected: 'slack.disconnected',
      channel_added: 'slack.channel_added',
      channel_removed: 'slack.channel_removed',
      test_message_sent: 'slack.test_message_sent',
    },
  },
  AUDIT_TARGET_TYPES: {
    slack_install: 'slack_install',
    slack_integration: 'slack_integration',
  },
}))

const slackClient = await import('@server/infrastructure/slack/slackClient.js')
const slackInstalls = await import('@server/domain/slack/installs/index.js')
const { signSlackOAuthState } = await import('@server/infrastructure/slack/oauthState.js')
const router = (await import('@server/routes/slackOAuth.js')).default

const ENV_KEYS = [
  'SLACK_CLIENT_ID',
  'SLACK_CLIENT_SECRET',
  'SLACK_REDIRECT_URI',
  'BETTER_AUTH_SECRET',
  'FRONTEND_URL',
] as const

let server: ReturnType<typeof createServer> | null = null
let base = ''
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  vi.clearAllMocks()
  member.role = 'admin'

  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  process.env.SLACK_CLIENT_ID = 'test-client-id'
  process.env.SLACK_CLIENT_SECRET = 'test-client-secret'
  process.env.SLACK_REDIRECT_URI = 'http://localhost:9999/api/slack/oauth/callback'
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-bytes-base64'
  process.env.FRONTEND_URL = 'http://localhost:9999'

  const app: Express = express()
  app.use('/api/slack/oauth', router)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/slack/oauth`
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

function disableSlack() {
  delete process.env.SLACK_CLIENT_ID
  delete process.env.SLACK_CLIENT_SECRET
  delete process.env.SLACK_REDIRECT_URI
}

describe('GET /callback', () => {
  // Every failure branch redirects with a coded status the
  // frontend surfaces as a contextual toast — never a plain-text
  // 4xx/5xx. Each test asserts both the redirect URL shape and the
  // embedded slackError code.
  it('redirects with error-not-configured when Slack is not configured', async () => {
    disableSlack()
    const validState = signSlackOAuthState('ws-1', 'u-1')
    const res = await fetch(
      `${base}/callback?state=${validState}&code=y`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    // Peek recovers ws-1 from the unverified body for a workspace-scoped redirect.
    // Slack OAuth callbacks land on the consolidated
    // Integrations tab (was: the standalone Notifications tab).
    expect(loc).toContain('/workspaces/ws-1/settings/workspace/integrations')
    expect(loc).toContain('slackError=error-not-configured')
  })

  it('redirects to the fallback landing on a forged / unsigned state with no peekable workspaceId', async () => {
    const res = await fetch(`${base}/callback?state=ws-1&code=y`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/integrations-error?code=error-expired-state')
    expect(slackInstalls.upsertByWorkspaceAndTeam).not.toHaveBeenCalled()
  })

  it('redirects with error-expired-state on a tampered state token', async () => {
    const valid = signSlackOAuthState('ws-1', 'u-1')
    const tampered = valid.slice(0, -4) + 'AAAA'
    const res = await fetch(`${base}/callback?state=${tampered}&code=y`, { redirect: 'manual' })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    // Body still peeks → workspace-scoped redirect with the coded status.
    expect(loc).toContain('/workspaces/ws-1/settings/workspace/integrations')
    expect(loc).toContain('slackError=error-expired-state')
    expect(slackInstalls.upsertByWorkspaceAndTeam).not.toHaveBeenCalled()
  })

  it('redirects with error-expired-state and recovers the workspace from an expired token', async () => {
    const valid = signSlackOAuthState('ws-1', 'u-1')
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 11 * 60 * 1000)
    try {
      const res = await fetch(`${base}/callback?state=${valid}&code=y`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      const loc = res.headers.get('location') ?? ''
      expect(loc).toContain('/workspaces/ws-1/settings/workspace/integrations')
      expect(loc).toContain('slackError=error-expired-state')
    } finally {
      vi.useRealTimers()
    }
  })

  it('redirects with error-user-mismatch when the state was started by a different user', async () => {
    const otherUserState = signSlackOAuthState('ws-1', 'u-2')
    const res = await fetch(`${base}/callback?state=${otherUserState}&code=y`, {
      redirect: 'manual',
    })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings/workspace/integrations')
    expect(loc).toContain('slackError=error-user-mismatch')
  })

  it('redirects to the empty-state landing with a cancel marker on Slack Cancel', async () => {
    const validState = signSlackOAuthState('ws-1', 'u-1')
    const res = await fetch(
      `${base}/callback?state=${validState}&error=access_denied`,
      { redirect: 'manual' },
    )
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings/workspace/integrations')
    expect(loc).toContain('slackCancelled=1')
    expect(slackInstalls.upsertByWorkspaceAndTeam).not.toHaveBeenCalled()
  })

  it("surfaces Slack's error_description verbatim through the redirect", async () => {
    const validState = signSlackOAuthState('ws-1', 'u-1')
    const exchangeError = Object.assign(new Error('slack rejected'), {
      data: { error: 'invalid_code', error_description: 'The authorization code is invalid' },
    })
    vi.mocked(slackClient.exchangeOAuthCode).mockRejectedValueOnce(exchangeError)
    const res = await fetch(`${base}/callback?state=${validState}&code=bad`, {
      redirect: 'manual',
    })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('slackError=invalid_code')
    expect(loc).toContain('slackErrorDescription=')
    // URLSearchParams encodes spaces as `+`; parse back to verify
    // the description survives the round-trip verbatim.
    const url = new URL(loc)
    expect(url.searchParams.get('slackErrorDescription')).toBe(
      'The authorization code is invalid',
    )
  })

  for (const role of ['tester', 'reviewer', undefined] as const) {
    it(`saves nothing when the person is ${role ? `a ${role}` : 'no longer in the workspace'} by the time Slack sends them back`, async () => {
      member.role = role
      const validState = signSlackOAuthState('ws-1', 'u-1')
      const res = await fetch(`${base}/callback?state=${validState}&code=good`, { redirect: 'manual' })
      expect(res.status).toBe(302)
      const loc = new URL(res.headers.get('location') ?? '')
      expect(loc.pathname).toBe('/workspaces/ws-1/settings/workspace/integrations')
      expect(loc.searchParams.get('slackError')).toBe('error-missing-permission')
      expect(slackClient.exchangeOAuthCode).not.toHaveBeenCalled()
      expect(slackInstalls.upsertByWorkspaceAndTeam).not.toHaveBeenCalled()
    })
  }

  it('persists the install via upsert and redirects to the channel picker on success', async () => {
    const validState = signSlackOAuthState('ws-1', 'u-1')
    vi.mocked(slackClient.exchangeOAuthCode).mockResolvedValueOnce({
      accessToken: 'xoxb-test-token',
      teamId: 'T123',
      teamName: 'Acme Corp',
      teamDomain: 'acme-corp',
      scope: 'chat:write,channels:read',
      botUserId: 'U-BOT',
    })
    vi.mocked(slackInstalls.upsertByWorkspaceAndTeam).mockResolvedValueOnce({
      _id: 'install-1',
      workspaceId: 'ws-1',
      slackTeamId: 'T123',
      slackTeamName: 'Acme Corp',
      botToken: 'enc:v1:...',
      botUserId: 'U-BOT',
      scopes: ['chat:write', 'channels:read'],
      installedBy: 'u-1',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never)

    const res = await fetch(`${base}/callback?state=${validState}&code=good`, {
      redirect: 'manual',
    })
    expect(res.status).toBe(302)
    const loc = res.headers.get('location') ?? ''
    expect(loc).toContain('/workspaces/ws-1/settings/workspace/notifications/slack/channels')
    expect(loc).toContain('install=install-1')
    expect(slackInstalls.upsertByWorkspaceAndTeam).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        slackTeamId: 'T123',
        slackTeamName: 'Acme Corp',
        botToken: 'xoxb-test-token',
        botUserId: 'U-BOT',
        installedBy: 'u-1',
      }),
    )
  })
})
