/**
 * The OAuth provider is on for every install (ADR 0042), and its issuer is
 * the install's own auth address on every install, whether or not it hands
 * customers over to the account service. It lets an agent register itself
 * only with a return address on the person's computer or on https.
 *
 * This is the mount's real proof: not that the config reader returns a
 * shape, but that `createBetterAuth()` with that config actually stands
 * up the provider, the jwt plugin it depends on, and the documents the
 * account service and coding agents read, served where `index.ts` serves
 * them.
 *
 * Real `createBetterAuth()` and a real listening server, mirroring
 * `betterAuth.integration.test.ts`. Mongo (dev port 27018) must be up;
 * skipped otherwise.
 */
import express from 'express'
import type { Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from '@better-auth/oauth-provider'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import { seedAccountServiceOAuthClient } from '@server/infrastructure/auth/seedAccountServiceClient.js'

const TEST_DB = 'ottotester-oauth-provider-mount-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

/** The install's address as Better Auth knows it, and its auth address,
 * which is the provider's issuer. */
const INSTALL = 'http://localhost:0'
const AUTH_ADDRESS = `${INSTALL}/api/auth`
const FRONTEND = 'http://localhost:8090'

const ENV_KEYS = [
  // The handoff only runs on a server that hosts customers.
  'ACCOUNT_SCOPE',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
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
  console.warn(`[oauthProviderMount.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

function baseEnv() {
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = INSTALL
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = FRONTEND
  process.env.HIBP_SCREENING_ENABLED = 'false'
}

/** The handoff's settings, as a hosted install has them. */
function handoffEnv() {
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
  process.env.ACCOUNT_SCOPE = 'organization'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'a-shared-secret'
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = 'https://accounts.example.com/oauth/callback'
}

/**
 * Stands up the server the way index.ts mounts it. `withMcpDocument` also
 * serves `/mcp`'s protected-resource document, which reads the shared auth
 * instance; that instance can be set once per file, so only one test asks.
 */
async function serve(options: { withMcpDocument?: boolean; seedAccountClient?: boolean } = {}): Promise<{ server: Server; baseURL: string }> {
  const auth = createBetterAuth()
  // The account-service client the server seeds at boot, from the handoff
  // settings.
  if (options.seedAccountClient) await seedAccountServiceOAuthClient(auth)
  const app = express()
  if (options.withMcpDocument) {
    setAuthSingleton(auth)
    const { protectedResourceMetadata } = await import('@server/routes/mcp.js')
    app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata)
  }
  // Mirror index.ts: the documents at the install's own auth address,
  // served through the provider's own handlers, ahead of the base-path
  // mount and the JSON body parser. Nothing at the root.
  app.get('/.well-known/oauth-authorization-server/api/auth', toNodeHandler(oauthProviderAuthServerMetadata(auth)))
  app.get('/api/auth/.well-known/openid-configuration', toNodeHandler(oauthProviderOpenIdConfigMetadata(auth)))
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s))
  })
  const port = (server.address() as { port: number }).port
  return { server, baseURL: `http://localhost:${port}` }
}

/** A document served at the install's own address keeps the provider's
 * own short cache lifetime, so a cached copy can't outlast an issuer
 * change by more than a few seconds. */
function expectShortCache(res: Response) {
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1])
  expect(maxAge).toBeGreaterThan(0)
  expect(maxAge).toBeLessThanOrEqual(15)
}

beforeAll(() => {
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
})

afterAll(async () => {
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

describe.skipIf(!mongoReachable)('OAuth provider mount', () => {
  it('with the handoff on, names the auth address of the install as issuer, and serves nothing at the root', async () => {
    baseEnv()
    handoffEnv()
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await serve()
    try {
      // The OpenID document the account service reads, at the install's
      // own auth address.
      const res = await fetch(`${baseURL}/api/auth/.well-known/openid-configuration`)
      expect(res.status).toBe(200)
      const doc = (await res.json()) as Record<string, string>
      expect(doc.issuer).toBe(AUTH_ADDRESS)
      // The endpoints the account service drives the flow through.
      expect(doc.authorization_endpoint).toContain('/oauth2/authorize')
      expect(doc.token_endpoint).toContain('/oauth2/token')
      // The keys it verifies our ID token against, so it needs no shared
      // secret of ours, under the same address.
      expect(doc.jwks_uri).toBe(`${AUTH_ADDRESS}/jwks`)
      expectShortCache(res)

      // A coding agent finds the same provider at the path form, with
      // registration open and the same issuer.
      const agentView = await fetch(`${baseURL}/.well-known/oauth-authorization-server/api/auth`)
      expect(agentView.status).toBe(200)
      const agentDoc = (await agentView.json()) as Record<string, string>
      expect(agentDoc.issuer).toBe(AUTH_ADDRESS)
      expect(agentDoc.registration_endpoint).toContain('/oauth2/register')
      expectShortCache(agentView)

      // The root paths, where the handoff used to read the fixed issuer's
      // document, serve nothing.
      expect((await fetch(`${baseURL}/.well-known/openid-configuration`)).status).toBe(404)
      expect((await fetch(`${baseURL}/.well-known/oauth-authorization-server`)).status).toBe(404)

      const jwks = await fetch(`${baseURL}/api/auth/jwks`)
      expect(jwks.status).toBe(200)
      const keys = (await jwks.json()) as { keys?: unknown[] }
      expect(Array.isArray(keys.keys)).toBe(true)
      expect(keys.keys!.length).toBeGreaterThan(0)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('with the handoff on, gives an agent one issuer from the resource document to the sign-in reply', async () => {
    // What an agent that follows the standards checks: the authorization
    // server `/mcp` names (RFC 9728), the issuer in the document it then
    // fetches from there (RFC 8414), and the `iss` on the sign-in reply
    // (RFC 9207) are the same string, path included.
    baseEnv()
    handoffEnv()
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await serve({ withMcpDocument: true })
    try {
      const resourceDoc = (await (await fetch(`${baseURL}/.well-known/oauth-protected-resource/mcp`)).json()) as {
        authorization_servers: string[]
      }
      const authorizationServer = resourceDoc.authorization_servers[0]
      expect(authorizationServer).toBe(AUTH_ADDRESS)

      // RFC 8414 puts the well-known part between the host and the path.
      const metadata = await fetch(
        `${baseURL}/.well-known/oauth-authorization-server${new URL(authorizationServer).pathname}`,
      )
      expect(metadata.status).toBe(200)
      expect(((await metadata.json()) as { issuer: string }).issuer).toBe(authorizationServer)

      // A person signed in, and an agent registered.
      const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: FRONTEND },
        body: JSON.stringify({ email: 'sam.agent@example.com', password: 'a-long-enough-password-9', name: 'Sam Agent' }),
      })
      expect(signup.status).toBeLessThan(300)
      const cookie = signup.headers.get('set-cookie')!.split(';')[0]
      const returnTo = 'http://127.0.0.1:53682/callback'
      const registered = await fetch(`${baseURL}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: FRONTEND },
        body: JSON.stringify({
          client_name: 'Claude Code',
          redirect_uris: [returnTo],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      })
      expect(registered.status).toBe(201)
      const clientId = ((await registered.json()) as { client_id: string }).client_id

      // The agent's sign-in goes to the approve screen; Allow sends the
      // browser back to the agent with a code and the issuer.
      const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url')
      const authorize = await fetch(
        `${baseURL}/api/auth/oauth2/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: returnTo,
          scope: 'profile',
          state: 'the-state',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        })}`,
        { headers: { cookie } },
      )
      expect(authorize.status).toBe(200)
      const toApproveScreen = ((await authorize.json()) as { url: string }).url
      expect(toApproveScreen).toContain('/oauth/consent?')
      const consent = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', cookie, origin: FRONTEND },
        body: JSON.stringify({ accept: true, oauth_query: toApproveScreen.slice(toApproveScreen.indexOf('?') + 1) }),
      })
      expect(consent.status).toBe(200)
      const backToAgent = new URL(((await consent.json()) as { url: string }).url)
      expect(`${backToAgent.origin}${backToAgent.pathname}`).toBe(returnTo)
      expect(backToAgent.searchParams.get('code')).toBeTruthy()
      expect(backToAgent.searchParams.get('iss')).toBe(authorizationServer)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('agrees with the flow on which http redirect hosts are allowed', async () => {
    // The boot check in accountServiceOAuth mirrors Better Auth's own
    // redirect rule (SafeUrlSchema), which is not importable. This drives
    // the REAL authorize endpoint to prove the two agree rather than
    // trusting the copy: the exact bug this guards was a boot check that
    // accepted a host the flow refused. host.docker.internal must be
    // refused by the flow; a *.localhost name must not be refused on
    // scheme grounds. The flow looks the client up before it checks the
    // redirect's scheme, so this asks as the account-service client the
    // server seeds, the one client the boot check is for.
    baseEnv()
    handoffEnv()
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await serve({ seedAccountClient: true })

    // Everything the authorize endpoint might carry an error on: the
    // status, the Location it would redirect to, and the body.
    async function authorizeScheme(redirectUri: string): Promise<string> {
      const q = new URLSearchParams({
        client_id: process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID!,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid',
        state: 'x',
      })
      const res = await fetch(`${baseURL}/api/auth/oauth2/authorize?${q}`, {
        redirect: 'manual',
      })
      const body = await res.text().catch(() => '')
      return `${res.status} ${res.headers.get('location') ?? ''} ${body}`.toLowerCase()
    }

    try {
      const bad = await authorizeScheme('http://host.docker.internal:8090/cb')
      // The flow refuses it, on the https/loopback rule.
      expect(bad).toMatch(/https|loopback/)

      const good = await authorizeScheme('http://otto.localhost:8090/cb')
      // A *.localhost name is not refused on scheme grounds. It may fail
      // for another reason (a redirect the client didn't register), but
      // not this one.
      expect(good).not.toMatch(/must use https|loopback/)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('without the handoff, serves the provider for agents at its own address', async () => {
    baseEnv()
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET
    delete process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI
    // Install scope, the self-hoster's setting: blank handoff settings
    // there must stay dormant and not trip the scope refusal.
    process.env.ACCOUNT_SCOPE = 'install'
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await serve()
    try {
      // The agents' provider, under the install's own auth address, with
      // registration open.
      const res = await fetch(`${baseURL}/.well-known/oauth-authorization-server/api/auth`)
      expect(res.status).toBe(200)
      const doc = (await res.json()) as { issuer?: string; registration_endpoint?: string; grant_types_supported?: string[] }
      expect(doc.issuer).toBe(AUTH_ADDRESS)
      expect(doc.registration_endpoint).toContain('/oauth2/register')
      expect(doc.grant_types_supported).toEqual(['authorization_code'])
      expectShortCache(res)

      // The OpenID document at the same address names it as issuer. The
      // root serves nothing.
      const openId = await fetch(`${baseURL}/api/auth/.well-known/openid-configuration`)
      expect(openId.status).toBe(200)
      const openIdDoc = (await openId.json()) as { issuer?: string }
      expect(openIdDoc.issuer).toBe(doc.issuer)
      expectShortCache(openId)
      expect((await fetch(`${baseURL}/.well-known/openid-configuration`)).status).toBe(404)
      expect((await fetch(`${baseURL}/.well-known/oauth-authorization-server`)).status).toBe(404)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('lets a coding agent register only with a return address on the computer or on https', async () => {
    baseEnv()
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET
    delete process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI
    process.env.ACCOUNT_SCOPE = 'install'
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await serve()
    const register = (redirectUri: string) =>
      fetch(`${baseURL}/api/auth/oauth2/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:8090' },
        body: JSON.stringify({
          client_name: 'Claude Code',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      })
    try {
      expect((await register('http://127.0.0.1:53682/callback')).status).toBe(201)
      expect((await register('https://agent.example.com/callback')).status).toBe(201)
      expect((await register('http://agent.example.com/callback')).status).toBe(400)
      expect((await register('http://192.168.1.5:8080/cb')).status).toBe(400)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('refuses to start an install-scope server with the handoff settings filled in, quoting no value', () => {
    baseEnv()
    process.env.ACCOUNT_SCOPE = 'install'
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted'
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'secret-never-printed'
    // Malformed on purpose: the redirect check quotes a bad value back, so
    // the scope refusal must come first.
    process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = 'not a valid redirect'
    let message = ''
    try {
      createBetterAuth()
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toMatch(/ACCOUNT_SCOPE=organization/)
    for (const value of ['ottotester-hosted', 'secret-never-printed', 'not a valid redirect']) {
      expect(message).not.toContain(value)
    }
  })
})
