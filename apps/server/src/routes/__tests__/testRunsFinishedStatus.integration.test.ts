/**
 * `PUT /api/test-runs/:id` against real Mongo: a run that has ended keeps
 * its status.
 *
 * The browser used to save a run as failed when it lost its live
 * connection, including runs the server had already finished. The guard
 * lives in the repository write (a filter on the update itself), so only
 * a real database shows whether it holds. A mocked model would accept
 * any filter.
 */
import express from 'express'
import mongoose from 'mongoose'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response, NextFunction } from 'express'

vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspacePermission: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

const TEST_DB = 'ottotester-run-finished-status-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`
const WS = 'ws-finished-status'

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
let server: Server
let baseUrl = ''

beforeAll(async () => {
  if (!mongoReachable) return
  const { default: router } = await import('@server/routes/testRuns.js')
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = WS
    next()
  })
  app.use('/api/test-runs', router)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/test-runs`
})

afterAll(async () => {
  if (!mongoReachable) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const startedAt = new Date('2026-10-17T10:00:00.000Z')

async function seed(id: string, status: 'running' | 'completed' | 'failed' | 'cancelled') {
  const { TestRun } = await import('@server/db/models/TestRun.js')
  await TestRun.create({
    _id: id, workspaceId: WS, applicationId: 'app-1', variantId: 'v-1', templateId: 't-1',
    status, startedAt, duration: 120_000,
  })
}

async function stored(id: string) {
  const { TestRun } = await import('@server/db/models/TestRun.js')
  return TestRun.findById(id).lean()
}

function put(id: string, body: Record<string, unknown>) {
  return fetch(`${baseUrl}/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe.skipIf(!mongoReachable)('PUT /api/test-runs/:id on a finished run', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.collection('testruns').deleteMany({})
  })

  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    it(`refuses to change the status of a ${status} run, and leaves it as it was`, async () => {
      await seed('run-done', status)
      const other = status === 'failed' ? 'cancelled' : 'failed'

      const res = await put('run-done', { status: other, logs: [] })

      expect(res.status).toBe(409)
      const run = await stored('run-done')
      expect(run?.status).toBe(status)
      expect(run?.duration).toBe(120_000)
    })
  }

  it('still changes the status of a run that has not ended', async () => {
    await seed('run-live', 'running')

    const res = await put('run-live', { status: 'cancelled' })

    expect(res.status).toBe(200)
    expect((await stored('run-live'))?.status).toBe('cancelled')
  })

  it('accepts the same status a finished run already has', async () => {
    await seed('run-done', 'cancelled')

    const res = await put('run-done', { status: 'cancelled' })

    expect(res.status).toBe(200)
  })

  // The screen marks a run failed or canceled; every other status comes
  // from the run itself.
  it('refuses a status a person may not set, and leaves the run as it was', async () => {
    await seed('run-live', 'running')

    const res = await put('run-live', { status: 'completed' })

    expect(res.status).toBe(400)
    expect((await stored('run-live'))?.status).toBe('running')
  })

  // The screen sends the whole run back; only its status is saved. A run's
  // variant and run token above all are the server's.
  it('saves the status only, ignoring every other field it is sent', async () => {
    await seed('run-live', 'running')

    const res = await put('run-live', {
      status: 'cancelled',
      additionalInstructions: 'note',
      variantId: 'var-other',
      subprocessToken: 'chosen-by-caller',
    })

    expect(res.status).toBe(200)
    const run = await mongoose.connection.db!.collection('testruns').findOne({ _id: 'run-live' as never })
    expect(run?.status).toBe('cancelled')
    expect(run?.additionalInstructions).toBeUndefined()
    expect(run?.variantId).not.toBe('var-other')
    expect(run?.subprocessToken).not.toBe('chosen-by-caller')
  })

  it('refuses a patch that wraps the status in a database command', async () => {
    await seed('run-done', 'completed')

    const res = await put('run-done', { $set: { status: 'failed' } })

    expect(res.status).toBe(400)
    expect((await stored('run-done'))?.status).toBe('completed')
  })

  it('answers 404 for a run that does not exist', async () => {
    const res = await put('run-missing', { status: 'failed' })
    expect(res.status).toBe(404)
  })
})
