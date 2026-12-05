/**
 * A run keeps to its run setup's workspace (`buildRunRequest`), against
 * real Mongo.
 *
 * Every way of starting a run reads the setup's variant, app and suite by
 * id, without a workspace filter, and files and bills the run under the
 * variant's workspace. These rows are saved the way only a hand-written
 * request could before the routes checked them: a setup naming another
 * workspace's variant, a suite listing another workspace's tests, saved
 * picks from another workspace. Each must stay out of the run. The start
 * goes through the real v1 route, so "refused" means its answer and the
 * runs collection, not a mocked builder.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pass = (req: Request, _res: ExpressResponse, next: NextFunction) => {
  ;(req as unknown as { user: unknown }).user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
  next()
}
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: pass,
  requireWorkspaceMember: pass,
  requireWorkspacePermission: () => pass,
}))
// The run itself is not under test: only whether one starts.
const startTestRun = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun,
  assertAgentPromptPresent: () => undefined,
  AgentPromptRequiredError: class AgentPromptRequiredError extends Error {},
}))
const admitRun = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@server/application/runs/admissionGate.js', () => ({
  admitRun,
  runKindFromTestCaseIds: () => 'replay',
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/application/ci/triggerHook.js', () => ({
  onRunStart: async () => undefined,
  onRunTerminal: async () => undefined,
}))

const v1RunsRouter = (await import('@server/routes/v1/runs.js')).default
const { buildRunRequest } = await import('@server/application/runs/buildRunRequest.js')
const { Application } = await import('@server/db/models/Application.js')
const { Variant } = await import('@server/db/models/Variant.js')
const { TestCase } = await import('@server/db/models/TestCase.js')
const { TestSuite } = await import('@server/db/models/TestSuite.js')
const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
const { TestRun } = await import('@server/db/models/TestRun.js')
const { CandidateTest } = await import('@server/db/models/CandidateTest.js')

const TEST_DB = 'ottotester-build-run-workspace-integration'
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

const now = new Date(Date.UTC(2026, 0, 1))

/** Two workspaces, each with an app, a variant, a test and a proposed
 * test. Run setups are added per test. */
async function seed() {
  for (const [ws, n] of [['ws-1', '1'], ['ws-2', '2']] as const) {
    await Application.collection.insertOne({ _id: `app-${n}`, workspaceId: ws, name: `App ${n}`, createdAt: now, updatedAt: now } as never)
    await Variant.collection.insertOne({
      _id: `var-${n}`, workspaceId: ws, applicationId: `app-${n}`, name: `Prod ${n}`,
      baseUrl: `https://site${n}.example.test`, status: 'live', createdAt: now, updatedAt: now,
    } as never)
    await TestCase.collection.insertOne({ _id: `tc-${n}`, workspaceId: ws, applicationId: `app-${n}`, variantId: `var-${n}`, name: `Test ${n}`, createdAt: now } as never)
    await CandidateTest.collection.insertOne({ _id: `cand-${n}`, workspaceId: ws, applicationId: `app-${n}`, active: true, createdAt: now } as never)
  }
}

/** A run setup in ws-1, saved as sent. */
async function setup(id: string, fields: Record<string, unknown>) {
  await RunTemplate.collection.insertOne({
    _id: id, workspaceId: 'ws-1', variantId: 'var-1', kind: 'replay', pool: 'manual',
    name: id, browser: 'chromium', createdAt: now, updatedAt: now, ...fields,
  } as never)
}

let server: ReturnType<typeof createServer>
let base = ''

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  app.use('/api/v1', v1RunsRouter)
  return app
}

async function start(templateId: string) {
  const res = await fetch(`${base}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ templateId }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe.skipIf(!reachable)('a run keeps to its run setup\'s workspace', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    startTestRun.mockClear()
    admitRun.mockClear()
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('starts a run from a setup on its own workspace\'s variant', async () => {
    await setup('tpl-own', { suiteId: '__all__' })
    const res = await start('tpl-own')
    expect(res.status).toBe(202)
    expect(await TestRun.countDocuments({ workspaceId: 'ws-1', variantId: 'var-1' })).toBe(1)
    expect(startTestRun).toHaveBeenCalledOnce()
  })

  it('refuses a setup naming another workspace\'s variant, and creates no run anywhere', async () => {
    await setup('tpl-foreign', { variantId: 'var-2', suiteId: '__all__' })
    const res = await start('tpl-foreign')
    expect(res).toEqual({ status: 404, body: { error: "variant 'var-2' not found" } })
    expect(await TestRun.countDocuments({})).toBe(0)
    expect(admitRun).not.toHaveBeenCalled()
    expect(startTestRun).not.toHaveBeenCalled()
  })

  it('refuses a setup naming another workspace\'s suite', async () => {
    await TestSuite.collection.insertOne({
      _id: 'suite-2', workspaceId: 'ws-2', applicationId: 'app-2', variantId: 'var-1',
      name: 'Theirs', testCaseIds: ['tc-2'], createdAt: now, updatedAt: now,
    } as never)
    await setup('tpl-their-suite', { suiteId: 'suite-2' })
    expect(await start('tpl-their-suite')).toEqual({ status: 404, body: { error: "suite 'suite-2' not found" } })
    expect(await TestRun.countDocuments({})).toBe(0)
  })

  it('runs only the suite\'s tests that are this app\'s', async () => {
    await TestSuite.collection.insertOne({
      _id: 'suite-mixed', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'var-1',
      name: 'Mixed', testCaseIds: ['tc-2', 'tc-1'], createdAt: now, updatedAt: now,
    } as never)
    await setup('tpl-mixed', { suiteId: 'suite-mixed' })
    const built = await buildRunRequest('run-1', { templateId: 'tpl-mixed' })
    expect(built.request.testCaseIds).toEqual(['tc-1'])
  })

  it('refuses a suite with none of this app\'s tests, instead of running all tests', async () => {
    await TestSuite.collection.insertOne({
      _id: 'suite-theirs', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'var-1',
      name: 'Filled from elsewhere', testCaseIds: ['tc-2'], createdAt: now, updatedAt: now,
    } as never)
    await setup('tpl-theirs', { suiteId: 'suite-theirs' })
    const res = await start('tpl-theirs')
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("None of the tests in this suite are in this app. Open the suite and add this app's tests.")
    expect(await TestRun.countDocuments({})).toBe(0)
  })

  it('keeps a setup\'s saved picks to this app', async () => {
    await setup('tpl-gen', {
      kind: 'generation', aiInstructions: 'Test sign-in', maxTestCases: 2,
      pickedCandidateIds: ['cand-2', 'cand-1'],
    })
    const built = await buildRunRequest('run-2', { templateId: 'tpl-gen' })
    expect(built.request.pickedCandidateIds).toEqual(['cand-1'])
  })
})
