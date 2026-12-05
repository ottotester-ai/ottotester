/**
 * The handoff ID token marks a global admin, read live from the grant,
 * and sent regardless of org count.
 *
 * The unit test proves `internalClaim(isAdmin, scope)` shapes the claim. This
 * proves the parts a unit test cannot: that the claim reaches a real
 * issued token from a LIVE grant lookup (`isSuperadminUser`, the grant
 * collection, not the `users.isSuperadmin` flag), that a revoked grant
 * with a stale flag still omits it, and that it rides even when the
 * person is in several organizations (so org/role are absent).
 *
 * Real `createBetterAuth()` with the real grant lookup wired in, real
 * Mongo, a real listening server, the same authorization-code and token
 * exchange the account service drives. Mongo (dev port 27018) must be
 * up; skipped otherwise.
 */
import { createHash, randomBytes } from 'node:crypto'
import express from 'express'
import type { Server } from 'node:http'
import mongoose from 'mongoose'
import { decodeJwt } from 'jose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import { seedAccountServiceOAuthClient } from '@server/infrastructure/auth/seedAccountServiceClient.js'
import { isSuperadminUser } from '@server/domain/superadminGrants/superadminGrantRepository.js'
import { CLAIM } from '@server/infrastructure/auth/accountServiceOAuth.js'

const TEST_DB = 'ottotester-oauth-internal-claim-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const CLIENT_ID = 'ottotester-hosted'
const CLIENT_SECRET = 'a-shared-secret-value'
const REDIRECT = 'http://localhost:9877/account/api/auth/callback/ottotester'
const EMAIL = 'staff.member@example.com'
const NAME = 'Staff Member'
const PASSWORD = 'a-long-enough-password-9'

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
  console.warn(`[oauthInternalClaim.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

const base64url = (b: Buffer) => b.toString('base64url')

let server: Server
let baseURL: string
let cookie: string
let userId: string

beforeAll(async () => {
  if (!mongoReachable) return
  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
  process.env.HIBP_SCREENING_ENABLED = 'false'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = CLIENT_ID
  process.env.ACCOUNT_SCOPE = 'organization'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = CLIENT_SECRET
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = REDIRECT

  await mongoose.connection.db!.dropDatabase()

  // The real grant lookup, and deliberately TWO organizations so org and
  // role are absent — proving the internal claim rides independently of
  // org count.
  const auth = createBetterAuth({
    resolveIsGlobalAdmin: (id) => isSuperadminUser(id),
    resolveUserOrgs: async () => [
      { id: 'org-a', role: 'owner' },
      { id: 'org-b', role: 'reviewer' },
    ],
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

  const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, name: NAME }),
  })
  cookie = signup.headers.get('set-cookie')!.split(';')[0]
  const user = await mongoose.connection.collection('users').findOne({ email: EMAIL })
  userId = String(user!._id)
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

/** Drive one authorization-code + token exchange and return the decoded
 * ID token claims. Fresh code each call (codes are single-use). */
async function mintClaims(): Promise<Record<string, unknown>> {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: 'openid profile email',
    state: 's',
    nonce: 'n',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  const authorize = await fetch(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
    headers: { cookie },
  })
  const redirectBody = (await authorize.json()) as { url?: string }
  const code = new URL(redirectBody.url ?? '').searchParams.get('code')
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
  const body = (await token.json()) as { id_token?: string }
  return decodeJwt(body.id_token!) as Record<string, unknown>
}

describe.skipIf(!mongoReachable)('the internal-staff claim', () => {
  it('marks a current global admin, and rides regardless of org count', async () => {
    await mongoose.connection
      .collection('superadminGrants')
      .insertOne({ userId, grantedBy: 'test', grantedAt: new Date() })

    const claims = await mintClaims()
    expect(claims[CLAIM.internal]).toBe(true)
    // Two orgs, so org and role are (correctly) absent — the internal
    // claim does not depend on the org count.
    expect(claims[CLAIM.org]).toBeUndefined()
    expect(claims[CLAIM.role]).toBeUndefined()
  })

  it('omits it once the grant is gone, even with a stale isSuperadmin flag', async () => {
    // Revoke: delete the grant but leave the projection flag set, the
    // exact window the claim must read through.
    await mongoose.connection.collection('superadminGrants').deleteOne({ userId })
    await mongoose.connection
      .collection('users')
      .updateOne({ email: EMAIL }, { $set: { isSuperadmin: true } })

    const claims = await mintClaims()
    expect(claims[CLAIM.internal]).toBeUndefined()
  })
})
