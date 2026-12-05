/**
 * The route for importing Test Data from another variant.
 *
 * Real Mongo (host port 27018; skipped if unreachable), a real file store
 * in a temporary folder, and the real import module. The permission
 * middleware is stubbed, so this proves the route ASKS for
 * `testData.write` (the gate's action is captured), not that the
 * permission matrix refuses a member; that is tested where it lives.
 * Everything else is the route's own logic: copying credentials only for a
 * member who may save them, the workspace and app checks, and the typed
 * name for a production variant.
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

process.env.MASTER_KEY = Buffer.alloc(32, 'k').toString('base64')

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-import-data-route'
const ORG = 'b1b2c3d4-0000-4000-8000-00000000000b'

const state = { workspaceId: 'ws-a', role: 'tester' }
const requestedActions: string[] = []

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: (action: string) => {
    requestedActions.push(action)
    return (req: Request, _res: Response, next: NextFunction) => {
      req.user = { id: 'u-1', email: 'casey@example.test', name: 'Casey Morgan', isSuperadmin: false } as never
      ;(req as unknown as { workspaceId: string }).workspaceId = state.workspaceId
      ;(req as unknown as { workspaceRole: string }).workspaceRole = state.role
      ;(req as unknown as { org: { _id: string } }).org = { _id: ORG }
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
  process.env.SHARED_SET_FILE_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'import-route-'))
  const { resetSharedSetFileStoreForTests } = await import('@server/infrastructure/runArtifacts/index.js')
  resetSharedSetFileStoreForTests()
  await mongoose.connection.dropDatabase()
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  await TestDataSet.syncIndexes()
  const { default: router } = await import('@server/routes/testData.js')
  const app = express()
  app.use(express.json())
  app.use('/api/test-data', (req, _res, next) => {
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

/** App 1 with Local (one set, one credential), Hosted dev (empty) and
 * Production (one set); app 2 with its own variant; and a variant in
 * another workspace. */
beforeEach(async () => {
  if (!available) return
  state.workspaceId = 'ws-a'
  state.role = 'tester'
  const db = mongoose.connection.db!
  for (const c of ['testdatasets', 'testdata', 'testcases', 'variants', 'auditEvents']) await db.collection(c).deleteMany({})
  await db.collection('variants').insertMany([
    { _id: 'v-local' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Local', status: 'development', baseUrl: 'http://localhost:3000' },
    { _id: 'v-dev' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Hosted dev', status: 'development', baseUrl: 'https://dev.example.test' },
    { _id: 'v-prod' as never, workspaceId: 'ws-a', applicationId: 'app-1', name: 'Production', status: 'production', baseUrl: 'https://example.test' },
    { _id: 'v-other' as never, workspaceId: 'ws-a', applicationId: 'app-2', name: 'Other', status: 'development', baseUrl: 'https://other.example.test' },
    { _id: 'v-elsewhere' as never, workspaceId: 'ws-b', applicationId: 'app-1', name: 'Elsewhere', status: 'development', baseUrl: 'https://b.example.test' },
  ])
  const { createTestDataSet } = await import('@server/domain/testDataSets/index.js')
  await createTestDataSet({ workspaceId: 'ws-a', variantId: 'v-local', applicationId: 'app-1', name: 'Customers', createdBy: 'u-0' })
  await createTestDataSet({ workspaceId: 'ws-a', variantId: 'v-prod', applicationId: 'app-1', name: 'Real customers', createdBy: 'u-0' })
  const { TestData } = await import('@server/db/models/TestData.js')
  const { encryptSecret } = await import('@server/infrastructure/crypto/secretField.js')
  await TestData.collection.insertOne({
    _id: 'v-local' as never,
    workspaceId: 'ws-a',
    credentials: [{ id: 'c-buyer', roles: ['Buyer'], role: 'Buyer', key: 'Buyer', steps: [{ name: 'default', method: 'basic', username: 'b', password: encryptSecret('pw') }] }],
  })
})

describe.skipIf(!available)('POST /test-data/:variantId/copy-from/:sourceVariantId', () => {
  it('asks for permission to change Test Data', () => {
    expect(requestedActions).toContain('testData.write')
  })

  it('copies the sets and the credentials for a member who may save credentials', async () => {
    const res = await post('/api/test-data/v-dev/copy-from/v-local')

    expect(res.status).toBe(200)
    expect(res.body.sets.map((s: { name: string; kind: string }) => [s.name, s.kind])).toEqual([['Customers', 'copied']])
    expect(res.body.credentials).toEqual([{ id: 'c-buyer', kind: 'added', copiedRoles: ['Buyer'], keptRoles: [] }])
    expect(res.body.credentialsSkipped).toBe(false)
    // Nothing secret goes back.
    expect(JSON.stringify(res.body)).not.toContain('enc:v1:')
  })

  it('copies only the sets for a member who may change Test Data but not credentials', async () => {
    state.role = 'reviewer'

    const res = await post('/api/test-data/v-dev/copy-from/v-local')

    expect(res.status).toBe(200)
    expect(res.body.sets).toHaveLength(1)
    expect(res.body.credentials).toEqual([])
    expect(res.body.credentialsSkipped).toBe(true)
    const { TestData } = await import('@server/db/models/TestData.js')
    expect(await TestData.findById('v-dev').lean()).toBeNull()
  })

  it('refuses a variant of another app, of another workspace, or the same variant', async () => {
    expect((await post('/api/test-data/v-dev/copy-from/v-other')).status).toBe(404)
    expect((await post('/api/test-data/v-other/copy-from/v-local')).status).toBe(404)
    expect((await post('/api/test-data/v-dev/copy-from/v-elsewhere')).status).toBe(404)
    expect((await post('/api/test-data/v-dev/copy-from/v-dev')).status).toBe(400)
    const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
    expect(await TestDataSet.countDocuments({ variantId: { $in: ['v-dev', 'v-other'] } })).toBe(0)
  })

  it("imports from a production variant only with that variant's name typed", async () => {
    const missing = await post('/api/test-data/v-dev/copy-from/v-prod')
    expect(missing.status).toBe(400)
    expect(missing.body.code).toBe('confirmName')
    expect((await post('/api/test-data/v-dev/copy-from/v-prod', { confirmName: 'production' })).status).toBe(400)

    const typed = await post('/api/test-data/v-dev/copy-from/v-prod', { confirmName: 'Production' })

    expect(typed.status).toBe(200)
    expect(typed.body.sets.map((s: { name: string }) => s.name)).toEqual(['Real customers'])
  })

  it('needs no typed name to import into a production variant', async () => {
    const res = await post('/api/test-data/v-prod/copy-from/v-local')
    expect(res.status).toBe(200)
  })
})
