/**
 * No app route sends an app's saved issue token (`issueTracking`).
 *
 * A leftover from before failed-test issues went through the workspace's
 * GitHub Issues connection: the startup step that moves these tokens keeps
 * one GitHub refused, and the routes used to send it, in plain text, to
 * any member. Runs the real routes against real Mongoose: the list, the
 * single app, and a change that echoes the whole app back. The repository
 * is not mocked, so this covers the schema's `select: false` and JSON
 * rule as the routes actually meet them.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission:
    () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
      ;(req as unknown as { org: { _id: string } }).org = { _id: 'org-default' }
      next()
    },
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({ initOnAppCreate: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@server/infrastructure/issueTracking/index.js', () => ({ getProvider: vi.fn() }))
vi.mock('@server/application/candidateProposer/index.js', () => ({ enqueueProposerForReferenceDoc: vi.fn() }))
vi.mock('@server/domain/candidateTests/index.js', () => ({
  findById: vi.fn(),
  listForApplication: vi.fn(),
  countForApplication: vi.fn().mockResolvedValue(0),
  countCandidatesByReferenceDoc: vi.fn().mockResolvedValue(new Map()),
  createUserCandidate: vi.fn(),
  updateCandidate: vi.fn(),
  softDelete: vi.fn(),
  hardDelete: vi.fn(),
  cascadeApplicationDelete: vi.fn(),
  cascadeReferenceDocDelete: vi.fn(),
  clearProposedForReferenceDoc: vi.fn(),
  clearProposedForApplication: vi.fn(),
  CANDIDATE_TEST_TAGS: [],
}))

const applicationsRouter = (await import('@server/routes/applications.js')).default

const TEST_DB = 'ottotester-applications-issue-token-hidden-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const reachable = await probeMongo()

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const SECRET = 'ghp_leftover_secret_token'
const col = () => mongoose.connection.db!.collection('applications')

let server: ReturnType<typeof createServer>
let base = ''

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  app.use(
    '/api/workspaces/:wid/applications',
    (req, _res, next) => {
      ;(req as Request & { workspaceId?: string }).workspaceId = String(req.params.wid)
      next()
    },
    applicationsRouter,
  )
  return app
}

describe.skipIf(!reachable)('app routes and the saved issue token', () => {
  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertOne({
      _id: 'app-1' as never,
      workspaceId: 'ws-1',
      name: 'Web app',
      description: 'before',
      createdAt: new Date(Date.UTC(2026, 0, 1)),
      updatedAt: new Date(Date.UTC(2026, 0, 1)),
      issueTracking: { provider: 'github', token: SECRET, repo: 'acme/web' },
    })
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/workspaces/ws-1/applications`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('leaves it out of the app list', async () => {
    const res = await fetch(base)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(SECRET)
    const [app] = JSON.parse(text) as Array<Record<string, unknown>>
    expect(app).toMatchObject({ _id: 'app-1', name: 'Web app', description: 'before', candidateTestCount: 0 })
    expect(app).not.toHaveProperty('issueTracking')
  })

  it('leaves it out of a single app', async () => {
    const res = await fetch(`${base}/app-1`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(SECRET)
    const app = JSON.parse(text) as Record<string, unknown>
    expect(app).toMatchObject({ _id: 'app-1', name: 'Web app' })
    expect(app).not.toHaveProperty('issueTracking')
  })

  it('leaves it out of the app a change sends back, and keeps it saved', async () => {
    const res = await fetch(`${base}/app-1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'after' }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(SECRET)
    const app = JSON.parse(text) as Record<string, unknown>
    expect(app).toMatchObject({ _id: 'app-1', description: 'after' })
    expect(app).not.toHaveProperty('issueTracking')
    // Still saved, for the startup step to move.
    expect((await col().findOne({ _id: 'app-1' as never }))?.issueTracking).toMatchObject({ token: SECRET })
  })
})
