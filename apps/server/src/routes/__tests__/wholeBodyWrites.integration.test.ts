/**
 * Writes that used to save a whole request body, and the readers that
 * trusted what they saved, against real Mongo with two workspaces.
 *
 * Each route is sent a field that points at the other workspace, or that
 * only the server should set, and must refuse it or ignore it and save
 * nothing of it. Each reader is handed a record saved the old way (the
 * shape such a write left before the fix) and must not let it reach the
 * other workspace. The repositories are real, so "saves nothing" and
 * "not used" are read back from the database.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

process.env.MASTER_KEY ??= Buffer.alloc(32, 'k').toString('base64')

function signedIn(req: Request) {
  const r = req as unknown as Record<string, unknown>
  r.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
  r.org = { _id: 'org-1' }
  r.workspaceId = String((req.params as Record<string, string>).workspaceId ?? r.workspaceId)
  r.workspaceRole = 'admin'
}
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
    signedIn(req)
    next()
  },
  requireWorkspaceMember: (req: Request, _res: ExpressResponse, next: NextFunction) => {
    signedIn(req)
    next()
  },
}))
vi.mock('@server/infrastructure/audit/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/audit/index.js')>()),
  auditedAction: async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}))
// The git sync after a script edit; whether it ran, and for which test, is
// what's checked.
const gitSync = vi.hoisted(() => vi.fn(async () => ({ committed: true })))
vi.mock('@server/infrastructure/git/appRepo.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/git/appRepo.js')>()),
  upsertCanonicalOnMain: gitSync,
}))
vi.mock('@server/infrastructure/web/favicon.js', () => ({ resolveFavicon: async () => '' }))

const testScriptsRouter = (await import('@server/routes/testScripts.js')).default
const testDataRouter = (await import('@server/routes/testData.js')).default
const testPlansRouter = (await import('@server/routes/testPlans.js')).default
const schedulesRouter = (await import('@server/routes/scheduledRuns.js')).default
const variantsRouter = (await import('@server/routes/variants.js')).default
const scriptRepo = await import('@server/domain/testScripts/scriptRepository.js')
const { getCredentials, findCredentialByRole } = await import('@server/domain/credentials/credentialsRepository.js')
const { testCaseRepo } = await import('@server/domain/testCases/caseRepository.js')
const { withPrerequisiteScripts, unreadPrerequisiteMessage, findUnreadPrerequisiteCutOffs } = await import('@server/application/pipeline/runArtifacts.js')

const TEST_DB = 'ottotester-whole-body-writes-integration'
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

const col = (name: string) => mongoose.connection.db!.collection(name)
const now = new Date(Date.UTC(2026, 0, 1))

/** Two workspaces, each with an app, a variant, a test, its script and a
 * prerequisite test with its own script. */
async function seed() {
  for (const [ws, n] of [['ws-1', '1'], ['ws-2', '2']] as const) {
    await col('applications').insertOne({ _id: `app-${n}`, workspaceId: ws, name: `App ${n}`, createdAt: now, updatedAt: now } as never)
    await col('variants').insertOne({
      _id: `var-${n}`, workspaceId: ws, applicationId: `app-${n}`, name: `Prod ${n}`, baseUrl: `https://s${n}.example.test`,
      createdAt: now, updatedAt: now,
    } as never)
    for (const [id, extra] of [
      [`pre-${n}`, { stateId: 'employee:exists', file: `tests/pre-${n}.spec.ts` }],
      [`tc-${n}`, { file: `tests/tc-${n}.spec.ts`, dependencies: [] as string[] }],
    ] as const) {
      await col('testcases').insertOne({
        _id: id, workspaceId: ws, applicationId: `app-${n}`, variantId: `var-${n}`, planId: `plan-${n}`,
        name: `Test ${id}`, type: 'test', status: 'scripted', createdAt: now, updatedAt: now, ...extra,
      } as never)
      await col('testscripts').insertOne({
        _id: `sc-${id}`, workspaceId: ws, applicationId: `app-${n}`, variantId: `var-${n}`, testCaseId: id,
        name: `Test ${id}`, scriptCode: `// ${id} own code`, hash: `h-${id}`, createdByRunId: 'run-0',
        createdAt: now, updatedAt: now,
      } as never)
    }
  }
}

let server: ReturnType<typeof createServer>
let base = ''

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  const scoped = '/api/workspaces/:workspaceId'
  app.use(`${scoped}/test-scripts`, testScriptsRouter)
  app.use(`${scoped}/test-data`, testDataRouter)
  app.use(`${scoped}/test-plans`, testPlansRouter)
  app.use(`${scoped}/scheduled-runs`, schedulesRouter)
  app.use(`${scoped}/variants`, variantsRouter)
  return app
}

async function send(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown) {
  const res = await fetch(`${base}/api/workspaces/ws-1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe.skipIf(!reachable)('whole-body writes and the readers that trusted them', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    gitSync.mockClear()
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  describe('editing a test script', () => {
    it("refuses a change to the script's test, and leaves the script as it was", async () => {
      const res = await send('PUT', '/test-scripts/sc-tc-1', { testCaseId: 'tc-2', scriptCode: '// pushed' })
      expect(res.status).toBe(400)
      const stored = await col('testscripts').findOne({ _id: 'sc-tc-1' as never })
      expect(stored).toMatchObject({ testCaseId: 'tc-1', scriptCode: '// tc-1 own code' })
      expect(gitSync).not.toHaveBeenCalled()
    })

    it('saves a change to the code alone, and syncs it', async () => {
      const res = await send('PUT', '/test-scripts/sc-tc-1', { scriptCode: '// edited' })
      expect(res.status).toBe(200)
      expect((await col('testscripts').findOne({ _id: 'sc-tc-1' as never }))?.scriptCode).toBe('// edited')
      expect(gitSync).toHaveBeenCalledOnce()
    })

    // A script saved the old way: in ws-1, naming ws-2's test.
    it("doesn't sync another workspace's test for a script saved the old way", async () => {
      await col('testscripts').updateOne({ _id: 'sc-tc-1' as never }, { $set: { testCaseId: 'tc-2' } })
      expect((await send('PUT', '/test-scripts/sc-tc-1', { scriptCode: '// edited' })).status).toBe(200)
      expect(gitSync).not.toHaveBeenCalled()
    })
  })

  describe('reading a test\'s script by test id', () => {
    beforeEach(async () => {
      // Saved the old way: a script in ws-1 naming ws-2's test.
      await col('testscripts').insertOne({
        _id: 'sc-pushed', workspaceId: 'ws-1', applicationId: 'app-2', variantId: 'var-2', testCaseId: 'tc-2',
        name: 'pushed', scriptCode: '// pushed from ws-1', hash: 'h-pushed', createdByRunId: 'run-0', createdAt: now, updatedAt: now,
      } as never)
    })

    it("gives a run only the test's own workspace's script", async () => {
      const scripts = await scriptRepo.findByTestCaseIds(['tc-2'])
      expect(scripts.map((s) => s._id)).toEqual(['sc-tc-2'])
    })

    it('gives the git sync and single reads the same', async () => {
      expect((await scriptRepo.findScriptCodeByTestCaseId('tc-2'))?.scriptCode).toBe('// tc-2 own code')
      expect((await scriptRepo.findByTestCaseId('tc-2'))?._id).toBe('sc-tc-2')
    })

    // The checkpoint resumers read by variant, and the app repository's
    // materializer by app.
    it("gives reads by variant and by app only that workspace's scripts", async () => {
      expect((await scriptRepo.findByVariant('var-2')).map((s) => s._id).sort()).toEqual(['sc-pre-2', 'sc-tc-2'])
      expect((await scriptRepo.findByApplication('app-2')).map((s) => s._id).sort()).toEqual(['sc-pre-2', 'sc-tc-2'])
    })

    it("doesn't sync another workspace's test when such a script is deleted", async () => {
      expect(await testCaseRepo.deleteScriptById('ws-1', 'sc-pushed')).toBe(true)
      expect(gitSync).not.toHaveBeenCalled()
      expect(await col('testscripts').countDocuments({ _id: 'sc-pushed' as never })).toBe(0)
    })
  })

  describe("a variant's logins", () => {
    const login = [{ id: 'login-1', role: 'admin', label: 'Admin', steps: [{ name: 'default', method: 'basic', username: 'u', password: 'p' }] }]

    it("refuses a save for another workspace's variant, and creates no record", async () => {
      const res = await send('PUT', '/test-data/var-2/credentials', login)
      expect(res).toEqual({ status: 404, body: { error: 'Variant not found' } })
      expect(await col('testdata').countDocuments({})).toBe(0)
    })

    it("refuses a read of another workspace's variant", async () => {
      expect((await send('GET', '/test-data/var-2')).status).toBe(404)
    })

    it("still saves this workspace's variant's logins", async () => {
      expect((await send('PUT', '/test-data/var-1/credentials', login)).status).toBe(200)
      expect(await getCredentials('var-1')).toHaveLength(1)
    })

    // Saved the old way: a record in ws-1 under ws-2's variant id.
    it("doesn't give another workspace's variant a record saved under its id", async () => {
      await col('testdata').insertOne({ _id: 'var-2', workspaceId: 'ws-1', credentials: login } as never)
      expect(await getCredentials('var-2')).toEqual([])
      // The sign-in tools read a login through this, for the browser to type.
      expect(await findCredentialByRole('var-2', 'admin')).toBeNull()
    })
  })

  describe("a test's prerequisites", () => {
    const path = '/test-plans/app-1/var-1/test-case/tc-1'

    it("refuses a prerequisite from another workspace, and leaves the test's as they were", async () => {
      const res = await send('PATCH', path, { dependencies: ['pre-2'] })
      expect(res.status).toBe(404)
      expect((await col('testcases').findOne({ _id: 'tc-1' as never }))?.dependencies).toEqual([])
    })

    it('saves a prerequisite of the same variant', async () => {
      expect((await send('PATCH', path, { dependencies: ['pre-1'] })).status).toBe(200)
      expect((await col('testcases').findOne({ _id: 'tc-1' as never }))?.dependencies).toEqual(['pre-1'])
    })

    // Saved the old way: ws-1's test requires ws-2's prerequisite.
    it("leaves out of a run a test whose saved prerequisite is another workspace's, and runs its script nowhere", async () => {
      await col('testcases').updateOne({ _id: 'tc-1' as never }, { $set: { dependencies: ['pre-2'] } })
      const own = await scriptRepo.findByTestCaseIds(['tc-1'])
      const result = await withPrerequisiteScripts(own)
      expect(result.scripts.map((s) => s.testCaseId)).toEqual([])
      expect(result.unreadPrerequisiteCutOffs).toBe(1)
      expect(unreadPrerequisiteMessage(1)).not.toContain('pre-2')
    })

    // Resume's pick (its retries included) and the test writer leave these
    // out before writing anything, through the same finder.
    it('finds such a test for Resume and the test writer, and keeps an independent one', async () => {
      await col('testcases').updateOne({ _id: 'tc-1' as never }, { $set: { dependencies: ['pre-2'] } })
      const cut = await findUnreadPrerequisiteCutOffs([{ _id: 'tc-1' }, { _id: 'pre-1' }])
      expect(cut).toEqual([{ testCaseId: 'tc-1' }])
    })

    it('still adds a prerequisite of its own workspace to the run', async () => {
      await col('testcases').updateOne({ _id: 'tc-1' as never }, { $set: { dependencies: ['pre-1'] } })
      const result = await withPrerequisiteScripts(await scriptRepo.findByTestCaseIds(['tc-1']))
      expect(result.scripts.map((s) => s.testCaseId).sort()).toEqual(['pre-1', 'tc-1'])
      expect(result.unreadPrerequisiteCutOffs).toBe(0)
    })
  })

  describe('a schedule', () => {
    beforeEach(async () => {
      await col('runtemplates').insertOne({
        _id: 'tpl-sched', workspaceId: 'ws-1', variantId: 'var-1', kind: 'replay', pool: 'scheduler',
        name: 'Nightly', browser: 'chromium', createdAt: now, updatedAt: now,
      } as never)
    })
    const schedule = {
      variantId: 'var-1', templateId: 'tpl-sched', templateName: 'Nightly', frequency: 'daily',
      cronExpression: '0 2 * * *', timezone: 'UTC', startDate: '2026-01-01T00:00:00Z',
    }

    it('refuses a create or an update carrying the alert recipient or the scheduler\'s fields', async () => {
      expect((await send('POST', '/scheduled-runs', { ...schedule, lockedUntil: '2099-01-01T00:00:00Z' })).status).toBe(400)
      const created = await send('POST', '/scheduled-runs', schedule)
      expect(created.status).toBe(201)
      const id = String(created.body._id)
      const res = await send('PUT', `/scheduled-runs/${id}`, { createdBy: 'someone-else' })
      expect(res).toEqual({ status: 400, body: { error: "'createdBy' is set by OttoTester and can't be sent." } })
      expect((await col('scheduledruns').findOne({ _id: id as never }))?.createdBy).toBe('u-1')
    })

    it('still saves an edit of its own fields', async () => {
      const created = await send('POST', '/scheduled-runs', schedule)
      const id = String(created.body._id)
      expect((await send('PUT', `/scheduled-runs/${id}`, { templateName: 'Nightly smoke' })).status).toBe(200)
      expect((await col('scheduledruns').findOne({ _id: id as never }))?.templateName).toBe('Nightly smoke')
    })
  })

  describe('creating a variant', () => {
    it("uses the server's own id, whatever the body says", async () => {
      const res = await send('POST', '/variants', { _id: 'var-chosen', applicationId: 'app-1', name: 'Staging', baseUrl: 'https://st.example.test' })
      expect(res.status).toBe(201)
      expect(res.body._id).not.toBe('var-chosen')
      expect(await col('variants').countDocuments({ _id: 'var-chosen' as never })).toBe(0)
    })
  })
})
