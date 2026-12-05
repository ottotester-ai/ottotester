/**
 * A coding agent's whole browser sign-in, against the real provider
 * (ADR 0042): it registers itself, the person signs in and approves it on
 * the approve screen's route, and the token step hands it a personal access
 * token, never the provider's own.
 *
 * Unit tests pin each piece with stand-ins. This drives the real
 * `oauthProvider`, the real `codingAgents` hooks and the real approve route
 * together, because the pieces only work if the provider's redirects,
 * signatures and token rows are what they expect. Same shape as
 * `oauthIdTokenClaims.integration.test.ts`.
 *
 * Real `createBetterAuth()`, real Mongo, a real listening server. Mongo
 * (dev port 27018) must be up; skipped otherwise.
 */
import { createHash, randomBytes } from 'node:crypto'
import express from 'express'
import type { Server } from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import { requireBrowserSessionForAuthAdmin } from '@server/infrastructure/auth/middleware.js'

const TEST_DB = 'ottotester-agent-sign-in-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const FRONTEND = 'http://localhost:8090'
const RESOURCE = `${FRONTEND}/mcp`
const RETURN_TO = 'http://127.0.0.1:53682/callback'
const EMAIL = 'robin.agent@example.com'
const PASSWORD = 'a-long-enough-password-9'

const ENV_KEYS = [
  'ACCOUNT_SCOPE',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
  'FRONTEND_URL',
  'HIBP_SCREENING_ENABLED',
  'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
  'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
  'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
] as const
const originalEnv: Record<string, string | undefined> = {}

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const mongoReachable = await probeMongo()
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[agentSignIn.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

let server: Server
let baseURL = ''
let auth: ReturnType<typeof createBetterAuth>
let cookie = ''

const base64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'y').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = FRONTEND
  process.env.FRONTEND_URL = FRONTEND
  process.env.HIBP_SCREENING_ENABLED = 'false'
  // A self-hosted install: no handoff, so the issuer is its own address.
  process.env.ACCOUNT_SCOPE = 'install'
  delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID
  delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET
  delete process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI

  await mongoose.connection.db!.dropDatabase()
  auth = createBetterAuth()
  // The approve route and the sign-in middleware read the shared instance,
  // as they do once the server has started.
  setAuthSingleton(auth)
  const agentConnectionsRouter = (await import('@server/routes/agentConnections.js')).default

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.use('/api/agent-connections', agentConnectionsRouter)
  // As index.ts mounts it: tokens can't manage tokens or reach admin actions.
  app.use(['/api/auth/api-key', '/api/auth/admin'], requireBrowserSessionForAuthAdmin)
  app.all('/api/auth/*splat', toNodeHandler(auth))
  server = await new Promise<Server>(resolve => {
    const s = app.listen(0, () => resolve(s))
  })
  baseURL = `http://localhost:${(server.address() as { port: number }).port}`

  const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: FRONTEND },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, name: 'Robin Agent' }),
  })
  cookie = signup.headers.get('set-cookie')!.split(';')[0]
})

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

/** What Claude Code 2.1.317 sends when it registers, captured from a real
 * `claude mcp login`. Only the port of the return address changes from
 * run to run. */
const CLAUDE_CODE_RETURN_TO = 'http://localhost:40350/callback'
const CLAUDE_CODE_REGISTRATION = {
  client_name: 'Claude Code (ottotester)',
  redirect_uris: [CLAUDE_CODE_RETURN_TO],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  application_type: 'native',
}

/** A registered agent: its client id and where its sign-in returns. */
interface Agent {
  clientId: string
  returnTo: string
}

async function register(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseURL}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: FRONTEND },
    body: JSON.stringify(body),
  })
}

async function registerAgent(): Promise<Agent> {
  const registered = await register({
    client_name: 'Claude Code',
    redirect_uris: [RETURN_TO],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
  })
  expect(registered.status).toBe(201)
  return { clientId: ((await registered.json()) as { client_id: string }).client_id, returnTo: RETURN_TO }
}

/** Starts a sign-in the way the agent does. Returns where the provider
 * sends the browser, and the secret the agent keeps for the token step. */
async function authorize(
  agent: Agent,
  options: { session?: string | null; prompt?: string } = {},
): Promise<{ to: string; verifier: string }> {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: agent.clientId,
    redirect_uri: agent.returnTo,
    scope: 'profile',
    state: 'the-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  })
  if (options.prompt) params.set('prompt', options.prompt)
  const session = options.session === undefined ? cookie : options.session
  const res = await fetch(`${baseURL}/api/auth/oauth2/authorize?${params}`, {
    headers: session ? { cookie: session } : {},
  })
  expect(res.status).toBe(200)
  return { to: ((await res.json()) as { url?: string }).url ?? '', verifier }
}

/** The signed request the approve screen receives, after checking that the
 * browser was sent there. */
function approveScreenQuery(to: string): string {
  expect(to.startsWith(`${FRONTEND}/oauth/consent?`), `not sent to the approve screen: ${to}`).toBe(true)
  return to.slice(to.indexOf('?') + 1)
}

/** Registers an agent and takes it to the approve screen. Returns what the
 * approve screen receives, plus what the agent keeps for the token step. */
async function startSignIn(): Promise<{ clientId: string; query: string; verifier: string }> {
  const agent = await registerAgent()
  const { to, verifier } = await authorize(agent)
  // An agent is not trusted to skip approval: the person is sent to the
  // approve screen, with the signed request in its query.
  return { clientId: agent.clientId, query: approveScreenQuery(to), verifier }
}

/** Selects Allow on the approve screen. Returns the code sent back to the
 * agent, after checking the browser goes to the agent, not back to the
 * approve screen. */
async function allow(query: string, agent: Agent, session = cookie): Promise<string> {
  const decided = await fetch(`${baseURL}/api/agent-connections/decision`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: session },
    body: JSON.stringify({ query, allow: true, workspaces: 'all' }),
  })
  expect(decided.status).toBe(200)
  const { redirectUrl } = (await decided.json()) as { redirectUrl: string }
  expect(redirectUrl.startsWith(`${agent.returnTo}?`), `not sent back to the agent: ${redirectUrl}`).toBe(true)
  const code = new URL(redirectUrl).searchParams.get('code')
  expect(code, `no code in ${redirectUrl}`).toBeTruthy()
  return code!
}

async function exchange(code: string, clientId: string, verifier: string, returnTo = RETURN_TO) {
  return fetch(`${baseURL}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: returnTo,
      code_verifier: verifier,
      client_id: clientId,
      resource: RESOURCE,
    }).toString(),
  })
}

/** A whole sign-in from the approve screen on: Allow, then the token step.
 * Returns the agent's token. */
async function allowAndConnect(agent: Agent, to: string, verifier: string, session = cookie): Promise<string> {
  const code = await allow(approveScreenQuery(to), agent, session)
  const token = await exchange(code, agent.clientId, verifier, agent.returnTo)
  expect(token.status).toBe(200)
  const body = (await token.json()) as Record<string, unknown>
  expect(String(body.access_token).startsWith('otto_pat_')).toBe(true)
  expect(body.refresh_token).toBeUndefined()
  return String(body.access_token)
}

/** How many approvals the provider holds for this agent. */
async function savedApprovals(clientId: string): Promise<number> {
  const ctx = await auth.$context
  return ctx.adapter.count({ model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }] })
}

/** Approves through the provider directly, skipping the approve route, so
 * the provider saves its Allow and no workspace choice is saved. What an
 * Allow made before every sign-in showed the approve screen left behind.
 * Returns the code the provider sent back. */
async function approveThroughProviderOnly(query: string): Promise<string> {
  const consentRes = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', cookie, origin: FRONTEND },
    body: JSON.stringify({ accept: true, oauth_query: query }),
  })
  expect(consentRes.status).toBe(200)
  return new URL(((await consentRes.json()) as { url: string }).url).searchParams.get('code')!
}

async function agentTokenCount(clientId: string): Promise<number> {
  const keys = await mongoose.connection.collection('apikeys').find({}).toArray()
  return keys.filter(k => {
    const meta = typeof k.metadata === 'string' ? JSON.parse(k.metadata) : k.metadata
    return meta?.clientId === clientId
  }).length
}

describe.skipIf(!mongoReachable)('a coding agent signing in through the browser', () => {
  it('ends with a personal access token, and the provider keeps no token of its own', async () => {
    const { clientId, query, verifier } = await startSignIn()

    const shown = await fetch(`${baseURL}/api/agent-connections/request?query=${encodeURIComponent(query)}`, {
      headers: { cookie },
    })
    expect(shown.status).toBe(200)
    expect(await shown.json()).toEqual({ agentName: 'Claude Code', returnAddress: RETURN_TO })

    const decided = await fetch(`${baseURL}/api/agent-connections/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ query, allow: true, workspaces: 'all' }),
    })
    expect(decided.status).toBe(200)
    const { redirectUrl } = (await decided.json()) as { redirectUrl: string }
    const code = new URL(redirectUrl).searchParams.get('code')
    expect(code, `no code in ${redirectUrl}`).toBeTruthy()

    const token = await exchange(code!, clientId, verifier)
    expect(token.status).toBe(200)
    const body = (await token.json()) as Record<string, unknown>
    expect(String(body.access_token).startsWith('otto_pat_')).toBe(true)
    expect(body.token_type).toBe('Bearer')
    expect(body.refresh_token).toBeUndefined()
    expect(body.id_token).toBeUndefined()
    expect(Number(body.expires_in)).toBeGreaterThan(89 * 24 * 60 * 60)

    const ctx = await auth.$context
    expect(await ctx.adapter.count({ model: 'oauthAccessToken' })).toBe(0)
    const keys = await mongoose.connection.collection('apikeys').find({}).toArray()
    expect(keys).toHaveLength(1)
    const meta = typeof keys[0].metadata === 'string' ? JSON.parse(keys[0].metadata) : keys[0].metadata
    expect(meta).toMatchObject({ source: 'coding-agent', agentName: 'Claude Code', clientId, workspaceIds: [] })

    // The same code a second time gets nothing.
    const again = await exchange(code!, clientId, verifier)
    expect(again.status).toBeGreaterThanOrEqual(400)

    // The agent's token can't lift its own limits or mint a token without
    // them: token management takes a browser session.
    const agentToken = String(body.access_token)
    const asAgent = { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json', origin: FRONTEND }
    const minted = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: asAgent,
      body: JSON.stringify({ name: 'unlimited', metadata: {} }),
    })
    expect(minted.status).toBe(403)
    const rewritten = await fetch(`${baseURL}/api/auth/api-key/update`, {
      method: 'POST',
      headers: asAgent,
      body: JSON.stringify({ keyId: String(keys[0]._id), metadata: {} }),
    })
    expect(rewritten.status).toBe(403)
    expect(await mongoose.connection.collection('apikeys').countDocuments()).toBe(1)
    const still = await mongoose.connection.collection('apikeys').findOne({})
    const stillMeta = typeof still!.metadata === 'string' ? JSON.parse(still!.metadata) : still!.metadata
    expect(stillMeta.source).toBe('coding-agent')
  })

  it('makes nothing when the person selects Cancel', async () => {
    await mongoose.connection.collection('apikeys').deleteMany({})
    const { query } = await startSignIn()
    const decided = await fetch(`${baseURL}/api/agent-connections/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ query, allow: false, workspaces: 'all' }),
    })
    expect(decided.status).toBe(200)
    const { redirectUrl } = (await decided.json()) as { redirectUrl: string }
    expect(new URL(redirectUrl).searchParams.get('error')).toBe('access_denied')
    expect(await mongoose.connection.collection('apikeys').countDocuments()).toBe(0)
  })

  it('refuses a token step for a code that was never approved on the approve screen', async () => {
    await mongoose.connection.collection('apikeys').deleteMany({})
    const { clientId, query, verifier } = await startSignIn()
    const code = await approveThroughProviderOnly(query)
    expect(await savedApprovals(clientId)).toBe(1)
    const token = await exchange(code, clientId, verifier)
    expect(token.status).toBe(400)
    const ctx = await auth.$context
    expect(await ctx.adapter.count({ model: 'oauthAccessToken' })).toBe(0)
    expect(await mongoose.connection.collection('apikeys').countDocuments()).toBe(0)
    // A refused token step still leaves no approval to lean on later.
    expect(await savedApprovals(clientId)).toBe(0)
  })
})

describe.skipIf(!mongoReachable)('Claude Code registering and signing in again', () => {
  it('registers Claude Code as it really registers, for sign-in only, and issues no refresh token', async () => {
    const registered = await register(CLAUDE_CODE_REGISTRATION)
    expect(registered.status).toBe(201)
    const client = (await registered.json()) as { client_id: string; grant_types?: string[] }
    // The reply says what was registered: sign-in, not refresh_token.
    expect(client.grant_types).toEqual(['authorization_code'])

    const agent = { clientId: client.client_id, returnTo: CLAUDE_CODE_RETURN_TO }
    const { to, verifier } = await authorize(agent)
    await allowAndConnect(agent, to, verifier)
    expect(await savedApprovals(agent.clientId)).toBe(0)
  })

  it.each([
    ['client_credentials alone', ['client_credentials']],
    ['client_credentials beside sign-in', ['authorization_code', 'client_credentials']],
    ['refresh_token alone', ['refresh_token']],
  ])('refuses a registration asking for %s', async (_label, grants) => {
    const refused = await register({ ...CLAUDE_CODE_REGISTRATION, grant_types: grants })
    expect(refused.status).toBe(400)
    expect(((await refused.json()) as { error?: string }).error).toBe('invalid_client_metadata')
  })

  it('shows the approve screen every time the same registration signs in, and makes a token each time', async () => {
    const agent = await registerAgent()
    for (let i = 0; i < 2; i++) {
      const { to, verifier } = await authorize(agent)
      await allowAndConnect(agent, to, verifier)
      expect(await savedApprovals(agent.clientId)).toBe(0)
    }
    expect(await agentTokenCount(agent.clientId)).toBe(2)
  })

  it('reconnects after Disconnect, through the approve screen', async () => {
    const agent = await registerAgent()
    const first = await authorize(agent)
    await allowAndConnect(agent, first.to, first.verifier)

    const keys = await mongoose.connection.collection('apikeys').find({}).toArray()
    const mine = keys.filter(k => {
      const meta = typeof k.metadata === 'string' ? JSON.parse(k.metadata) : k.metadata
      return meta?.clientId === agent.clientId
    })
    expect(mine).toHaveLength(1)
    // As the Disconnect button does it, from the browser session.
    const disconnected = await fetch(`${baseURL}/api/auth/api-key/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin: FRONTEND },
      body: JSON.stringify({ keyId: String(mine[0]._id) }),
    })
    expect(disconnected.status).toBe(200)
    expect(await agentTokenCount(agent.clientId)).toBe(0)

    const again = await authorize(agent)
    await allowAndConnect(agent, again.to, again.verifier)
    expect(await agentTokenCount(agent.clientId)).toBe(1)
  })

  it('shows the approve screen once after a fresh sign-in, and Allow returns a code', async () => {
    const agent = await registerAgent()
    const { to, verifier } = await authorize(agent, { session: null })
    // No browser session: the person is sent to sign in first, carrying the
    // pending request.
    expect(to.startsWith(`${FRONTEND}/auth/login?`), `not sent to sign in: ${to}`).toBe(true)
    const signedIn = await fetch(`${baseURL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', origin: FRONTEND },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD, oauth_query: to.slice(to.indexOf('?') + 1) }),
    })
    expect(signedIn.status).toBe(200)
    const session = signedIn.headers.get('set-cookie')!.split(';')[0]
    // Signing in resumes the request and lands on the approve screen.
    const next = ((await signedIn.json()) as { url?: string }).url ?? ''
    await allowAndConnect(agent, next, verifier, session)
  })

  it('shows the approve screen even when the provider saved an earlier Allow', async () => {
    const agent = await registerAgent()
    const first = await authorize(agent)
    await approveThroughProviderOnly(approveScreenQuery(first.to))
    expect(await savedApprovals(agent.clientId)).toBe(1)

    const again = await authorize(agent)
    await allowAndConnect(agent, again.to, again.verifier)
    expect(await savedApprovals(agent.clientId)).toBe(0)
  })

  it('makes no token for prompt=none, even when the provider saved an earlier Allow', async () => {
    const agent = await registerAgent()
    const first = await authorize(agent)
    await approveThroughProviderOnly(approveScreenQuery(first.to))

    // Left alone, so the provider reuses its saved Allow and sends a code
    // straight back. No workspaces were picked for it.
    const silent = await authorize(agent, { prompt: 'none' })
    expect(silent.to.startsWith(`${agent.returnTo}?`), `unexpected redirect: ${silent.to}`).toBe(true)
    const code = new URL(silent.to).searchParams.get('code')
    expect(code, `no code in ${silent.to}`).toBeTruthy()

    const token = await exchange(code!, agent.clientId, silent.verifier)
    expect(token.status).toBe(400)
    expect(await agentTokenCount(agent.clientId)).toBe(0)
    expect(await savedApprovals(agent.clientId)).toBe(0)
  })
})
