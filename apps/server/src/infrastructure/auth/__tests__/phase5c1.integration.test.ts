/**
 * Integration test for workspace soft-delete
 * + middleware 410 + idempotency.
 *
 * Round-trips signup → org create → workspace create → soft-delete →
 * confirm 410 paths against a real Mongo instance and a real Better
 * Auth handler. Mirrors the phase5a test's scaffolding pattern (skip
 * when Mongo is unreachable, isolated DB dropped after each run).
 *
 * What this catches that unit tests miss:
 *   - Workspace.deletedAt actually persists and survives a re-fetch
 *   - softDeleteWorkspace is idempotent (second call doesn't reset
 *     the timestamp — that would shrink the recovery window)
 *   - GET /api/workspaces hides soft-deleted entries
 *   - GET /api/workspaces/me skips soft-deleted entries
 *   - GET /api/workspaces/:id returns 410 (not 404) after delete
 *   - DELETE response shape doesn't include a fake deletedAt timestamp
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

const TEST_DB = 'ottotester-phase5c1-test'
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

  process.env.BETTER_AUTH_SECRET = Buffer.alloc(32, 'y').toString('base64')
  process.env.BETTER_AUTH_URL = 'http://localhost:0'
  process.env.DISABLE_EMAIL_VERIFICATION = 'true'
  process.env.NODE_ENV = 'development'
  process.env.CORS_ORIGINS = 'http://localhost:8090'

  await mongoose.connection.db!.dropDatabase()

  const auth = createBetterAuth()
  try {
    setAuthSingleton(auth)
  } catch {
    /* already initialized in another test in the same vitest process */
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

describe.skipIf(!mongoReachable)('Phase 5c-1 — workspace soft-delete flow', () => {
  const credentials = {
    email: 'phase5c1@example.test',
    password: 'p@ssw0rd-5c1',
    name: '5c1 Tester',
  }

  let cookie = ''
  let orgId = ''
  let workspaceId = ''
  let secondWorkspaceId = ''

  it('signs up, creates an org, creates two workspaces (setup)', async () => {
    const signup = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(credentials),
    })
    expect(signup.status).toBe(200)
    cookie = signup.headers.get('set-cookie')!.split(';')[0]

    // Self-serve POST /api/orgs was removed; provisioning is admin-
    // tier (unit-tested in adminOrgs.test.ts). Use the test helper
    // that calls Better Auth directly — same end state, no HTTP
    // dance with superadmin promotion required.
    const me = await fetch(`${baseURL}/api/me`, { headers: { cookie } })
    const meBody = (await me.json()) as { user: { id: string } }
    const created = await createOrgForTest({
      cookie,
      userId: meBody.user.id,
      name: 'Test Co',
    })
    orgId = created.orgId

    const ws1 = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Marketing' }),
    })
    expect(ws1.status).toBe(201)
    workspaceId = ((await ws1.json()) as { _id: string })._id

    const ws2 = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Sales' }),
    })
    expect(ws2.status).toBe(201)
    secondWorkspaceId = ((await ws2.json()) as { _id: string })._id
  })

  it('DELETE /api/workspaces/:wid soft-deletes and returns { ok: true } only', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; deletedAt?: string }
    expect(body.ok).toBe(true)
    // The response no longer echoes a synthesized timestamp; the
    // persisted state is the source of truth (read it via list/find).
    expect(body.deletedAt).toBeUndefined()
  })

  it('persists deletedAt on the workspace document', async () => {
    const doc = await mongoose.connection.db!.collection('workspaces').findOne({ _id: workspaceId } as never)
    expect(doc).toBeTruthy()
    expect(doc!.deletedAt).toBeInstanceOf(Date)
  })

  it('softDeleteWorkspace is idempotent — second DELETE does not reset deletedAt', async () => {
    const before = await mongoose.connection.db!.collection('workspaces').findOne({ _id: workspaceId } as never)
    const firstStamp = (before!.deletedAt as Date).getTime()

    // Wait long enough that a non-idempotent implementation would
    // produce a different millisecond reading.
    await new Promise(r => setTimeout(r, 25))

    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    // requireWorkspaceMember returns 410 because the workspace is
    // already soft-deleted — that's the expected idempotent outcome
    // from a route perspective. The repository's own filter
    // (`{ _id, deletedAt: null }`) means the underlying $set never
    // fires regardless. Either way, the timestamp must be unchanged.
    expect(res.status).toBe(410)

    const after = await mongoose.connection.db!.collection('workspaces').findOne({ _id: workspaceId } as never)
    expect((after!.deletedAt as Date).getTime()).toBe(firstStamp)
  })

  it('GET /api/workspaces hides the soft-deleted workspace', async () => {
    const res = await fetch(`${baseURL}/api/workspaces`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const list = (await res.json()) as Array<{ _id: string }>
    const ids = list.map(w => w._id)
    expect(ids).toContain(secondWorkspaceId)
    expect(ids).not.toContain(workspaceId)
  })

  it('GET /api/workspaces/me returns the surviving workspace, not the deleted one', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/me`, { headers: { cookie } })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { _id: string }
    expect(body._id).toBe(secondWorkspaceId)
  })

  it('GET /api/workspaces/:wid returns 410 for the deleted workspace', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}`, { headers: { cookie } })
    expect(res.status).toBe(410)
  })

  it('GET /api/workspaces/me 404s when ALL workspaces are deleted', async () => {
    // Soft-delete the second workspace too. Now the user has an
    // active org but no live workspaces.
    const res = await fetch(`${baseURL}/api/workspaces/${secondWorkspaceId}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    expect(res.status).toBe(200)

    const me = await fetch(`${baseURL}/api/workspaces/me`, { headers: { cookie } })
    expect(me.status).toBe(404)
  })
})
