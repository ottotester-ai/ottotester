/**
 * `GET /api/workspaces/:workspaceId/test-runs/active`: a workspace's runs
 * that are still going, and no one else's.
 *
 * The Runs page reattaches to the first id this returns. The list it used
 * before answered for every workspace in the caller's organizations, so a
 * user who switched to an empty workspace saw the run of the workspace they
 * had just left. What has to hold:
 *
 * - a member of two workspaces asking about B never gets A's run;
 * - a user who isn't a member gets 403, not an empty list.
 *
 * The router and the membership gate are the real ones, with a real
 * session and real member rows, mounted the way the app mounts them: the
 * gate is what decides which workspace the route answers for. Only the
 * in-memory table of running runs is stood in for, because a run can't be
 * put in it without starting one. The stand-in keeps the real rule: a run
 * is listed when its workspace is in the set it is given.
 *
 * Integration, because the gate reads the session, the organization and
 * the member rows from the database.
 */
import express from 'express'
import http from 'node:http'
import mongoose from 'mongoose'
import { toNodeHandler } from 'better-auth/node'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/** The runs "going" right now, by workspace. Filled in once the
 * workspaces exist. */
const running = vi.hoisted(() => ({ runs: [] as Array<{ id: string; workspaceId: string }> }))

vi.mock('@server/application/pipeline/orchestrator.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRunningTestsInWorkspaces: (allowed: ReadonlySet<string>) =>
    running.runs.filter((r) => allowed.has(r.workspaceId)).map((r) => r.id),
}))

vi.mock('@server/infrastructure/email/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/email/index.js')>('@server/infrastructure/email/index.js')
  return {
    ...actual,
    sendInvitationEmail: vi.fn().mockResolvedValue(undefined),
    sendWelcomeEmail: vi.fn().mockResolvedValue(undefined),
    sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
  }
})

import { createBetterAuth, setAuthSingleton } from '@server/infrastructure/auth/betterAuth.js'
import meRouter from '@server/routes/me.js'
import orgsRouter from '@server/routes/orgs.js'
import testRunsRouter from '@server/routes/testRuns.js'
import { requireWorkspaceMember } from '@server/infrastructure/auth/middleware.js'
import { createOrgForTest } from '@server/infrastructure/auth/__tests__/_orgTestHelper.js'

const TEST_DB = 'ottotester-test-runs-active-test'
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
  try {
    setAuthSingleton(auth)
  } catch {
    /* already set by another test in the same process */
  }

  const app = express()
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/auth/')) return next()
    return express.json()(req, res, next)
  })
  app.all('/api/auth/*splat', toNodeHandler(auth))
  app.use('/api/me', meRouter)
  app.use('/api/orgs', orgsRouter)
  // As index.ts mounts it.
  app.use('/api/workspaces/:workspaceId/test-runs', requireWorkspaceMember, testRunsRouter)

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve())
  })
  baseURL = `http://localhost:${(server.address() as { port: number }).port}`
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

/** Sign a new user up and return their session cookie and id. */
async function signUp(email: string): Promise<{ cookie: string; userId: string }> {
  const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'p@ssw0rd-active-runs', name: email.split('@')[0] }),
  })
  expect(res.status).toBe(200)
  const cookie = res.headers.get('set-cookie')!.split(';')[0]
  const me = (await (await fetch(`${baseURL}/api/me`, { headers: { cookie } })).json()) as { user: { id: string } }
  return { cookie, userId: me.user.id }
}

async function createWorkspace(orgId: string, cookie: string, name: string): Promise<string> {
  const res = await fetch(`${baseURL}/api/orgs/${orgId}/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ name }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { _id: string })._id
}

async function activeRuns(workspaceId: string, cookie: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseURL}/api/workspaces/${workspaceId}/test-runs/active`, { headers: { cookie } })
  return { status: res.status, body: await res.json().catch(() => null) }
}

describe.skipIf(!mongoReachable)('GET /api/workspaces/:workspaceId/test-runs/active', () => {
  let owner = { cookie: '', userId: '' }
  let outsider = { cookie: '', userId: '' }
  let workspaceA = ''
  let workspaceB = ''

  it('sets up: one owner with workspaces A and B, a run going in A, and an outsider', async () => {
    owner = await signUp('active-runs-owner@example.test')
    const { orgId } = await createOrgForTest({ cookie: owner.cookie, userId: owner.userId, name: 'Active Runs Co' })
    workspaceA = await createWorkspace(orgId, owner.cookie, 'Team A')
    workspaceB = await createWorkspace(orgId, owner.cookie, 'Team B')
    running.runs = [{ id: 'run-in-a', workspaceId: workspaceA }]

    // In an organization of their own, so they have a session and an org,
    // but no place in the owner's.
    outsider = await signUp('active-runs-outsider@example.test')
    await createOrgForTest({ cookie: outsider.cookie, userId: outsider.userId, name: 'Elsewhere Co' })
  })

  it("lists A's run for a member asking about A", async () => {
    const res = await activeRuns(workspaceA, owner.cookie)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ runs: ['run-in-a'] })
  })

  it("never lists A's run for the same member asking about B", async () => {
    const res = await activeRuns(workspaceB, owner.cookie)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ runs: [] })
  })

  it('refuses a user who is not a member of the workspace', async () => {
    const res = await activeRuns(workspaceA, outsider.cookie)
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('run-in-a')
  })

  it('refuses a request with no session', async () => {
    const res = await fetch(`${baseURL}/api/workspaces/${workspaceA}/test-runs/active`)
    expect(res.status).toBe(401)
  })
})
