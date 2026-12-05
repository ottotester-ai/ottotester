/**
 * Clearing a Global Admin run budget, against real Mongo.
 *
 * The Budgets page leaves an emptied box out of its save, and the route
 * replaces the whole budgets group with what was sent. A mocked model
 * cannot show whether the old value really leaves the stored document, so
 * this saves through the real route and real Mongoose, then reads the
 * document and the page's read back.
 *
 * Real Mongo on host port 27018; skipped if it cannot be reached. The
 * superadmin gate and the audit log are stubbed, as in
 * `adminAppSettings.test.ts`: neither is what this file is about.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-app-settings-budgets-test'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
  requireSuperadmin: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'sa-1', email: 'sa@x.io', isSuperadmin: true }
    next()
  },
}))
vi.mock('@server/infrastructure/audit/repo.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/audit/repo.js')>(
    '@server/infrastructure/audit/repo.js',
  )
  return { ...actual, auditRepo: { record: vi.fn().mockResolvedValue({}), query: vi.fn() } }
})

const BUDGET_SETTINGS = [
  'MAX_PLANNER_PER_TEST_ITERATIONS',
  'MAX_GENERATOR_PER_TEST_ITERATIONS',
  'MAX_HEALER_PER_ATTEMPT_ITERATIONS',
]

let available = false
// Connected at module load, not in `beforeAll`: `describe.skipIf` reads
// `available` when the file is collected.
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

let server: Server
let url = ''

beforeAll(async () => {
  if (!available) return
  const router = (await import('@server/routes/admin/appSettings.js')).default
  const app = express()
  app.use(express.json())
  app.use('/api/admin/appSettings', router)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/appSettings`
})

afterAll(async () => {
  if (!available) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!available) return
  for (const name of BUDGET_SETTINGS) delete process.env[name]
  await mongoose.connection.collection('appsettings').deleteMany({}).catch(() => {})
})

afterEach(() => {
  for (const name of BUDGET_SETTINGS) delete process.env[name]
})

async function save(defaultRunBudgets: Record<string, number>): Promise<void> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultRunBudgets }),
  })
  expect(res.status).toBe(200)
}

type ReadBody = {
  defaultRunBudgets?: Record<string, number>
  resolved: {
    defaultRunBudgets: Record<string, { value: number | null; source: string }>
    orgDefaultRunBudgets: Record<string, { value: number; source: string }>
  }
}

async function read(): Promise<ReadBody> {
  const res = await fetch(url)
  expect(res.status).toBe(200)
  return (await res.json()) as ReadBody
}

async function storedBudgets(): Promise<unknown> {
  const { AppSettings, APP_SETTINGS_SINGLETON_ID } = await import('@server/db/models/AppSettings.js')
  const doc = (await AppSettings.findById(APP_SETTINGS_SINGLETON_ID).lean()) as { defaultRunBudgets?: unknown } | null
  return doc?.defaultRunBudgets
}

describe.skipIf(!available)('clearing a Global Admin run budget', () => {
  it('removes a cleared box from the stored document, and the read names what is in force instead', async () => {
    process.env.MAX_PLANNER_PER_TEST_ITERATIONS = '30'
    await save({ iterationsPerTestCase: 50, iterationsPerScript: 50, iterationsPerHeal: 7 })
    expect(await storedBudgets()).toEqual({ iterationsPerTestCase: 50, iterationsPerScript: 50, iterationsPerHeal: 7 })

    // What the page sends with the planner and generator boxes emptied.
    await save({ iterationsPerHeal: 7 })

    expect(await storedBudgets()).toEqual({ iterationsPerHeal: 7 })
    const body = await read()
    expect(body.defaultRunBudgets).toEqual({ iterationsPerHeal: 7 })
    expect(body.resolved.defaultRunBudgets.iterationsPerTestCase).toEqual({ value: null, source: 'unset' })
    expect(body.resolved.defaultRunBudgets.iterationsPerScript).toEqual({ value: null, source: 'unset' })
    expect(body.resolved.orgDefaultRunBudgets.iterationsPerTestCase).toMatchObject({ value: 30, source: 'server' })
    expect(body.resolved.orgDefaultRunBudgets.iterationsPerScript).toMatchObject({ value: 50, source: 'builtIn' })
    expect(body.resolved.orgDefaultRunBudgets.iterationsPerHeal).toMatchObject({ value: 7, source: 'globalAdmin' })
  })

  it('removes every value when every box is emptied', async () => {
    await save({ iterationsPerTestCase: 50, iterationsPerScript: 50, iterationsPerHeal: 7 })

    await save({})

    expect(await storedBudgets()).toEqual({})
    const body = await read()
    for (const field of ['iterationsPerTestCase', 'iterationsPerScript', 'iterationsPerHeal']) {
      expect(body.resolved.defaultRunBudgets[field]).toEqual({ value: null, source: 'unset' })
      expect(body.resolved.orgDefaultRunBudgets[field].source).toBe('builtIn')
    }
  })
})
