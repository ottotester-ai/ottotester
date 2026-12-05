/**
 * The seeded account-service client is real: it authenticates at the
 * token layer with the configured secret.
 *
 * The seed writes a client row with the secret stored hashed. The one
 * thing that can be subtly wrong is the hash: an encoding or padding
 * mismatch stores a value the account service's secret will never hash
 * to, and every real sign-in would then fail at the token endpoint with
 * no other symptom. So this proves it against the running plugin rather
 * than against the same hash function that wrote it.
 *
 * The proof uses `/oauth2/introspect`, which authenticates the client
 * before it looks at the token. Right secret plus an unknown token is a
 * 200 with `active: false` — client auth passed. Wrong secret is a 401 —
 * client auth failed. That isolates the secret hash without needing a
 * signed-in session or an authorization code.
 *
 * Real `createBetterAuth()`, real adapter, real server. Mongo (dev port
 * 27018) must be up; skipped otherwise.
 */
import express from 'express'
import type { Server } from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth } from '@server/infrastructure/auth/betterAuth.js'
import { seedAccountServiceOAuthClient } from '@server/infrastructure/auth/seedAccountServiceClient.js'

const TEST_DB = 'ottotester-seed-account-client-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const CLIENT_ID = 'ottotester-hosted'
const CLIENT_SECRET = 'a-shared-secret-value'
const REDIRECT = 'https://accounts.example.com/oauth/callback'

const ENV_KEYS = [
  // The handoff only runs on a server that hosts customers.
  'ACCOUNT_SCOPE',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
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
  console.warn(`[seedAccountServiceClient.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

function baseEnv() {
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'
}

function configured() {
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = CLIENT_ID
  process.env.ACCOUNT_SCOPE = 'organization'
  process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = CLIENT_SECRET
  process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI = REDIRECT
}

async function buildAndServe() {
  const auth = createBetterAuth()
  await seedAccountServiceOAuthClient(auth)
  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s))
  })
  const port = (server.address() as { port: number }).port
  return { auth, server, baseURL: `http://localhost:${port}` }
}

function introspect(baseURL: string, id: string, secret: string) {
  return fetch(`${baseURL}/api/auth/oauth2/introspect`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ token: 'a-token-that-does-not-exist' }).toString(),
  })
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

describe.skipIf(!mongoReachable)('seedAccountServiceOAuthClient', () => {
  it('registers a client whose configured secret authenticates', async () => {
    baseEnv()
    configured()
    await mongoose.connection.db!.dropDatabase()

    const { server, baseURL } = await buildAndServe()
    try {
      const ok = await introspect(baseURL, CLIENT_ID, CLIENT_SECRET)
      // Client auth passed; the unknown token is simply inactive.
      expect(ok.status).toBe(200)
      expect(((await ok.json()) as { active: boolean }).active).toBe(false)

      // The same client with the wrong secret is refused, so the 200
      // above was the secret matching and not the endpoint waving
      // everyone through.
      const bad = await introspect(baseURL, CLIENT_ID, 'not-the-secret')
      expect(bad.status).toBe(401)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('is idempotent — a second boot reconciles rather than duplicates', async () => {
    baseEnv()
    configured()
    await mongoose.connection.db!.dropDatabase()

    const first = await buildAndServe()
    await new Promise<void>(resolve => first.server.close(() => resolve()))
    // Second build + seed against the same database.
    const second = await buildAndServe()
    try {
      const rows = await mongoose.connection
        .collection('oauthClient')
        .countDocuments({ clientId: CLIENT_ID })
      expect(rows).toBe(1)

      // And it still authenticates after the reconcile.
      const ok = await introspect(second.baseURL, CLIENT_ID, CLIENT_SECRET)
      expect(ok.status).toBe(200)
    } finally {
      await new Promise<void>(resolve => second.server.close(() => resolve()))
    }
  })

  it('retires the old client when the id is rotated', async () => {
    baseEnv()
    configured()
    await mongoose.connection.db!.dropDatabase()
    // First boot with the original id.
    const first = await buildAndServe()
    await new Promise<void>(resolve => first.server.close(() => resolve()))

    // Rotate the id (and secret) in settings, then boot again.
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID = 'ottotester-hosted-2'
    process.env.ACCOUNT_SCOPE = 'organization'
    process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET = 'a-new-secret'
    const second = await buildAndServe()
    try {
      // The old id no longer authenticates: its row was disabled, so a
      // rotation replaces the client rather than leaving two accepted.
      const old = await introspect(second.baseURL, CLIENT_ID, CLIENT_SECRET)
      expect(old.status).toBe(401)

      // The new id does.
      const now = await introspect(second.baseURL, 'ottotester-hosted-2', 'a-new-secret')
      expect(now.status).toBe(200)
    } finally {
      await new Promise<void>(resolve => second.server.close(() => resolve()))
    }
  })

  it('writes nothing when this install hands nobody over', async () => {
    baseEnv()
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_ID
    delete process.env.ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET
    delete process.env.ACCOUNT_SERVICE_OAUTH_REDIRECT_URI
    await mongoose.connection.db!.dropDatabase()

    const { auth, server } = await buildAndServe()
    void auth
    try {
      const names = await mongoose.connection.db!.listCollections().toArray()
      const hasClients = names.some(c => c.name === 'oauthClient')
      // Either the collection was never created, or it holds no rows.
      if (hasClients) {
        const rows = await mongoose.connection.collection('oauthClient').countDocuments()
        expect(rows).toBe(0)
      } else {
        expect(hasClients).toBe(false)
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
