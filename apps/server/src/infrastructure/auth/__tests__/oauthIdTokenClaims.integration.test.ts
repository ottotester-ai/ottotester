/**
 * A real issued ID token carries email, email_verified, name, picture,
 * org and role, and passes the account service's checks against
 * this install's own OpenID document: the issuer, the keys, the audience.
 *
 * The unit tests prove `standardProfileClaims` returns the right shape,
 * but a claim function can be correct while the token stays wrong: the
 * scopes the plugin passes, its claim merge, or its reserved-name
 * stripping could drop a claim and every unit test still pass. This is
 * the bug that shipped once — the ID token reached the account service
 * with no email while the discovery test was green. So this drives the
 * real authorization-code and token exchange through `oauthProvider` and
 * decodes the ID token it actually signs.
 *
 * Real `createBetterAuth()`, real Mongo, a real listening server. Mongo
 * (dev port 27018) must be up; skipped otherwise.
 */
import { createHash, randomBytes } from 'node:crypto'
import express from 'express'
import type { Server } from 'node:http'
import mongoose from 'mongoose'
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import { seedAccountServiceOAuthClient } from '@server/infrastructure/auth/seedAccountServiceClient.js'
import { CLAIM } from '@server/infrastructure/auth/accountServiceOAuth.js'

const TEST_DB = 'ottotester-oauth-idtoken-claims-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const CLIENT_ID = 'ottotester-hosted'
const CLIENT_SECRET = 'a-shared-secret-value'
const REDIRECT = 'http://localhost:9876/account/api/auth/callback/ottotester'
const TEST_ORG = 'org-for-the-token-test'
const EMAIL = 'dana.tester@example.com'
const NAME = 'Dana Tester'
const IMAGE = 'https://example.com/dana.png'
const PASSWORD = 'a-long-enough-password-9'
/** The install's address as Better Auth is given it, and its auth address,
 * which is the issuer. */
const INSTALL = 'http://localhost:0'
const AUTH_ADDRESS = `${INSTALL}/api/auth`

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
  console.warn(`[oauthIdTokenClaims.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const base64url = (b: Buffer) => b.toString('base64url')

let server: Server
let baseURL: string

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = INSTALL
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  process.env.HIBP_SCREENING_ENABLED = 'false'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = CLIENT_ID
  process.env.ACCOUNT_SCOPE = 'organization'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = CLIENT_SECRET
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = REDIRECT

  await mongoose.connection.db!.dropDatabase()

  // One organization for whoever signs in, so the org/role claims are
  // populated. Fixed regardless of user id.
  const auth = createBetterAuth({
    resolveUserOrgs: async () => [{ id: TEST_ORG, role: 'owner' }],
  })
  await seedAccountServiceOAuthClient(auth)

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  server = await new Promise<Server>(resolve => {
    const s = app.listen(0, () => resolve(s))
  })
  baseURL = `http://localhost:${(server.address() as { port: number }).port}`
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

describe.skipIf(!mongoReachable)('the issued ID token', () => {
  it('carries email, email_verified, name, picture, org and role', async () => {
    // Sign a customer in to the engine. Verification is bypassed in dev,
    // so this returns a session.
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD, name: NAME }),
    })
    expect(signup.status).toBeLessThan(300)
    const cookie = signup.headers.get('set-cookie')!.split(';')[0]

    // Mark the address confirmed, the state a handed-over customer is in
    // (production requires it to sign in at all), so email_verified is
    // true. Give them an image too, so `picture` is exercised.
    await mongoose.connection
      .collection('users')
      .updateOne({ email: EMAIL }, { $set: { emailVerified: true, image: IMAGE } })

    // PKCE, which the account service's genericOAuth uses.
    const verifier = base64url(randomBytes(32))
    const challenge = base64url(createHash('sha256').update(verifier).digest())

    const authorizeQuery = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope: 'openid profile email',
      state: 'the-state',
      nonce: 'the-nonce',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const authorize = await fetch(
      `${baseURL}/api/auth/oauth2/authorize?${authorizeQuery}`,
      { headers: { cookie } },
    )
    // A trusted client with a live session skips consent and returns the
    // redirect target with a code. Better Auth answers a fetch request
    // with 200 and `{ redirect, url }` rather than a bare 302.
    expect(authorize.status).toBe(200)
    const redirectBody = (await authorize.json()) as { redirect?: boolean; url?: string }
    const location = redirectBody.url ?? ''
    expect(location.startsWith(REDIRECT), `unexpected redirect: ${location}`).toBe(true)
    const code = new URL(location).searchParams.get('code')
    expect(code, `no code in redirect: ${location}`).toBeTruthy()

    const token = await fetch(`${baseURL}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString(),
    })
    expect(token.status).toBe(200)
    const body = (await token.json()) as { id_token?: string }
    expect(body.id_token, 'no id_token in token response').toBeTruthy()

    // Checked the way the account service checks it: the issuer and the
    // keys come only from this install's own OpenID document, at its auth
    // address.
    const discovery = await fetch(`${baseURL}/api/auth/.well-known/openid-configuration`)
    expect(discovery.status).toBe(200)
    const doc = (await discovery.json()) as { issuer: string; jwks_uri: string }
    expect(doc.issuer).toBe(AUTH_ADDRESS)
    // The reply that carried the code names the same issuer.
    expect(new URL(location).searchParams.get('iss')).toBe(doc.issuer)
    // The keys sit under the issuer. Fetched by path, because the test
    // server's port is not the one Better Auth was given.
    expect(doc.jwks_uri).toBe(`${doc.issuer}/jwks`)
    const jwks = (await (await fetch(`${baseURL}${new URL(doc.jwks_uri).pathname}`)).json()) as JSONWebKeySet
    await expect(
      jwtVerify(body.id_token!, createLocalJWKSet(jwks), { issuer: doc.issuer, audience: CLIENT_ID }),
    ).resolves.toBeTruthy()

    const claims = decodeJwt(body.id_token!)
    expect(claims.email).toBe(EMAIL)
    // The one that matters most: a real boolean, not a string, not absent.
    expect(claims.email_verified).toBe(true)
    expect(claims.name).toBe(NAME)
    expect(claims.picture).toBe(IMAGE)
    expect(claims[CLAIM.org]).toBe(TEST_ORG)
    expect(claims[CLAIM.role]).toBe('owner')
  })
})
