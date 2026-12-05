/**
 * Integration test for scoped API tokens via
 * `@better-auth/api-key`.
 *
 * Covers four guarantees:
 *   1. Token CRUD: create returns plaintext exactly once; list shows
 *      the metadata; delete removes it from the list.
 *   2. Expired-token rejection: a token whose `expiresAt` is in the
 *      past is treated as unauthenticated by `requireWorkspaceMember`.
 *   3. Workspace scope: a token scoped to workspace A returns 403
 *      against workspace B, even though the underlying user is a
 *      member of both.
 *   4. Bearer header is the canonical input shape (per the eval
 *      harness contract).
 *
 * Runs against the same isolated Mongo (host port 27018) the other
 * Better Auth integration tests use, and is skipped if Mongo isn't
 * reachable.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createBetterAuth,
  setAuthSingleton,
} from '@server/infrastructure/auth/betterAuth.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import workspacesRouter from '@server/routes/workspaces.js'
import { createOrgForTest } from './_orgTestHelper.js'

const TEST_DB = 'ottotester-api-key-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

let server: http.Server
let baseURL: string

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'DISABLE_EMAIL_VERIFICATION',
  'NODE_ENV',
  'CORS_ORIGINS',
] as const
const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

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

beforeAll(async () => {
  if (!mongoReachable) return

  for (const k of ENV_KEYS) originalEnv[k] = process.env[k]
  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'x').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* already set by an earlier test in the same vitest worker — fine */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json({ limit: '10mb' })(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/me', meRouter)
  app.use('/api/orgs', orgsRouter)
  app.use('/api/workspaces', workspacesRouter)

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (mongoReachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) delete process.env[k]
    else process.env[k] = originalEnv[k]
  }
})

describe.skipIf(!mongoReachable)('scoped API tokens', () => {
  const credentials = {
    email: 'apikey-test@example.test',
    password: 'p@ssw0rd-apikey-test',
    name: 'API Key Tester',
  }

  let cookie = ''
  let workspaceA = ''
  let workspaceB = ''

  it('setup: sign up, create org, create two workspaces (A and B)', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    expect(signup.status).toBe(200)
    cookie = signup.headers.get('set-cookie')!.split(';')[0]

    // Self-serve POST /api/orgs is gone; provisioning is admin-tier.
    // Use the test helper to set up the org via Better Auth directly.
    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const meBody = (await me.json()) as { user: { id: string } }
    const created = await createOrgForTest({
      cookie,
      userId: meBody.user.id,
      name: 'API Key Test Co',
    })
    const orgId = created.orgId

    const wsA = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Workspace A' }),
    })
    expect(wsA.status).toBe(201)
    workspaceA = ((await wsA.json()) as { _id: string })._id

    const wsB = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Workspace B' }),
    })
    expect(wsB.status).toBe(201)
    workspaceB = ((await wsB.json()) as { _id: string })._id
  })

  let unscopedPlaintext = ''
  let unscopedId = ''
  let scopedPlaintext = ''
  let scopedId = ''

  it('create: unscoped token returns plaintext with the otto_pat_ prefix', async () => {
    const res = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        name: 'Unscoped CI',
        expiresIn: 60 * 60 * 24 * 30,
        // Empty metadata.workspaceIds = "all workspaces" — middleware
        // should not apply a scope filter for this token.
        metadata: { workspaceIds: [] },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; key: string; prefix: string | null }
    expect(body.id).toBeTruthy()
    expect(body.key).toMatch(/^otto_pat_/)
    expect(body.prefix).toBe('otto_pat_')
    unscopedPlaintext = body.key
    unscopedId = body.id
  })

  it('create: scoped token captures workspaceIds in metadata', async () => {
    const res = await fetch(`${baseURL}/api/auth/api-key/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        name: 'Workspace-A-only',
        expiresIn: 60 * 60 * 24 * 30,
        metadata: { workspaceIds: [workspaceA] },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; key: string }
    expect(body.key).toMatch(/^otto_pat_/)
    scopedPlaintext = body.key
    scopedId = body.id
  })

  it('list: returns both created tokens with metadata for the caller', async () => {
    const res = await fetch(`${baseURL}/api/auth/api-key/list`, { headers: { cookie } })
    expect(res.status).toBe(200)
    // The plugin wraps the result as `{ apiKeys: [...], total, ... }`.
    const body = (await res.json()) as {
      apiKeys: Array<{
        id: string
        name: string | null
        metadata: { workspaceIds?: string[] } | null
      }>
    }
    const ids = body.apiKeys.map((r) => r.id).sort()
    expect(ids).toContain(unscopedId)
    expect(ids).toContain(scopedId)
    const scoped = body.apiKeys.find((r) => r.id === scopedId)
    expect(scoped?.metadata?.workspaceIds).toEqual([workspaceA])
  })

  it('Bearer header: unscoped token can read workspace A', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { Authorization: `Bearer ${unscopedPlaintext}` },
    })
    expect(res.status).toBe(200)
  })

  it('Bearer header: unscoped token can read workspace B too', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceB}`, {
      headers: { Authorization: `Bearer ${unscopedPlaintext}` },
    })
    expect(res.status).toBe(200)
  })

  it('scope enforcement: workspace-A token reads workspace A (200)', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { Authorization: `Bearer ${scopedPlaintext}` },
    })
    expect(res.status).toBe(200)
  })

  it('scope enforcement: workspace-A token cannot read workspace B (403)', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceB}`, {
      headers: { Authorization: `Bearer ${scopedPlaintext}` },
    })
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string }
    expect(body.error).toMatch(/scoped/i)
  })

  it('x-api-key header is accepted as an alternative to Bearer', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { 'x-api-key': unscopedPlaintext },
    })
    expect(res.status).toBe(200)
  })

  it('garbage Bearer token is treated as unauthenticated (401 on session-required route)', async () => {
    // /api/me is gated by requireSession. A malformed Bearer token
    // falls through to "no session" — the plugin's verify rejects the
    // bad key and Better Auth resolves no session — so /me 401s. This
    // ensures a wrong-shape token doesn't accidentally authorize as
    // someone else.
    const res = await fetch(`${baseURL}/api/me`, {
      headers: { Authorization: 'Bearer otto_pat_NOTAREALKEY1234567890NOTAREALKEY1234567890NOTAREALKEYxx' },
    })
    expect(res.status).toBe(401)
  })

  it('expired tokens are rejected (manual mutation of expiresAt)', async () => {
    // Easiest way to trigger the "expired" path without sleeping is to
    // backdate the doc directly. The plugin's verify reads `expiresAt`
    // and rejects with KEY_EXPIRED.
    //
    // Lookup by `name` (set at create time, unique within this test) —
    // the plugin's create response `id` doesn't track the persisted
    // `_id` cleanly through mongo-adapter, so name is the simplest
    // stable handle.
    const apikeys = mongoose.connection.db!.collection('apikeys')
    const upd = await apikeys.updateOne(
      { name: 'Unscoped CI' },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } },
    )
    expect(upd.matchedCount).toBe(1)
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { Authorization: `Bearer ${unscopedPlaintext}` },
    })
    // Expired keys throw FORBIDDEN inside the plugin's before-hook —
    // surfaces as a 4xx, and crucially is NOT 200 (which would mean
    // the expiry check was silently skipped).
    expect(res.status).not.toBe(200)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
  })

  it('delete: revoking a token removes it from the list and from auth', async () => {
    const del = await fetch(`${baseURL}/api/auth/api-key/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keyId: scopedId }),
    })
    expect(del.status).toBe(200)

    // No longer in list
    const list = await fetch(`${baseURL}/api/auth/api-key/list`, { headers: { cookie } })
    const body = (await list.json()) as { apiKeys: Array<{ id: string }> }
    expect(body.apiKeys.find((r) => r.id === scopedId)).toBeUndefined()

    // No longer authorizes
    const auth = await fetch(`${baseURL}/api/workspaces/${workspaceA}`, {
      headers: { Authorization: `Bearer ${scopedPlaintext}` },
    })
    expect(auth.status).not.toBe(200)
  })
})
