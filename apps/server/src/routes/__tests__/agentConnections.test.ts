/**
 * The approve screen's two calls (ADR 0042). The OAuth provider, Better
 * Auth's short-lived store and the workspace lookups are stand-ins, so
 * these pin what the route decides: who may approve, which workspace picks
 * are accepted, and what is saved for the token step.
 */
import express, { type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  signedInWithToken: false,
  validSignature: true,
  consentCalls: [] as Array<{ accept: boolean; oauth_query: string }>,
  consentCookies: [] as Array<string | undefined>,
  consentRefuses: false,
  saved: [] as Array<{ identifier: string; value: string; expiresAt: Date }>,
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'user-1', email: 'casey@example.com' } as never
    if (state.signedInWithToken) req._apiKeyId = 'key-1'
    next()
  },
}))

vi.mock('@better-auth/oauth-provider', () => ({
  verifyOAuthQueryParams: async () => state.validSignature,
}))

vi.mock('@server/infrastructure/auth/betterAuth.js', () => ({
  getAuth: () => ({
    $context: Promise.resolve({
      secret: 'test-secret',
      internalAdapter: {
        createVerificationValue: async (v: { identifier: string; value: string; expiresAt: Date }) => {
          state.saved.push(v)
          return v
        },
      },
    }),
  }),
}))

vi.mock('@server/domain/orgs/orgRepository.js', () => ({
  listOrgsForUser: async () => [{ _id: 'org-1', name: 'Org', role: 'owner' }],
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({
  listWorkspacesInOrgs: async () => [
    { _id: 'ws-payments', orgId: 'org-1', name: 'Payments' },
    { _id: 'ws-storefront', orgId: 'org-1', name: 'Storefront' },
    { _id: 'ws-closed', orgId: 'org-1', name: 'Closed' },
  ],
}))
vi.mock('@server/application/access/index.js', () => ({
  resolveWorkspaceRolesForUser: async () => ({ 'ws-payments': 'admin', 'ws-storefront': 'tester' }),
}))

const router = (await import('@server/routes/agentConnections.js')).default
const { picksIdentifier } = await import('@server/infrastructure/auth/agentConnections.js')

const QUERY = new URLSearchParams({
  client_id: 'client-1',
  redirect_uri: 'http://127.0.0.1:53682/callback',
  response_type: 'code',
  state: 's',
  sig: 'signed',
}).toString()

let base = ''
let close: () => Promise<void> = async () => {}

beforeEach(async () => {
  state.signedInWithToken = false
  state.validSignature = true
  state.consentCalls = []
  state.consentCookies = []
  state.consentRefuses = false
  state.saved = []
  const app = express()
  app.use(express.json())
  app.use('/api/agent-connections', router)
  // Stand-ins for the provider's own endpoints, which the route calls over
  // HTTP on this same server, as a browser would.
  app.get('/api/auth/oauth2/public-client', (_req, res) => {
    res.json({ client_name: 'Claude Code' })
  })
  app.post('/api/auth/oauth2/consent', (req, res) => {
    state.consentCalls.push(req.body)
    state.consentCookies.push(req.headers.cookie)
    if (state.consentRefuses) return res.status(401).json({ error: 'invalid_request' })
    res.json({
      redirect: true,
      url: req.body.accept
        ? 'http://127.0.0.1:53682/callback?code=the-code&state=s'
        : 'http://127.0.0.1:53682/callback?error=access_denied&state=s',
    })
  })
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent-connections`
  close = () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
})

afterEach(async () => {
  await close()
})

const decide = (body: unknown) =>
  fetch(`${base}/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'better-auth.session_token=browser' },
    body: JSON.stringify(body),
  })

describe('GET /request', () => {
  it("shows the agent's name and its return address without query values", async () => {
    const res = await fetch(`${base}/request?query=${encodeURIComponent(QUERY)}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ agentName: 'Claude Code', returnAddress: 'http://127.0.0.1:53682/callback' })
  })

  it('refuses a request the server did not sign', async () => {
    state.validSignature = false
    const res = await fetch(`${base}/request?query=${encodeURIComponent(QUERY)}`)
    expect(res.status).toBe(400)
  })

  it('refuses a return address that is neither on the computer nor https', async () => {
    const q = new URLSearchParams({ client_id: 'c', redirect_uri: 'http://evil.example.com/cb', sig: 's' }).toString()
    const res = await fetch(`${base}/request?query=${encodeURIComponent(q)}`)
    expect(res.status).toBe(400)
  })
})

describe('POST /decision', () => {
  it('refuses a request signed in with a token, so no token can approve an agent', async () => {
    state.signedInWithToken = true
    const res = await decide({ query: QUERY, allow: true, workspaces: 'all' })
    expect(res.status).toBe(403)
    expect(state.consentCalls).toHaveLength(0)
  })

  it('saves no limit for All of my workspaces', async () => {
    const res = await decide({ query: QUERY, allow: true, workspaces: 'all' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      redirectUrl: 'http://127.0.0.1:53682/callback?code=the-code&state=s',
      agentName: 'Claude Code',
      workspaceNames: null,
    })
    expect(state.consentCalls).toEqual([{ accept: true, oauth_query: QUERY }])
    // Passed on with the person's own sign-in, as their browser would.
    expect(state.consentCookies).toEqual(['better-auth.session_token=browser'])
    expect(state.saved).toHaveLength(1)
    expect(state.saved[0].identifier).toBe(picksIdentifier('the-code'))
    expect(JSON.parse(state.saved[0].value)).toEqual({
      userId: 'user-1',
      clientId: 'client-1',
      agentName: 'Claude Code',
      returnAddress: 'http://127.0.0.1:53682/callback',
      workspaceIds: [],
    })
  })

  it('saves the picked workspaces, tied to this one sign-in', async () => {
    const res = await decide({ query: QUERY, allow: true, workspaces: ['ws-payments'] })
    expect(res.status).toBe(200)
    expect((await res.json()).workspaceNames).toEqual(['Payments'])
    expect(JSON.parse(state.saved[0].value).workspaceIds).toEqual(['ws-payments'])
  })

  it.each([
    ['nothing ticked', []],
    ['a workspace they cannot open', ['ws-closed']],
    ['an unknown workspace', ['ws-elsewhere']],
    ['no choice at all', undefined],
  ])('refuses %s, and makes nothing', async (_label, workspaces) => {
    const res = await decide({ query: QUERY, allow: true, workspaces })
    expect(res.status).toBe(400)
    expect(state.consentCalls).toHaveLength(0)
    expect(state.saved).toHaveLength(0)
  })

  it('refuses, and saves nothing, when the provider refuses the decision', async () => {
    state.consentRefuses = true
    const res = await decide({ query: QUERY, allow: true, workspaces: 'all' })
    expect(res.status).toBe(400)
    expect(state.saved).toHaveLength(0)
  })

  it('passes Cancel on and saves nothing', async () => {
    const res = await decide({ query: QUERY, allow: false, workspaces: 'all' })
    expect(res.status).toBe(200)
    expect((await res.json()).redirectUrl).toContain('error=access_denied')
    expect(state.consentCalls).toEqual([{ accept: false, oauth_query: QUERY }])
    expect(state.saved).toHaveLength(0)
  })
})
