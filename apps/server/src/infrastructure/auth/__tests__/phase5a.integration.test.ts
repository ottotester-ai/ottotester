/**
 * Integration test for the orgs routes +
 * `requireWorkspaceMember` middleware + `/api/me` + strict
 * `/api/workspaces/me`.
 *
 * Round-trips a real signup → org create → workspace create → /api/me
 * → soft-delete sequence against a real Mongo instance and a real
 * Better Auth handler, mirroring the Phase 1 integration test's
 * pattern (skip when Mongo is unreachable, isolated DB dropped after
 * each run).
 *
 * What this catches that unit tests miss:
 *   - cookie threading between sign-up, /api/me, /api/orgs
 *   - that `setAuthSingleton` makes `getAuth()` work for middleware
 *   - `listOrgsForUser`'s join + soft-delete filter against real data
 *   - 401/403/410 paths through `requireWorkspaceMember` and
 *     `requireOrgRole`
 *   - that `Workspace.create({ orgId, name })` round-trips through
 *     the new required-orgId schema
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import workspacesRouter from '@server/routes/workspaces.js'
import { createOrgForTest } from './_orgTestHelper.js'

const TEST_DB = 'ottotester-orgs-test'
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
    try { await mongoose.disconnect() } catch { /* ignore */ }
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
  // Singleton wiring is one-shot per process — guard against the
  // Phase 1 test running first and claiming it.
  try {
    setAuthSingleton(auth)
  } catch {
    /* already initialized by another test in the same process — fine */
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

  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve())
  })
  const port = (server.address() as { port: number }).port
  baseURL = `http://localhost:${port}`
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

describe.skipIf(!mongoReachable)('Phase 5a — orgs/me/workspace flow', () => {
  const credentials = {
    email: 'orgs-test@example.test',
    password: 'p@ssw0rd-orgs-test',
    name: 'Orgs Tester',
  }

  let cookie = ''

  it('signs up the test user (verification bypassed in dev)', async () => {
    const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toBeTruthy()
    cookie = setCookie!.split(';')[0]
  })

  it('GET /api/me returns needsOnboarding=true with zero orgs', async () => {
    const res = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { email: string }; orgs: unknown[]; needsOnboarding: boolean }
    expect(body.user.email).toBe(credentials.email)
    expect(body.orgs).toEqual([])
    expect(body.needsOnboarding).toBe(true)
  })

  it('GET /api/me 401s without a session cookie', async () => {
    const res = await fetch(`${baseURL}/api/me`)
    expect(res.status).toBe(401)
  })

  it('GET /api/workspaces/me 404s when caller has no orgs', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/me`, { headers: { cookie } })
    expect(res.status).toBe(404)
  })

  let orgId = ''

  it('creates an org with the user as owner (via Better Auth — production now provisions via /api/admin/orgs which is unit-tested separately)', async () => {
    // Per the superadmin-gated provisioning change, the self-serve
    // `POST /api/orgs` route was removed; org creation is now an
    // admin-tier action covered by `routes/__tests__/adminOrgs.test.ts`.
    // The phase5a flow needs an org to exist to exercise the rest
    // of the lifecycle (workspaces, soft-delete, /api/me listing) —
    // create it directly through Better Auth's API to match what the
    // deleted POST handler did internally. The remaining assertions
    // (org-doc + owner-member-row presence) are still the load-
    // bearing invariants for the downstream tests.
    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const meBody = (await me.json()) as { user: { id: string } }
    const created = await createOrgForTest({
      cookie,
      userId: meBody.user.id,
      name: 'Acme Corp',
    })
    orgId = created.orgId
    expect(created.slug).toBe('acme-corp')
    const allOrgs = await mongoose.connection.db!.collection('organizations').find({}).toArray()
    const allMembers = await mongoose.connection.db!.collection('members').find({}).toArray()
    expect(allOrgs.length, 'org should be in DB').toBe(1)
    expect(allMembers.length, 'member should be in DB').toBe(1)
  })

  it('GET /api/me now returns the new org and needsOnboarding=false', async () => {
    const res = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { orgs: Array<{ _id: string; role: string }>; needsOnboarding: boolean }
    expect(body.orgs).toHaveLength(1)
    expect(body.orgs[0]._id).toBe(orgId)
    expect(body.orgs[0].role).toBe('owner')
    expect(body.needsOnboarding).toBe(false)
  })

  let workspaceId = ''

  it('POST /api/orgs/:orgId/workspaces creates a workspace under the org', async () => {
    const res = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Sandbox' }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { _id: string; name: string; orgId: string }
    expect(body.name).toBe('Sandbox')
    expect(body.orgId).toBe(orgId)
    workspaceId = body._id
  })

  it('GET /api/workspaces/me returns the new workspace', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/me`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { _id: string; orgId: string }
    expect(body._id).toBe(workspaceId)
    expect(body.orgId).toBe(orgId)
  })

  it('DELETE /api/orgs/:orgId soft-deletes (sets deletedAt)', async () => {
    const res = await fetch(`${baseURL}/api/orgs/${orgId}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    expect(res.status).toBe(200)
  })

  it('GET /api/me hides soft-deleted orgs', async () => {
    const res = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { orgs: unknown[]; needsOnboarding: boolean }
    expect(body.orgs).toEqual([])
    expect(body.needsOnboarding).toBe(true)
  })

  it('GET /api/workspaces/:workspaceId 410s for a workspace under a deleted org', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}`, { headers: { cookie } })
    expect(res.status).toBe(410)
  })

  it('GET /api/orgs/:orgId 410s for a soft-deleted org', async () => {
    const res = await fetch(`${baseURL}/api/orgs/${orgId}`, { headers: { cookie } })
    expect(res.status).toBe(410)
  })
})
