/**
 * The routes for copying tests to another variant: preview, copy, undo,
 * and the history entry a copy saved.
 *
 * Real Mongo (host port 27018; skipped if unreachable), real git in a
 * temporary folder, and the real copy module. The permission middleware is
 * stubbed, so this proves the routes ASK for `testCases.write` (the gate's
 * action is captured), not that the permission matrix refuses a member;
 * that is tested where it lives. Everything else here is the routes' own
 * logic: the workspace and app checks, the production name check, the
 * blocked answer, the audit rows, and the history marking.
 */
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-copy-routes'

const state = { workspaceId: 'ws-a' }
const requestedActions: string[] = []

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: (action: string) => {
    requestedActions.push(action)
    return (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan', isSuperadmin: false } as never
      ;(req as unknown as { workspaceId: string }).workspaceId = state.workspaceId
      next()
    }
  },
}))

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

let server: Server
let baseUrl = ''

beforeAll(async () => {
  if (!available) return
  const { default: router } = await import('@server/routes/testCases.js')
  const app = express()
  app.use(express.json())
  app.use('/api/test-cases', (req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = state.workspaceId
    next()
  }, router)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  if (!available) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

async function post(p: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => ({})) }
}

/** App 1 with Local (one test) and Hosted dev and Production (empty); app 2
 * with its own variant, in the same workspace. */
async function seed(): Promise<void> {
  const db = mongoose.connection.db!
  await db.collection('applications').insertMany([
    { _id: 'app-1' as never, workspaceId: 'ws-a', name: 'Demo Shop' },
    { _id: 'app-2' as never, workspaceId: 'ws-a', name: 'Other app' },
  ])
  await db.collection('variants').insertMany([
    { _id: 'v-local' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Local', status: 'development', baseUrl: 'http://localhost' },
    { _id: 'v-dev' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Hosted dev', status: 'development', baseUrl: 'https://dev.example.test' },
    { _id: 'v-prod' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Production', status: 'production', baseUrl: 'https://example.test' },
    { _id: 'v-other' as never, workspaceId: 'ws-a', applicationId: 'app-2', name: 'Other', status: 'development', baseUrl: 'https://other.example.test' },
  ])
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { TestScript } = await import('@server/db/models/TestScript.js')
  await TestCase.create({
    _id: 'tc-search', workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'v-local', planId: 'plan-local',
    name: 'Search products', status: 'scripted', type: 'test', file: 'tests/search-products.spec.ts',
  })
  await TestScript.create({
    workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'v-local', testCaseId: 'tc-search', name: 'Search products',
    scriptCode: "// testCaseId=tc-search\n// DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.\n\nawait readData('tc-search')\n",
    hash: 'h-search', createdByRunId: 'run-seed',
  })
}

beforeEach(async () => {
  if (!available) return
  state.workspaceId = 'ws-a'
  process.env.OTTOTESTER_STATE_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'test-copy-routes-'))
  await mongoose.connection.db!.dropDatabase()
  // The copy record's unique target index, as startup builds it.
  const { TestCopy } = await import('@server/db/models/TestCopy.js')
  await TestCopy.syncIndexes()
  await seed()
})

const auditRows = () => mongoose.connection.collection('auditEvents').find({}).toArray()

describe.skipIf(!available)('copying tests to another variant over the API', () => {
  it('asks for testCases.write', () => {
    expect(requestedActions.filter(a => a === 'testCases.write').length).toBeGreaterThanOrEqual(5)
  })

  it('previews and copies, writing one audit row named by the copy', async () => {
    const preview = await post('/api/test-cases/app-1/v-local/copy-to/v-dev/preview')
    expect(preview.status).toBe(200)
    expect(preview.body).toMatchObject({ copyCount: 1, newTests: [{ sourceId: 'tc-search' }], blocks: [] })

    const copied = await post('/api/test-cases/app-1/v-local/copy-to/v-dev')
    expect(copied.status).toBe(200)
    expect(copied.body).toMatchObject({ added: 1, replaced: 0, copyId: expect.any(String) })
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'testCases.copied', result: 'success', targetType: 'test_copy', targetId: copied.body.copyId })
    expect(rows[0]!.after).toMatchObject({ beforeVersion: expect.any(String), addedTestCaseIds: [expect.any(String)] })
  })

  it("leaves the source variant's address out of the copied script", async () => {
    const { TestCase } = await import('@server/db/models/TestCase.js')
    const { TestScript } = await import('@server/db/models/TestScript.js')
    await TestScript.updateOne({ testCaseId: 'tc-search' }, { $set: { scriptCode: "// testCaseId=tc-search\n// DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.\n\ntest('t', async ({ page }) => {\n  await page.goto('http://localhost/search')\n  await expect(page).toHaveURL(/http:\\/\\/localhost\\/search/)\n})\n" } })

    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-dev')).status).toBe(200)

    const copy = await TestCase.findOne({ variantId: 'v-dev' }).lean()
    const code = (await TestScript.findOne({ testCaseId: copy!._id }).lean())!.scriptCode
    expect(code).toContain("page.goto(appUrl('/search'))")
    expect(code).toContain(String.raw`toHaveURL(appUrl(/\/search/))`)
    expect(code).not.toContain('localhost')
  })

  it("marks the copy's entry in a copied test's history, and undoes it with an audit row", async () => {
    const copied = await post('/api/test-cases/app-1/v-local/copy-to/v-dev')
    const { TestCase } = await import('@server/db/models/TestCase.js')
    const copy = await TestCase.findOne({ variantId: 'v-dev' }).lean()

    const history = await (await fetch(`${baseUrl}/api/test-cases/${copy!._id}/history`)).json() as Array<{ message: string; copyId?: string; copyUndoable?: boolean }>
    expect(history[0]).toMatchObject({ message: 'Copied from Local', copyId: copied.body.copyId, copyUndoable: true })

    const undone = await post(`/api/test-cases/copies/${copied.body.copyId}/undo`)
    expect(undone.status).toBe(200)
    expect(undone.body).toEqual({ restored: 0, removed: 1, kept: [] })
    expect(await TestCase.countDocuments({ variantId: 'v-dev' })).toBe(0)
    expect((await auditRows()).map(r => r.action)).toEqual(['testCases.copied', 'testCases.copy_undone'])

    const again = await post(`/api/test-cases/copies/${copied.body.copyId}/undo`)
    expect(again.status).toBe(409)
  })

  it('refuses an Undo while another copy into the variant is writing, and says so', async () => {
    const copied = await post('/api/test-cases/app-1/v-local/copy-to/v-dev')
    await mongoose.connection.collection('testcopies').insertOne({
      _id: 'copy-going' as never, workspaceId: 'ws-a', applicationId: 'app-1', sourceVariantId: 'v-local', targetVariantId: 'v-dev',
      copiedByUserId: 'u-1', status: 'copying', activeTargetVariantId: 'v-dev', addedTestCaseIds: [], createdSuiteIds: [],
      replaced: [], createdAt: new Date(), updatedAt: new Date(),
    })
    const res = await post(`/api/test-cases/copies/${copied.body.copyId}/undo`)
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('Another copy into that variant is still going. Undo when it finishes.')
    // The refused Undo is audited as a failure, as every refused action is.
    expect((await auditRows()).map(r => [r.action, r.result])).toEqual([
      ['testCases.copied', 'success'],
      ['testCases.copy_undone', 'failure'],
    ])
  })

  it('refuses a variant of another app, and the same variant, with no audit row', async () => {
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-other/preview')).status).toBe(404)
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-other')).status).toBe(404)
    expect((await post('/api/test-cases/app-2/v-local/copy-to/v-dev')).status).toBe(404)
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-local')).status).toBe(400)
    expect(await auditRows()).toHaveLength(0)
  })

  it('refuses another workspace', async () => {
    state.workspaceId = 'ws-b'
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-dev')).status).toBe(404)
    const copiedInA = await (async () => { state.workspaceId = 'ws-a'; return post('/api/test-cases/app-1/v-local/copy-to/v-dev') })()
    state.workspaceId = 'ws-b'
    expect((await post(`/api/test-cases/copies/${copiedInA.body.copyId}/undo`)).status).toBe(404)
  })

  it("needs a production variant's name typed", async () => {
    const without = await post('/api/test-cases/app-1/v-local/copy-to/v-prod')
    expect(without.status).toBe(400)
    expect(without.body.error).toBe('Type Production to confirm copying into it.')
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-prod', { confirmName: 'production' })).status).toBe(400)
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-prod', { confirmName: 'Production' })).status).toBe(200)
  })

  it('answers a blocked copy with its blocks, and no audit row', async () => {
    await mongoose.connection.collection('testruns').insertOne({ _id: 'run-1' as never, workspaceId: 'ws-a', applicationId: 'app-1', variantId: 'v-dev', status: 'running' })
    const res = await post('/api/test-cases/app-1/v-local/copy-to/v-dev')
    expect(res.status).toBe(409)
    expect(res.body.blocks).toEqual([{ kind: 'runGoing' }])
    expect(await auditRows()).toHaveLength(0)
  })

  it('refuses picked tests sent as anything but a list of ids', async () => {
    expect((await post('/api/test-cases/app-1/v-local/copy-to/v-dev/preview', { testCaseIds: 'tc-search' })).status).toBe(400)
  })
})
