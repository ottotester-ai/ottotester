/**
 * A run log line's words come back through the logs route the run log
 * screen reads: saved as data by the log repository, as the run's `log()`
 * saves them, and read from the text only for rows saved before lines
 * carried them.
 *
 * Real Mongo and the real repository, behind the real route. The run
 * lookup and sign-in are stood in for, as in the route's other tests.
 */
import mongoose from 'mongoose'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/application/pipeline/orchestrator.js', () => ({ getRunningTestsInWorkspaces: () => [] }))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  existsByIdInWorkspace: async () => true,
  findOneByIdInWorkspace: async () => ({ variantId: 'var-1', applicationId: 'app-1' }),
}))
vi.mock('@server/application/runs/customerRunView.js', () => ({ toCustomerRun: (r: unknown) => r }))
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()
  return { requirePermission: passthrough, requireWorkspacePermission: passthrough }
})

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-run-log-words-test'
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

const mongoReachable = await probeMongo()
const { testRunLogRepo } = await import('@server/domain/testRuns/runLogRepository.js')
const { TestRunLog } = await import('@server/db/models/TestRunLog.js')
const { runLogLine, runLogWordsFor, notRepairedParts } = await import('@server/application/pipeline/runLogLines.js')

const WORKSPACE = 'ws-run-log-words'
let server: ReturnType<typeof createServer> | null = null
let url = ''

beforeAll(async () => {
  if (!mongoReachable) return
  const mod = await import('@server/routes/testRuns.js')
  const app: Express = express()
  app.use((req, _res, next) => {
    ;(req as unknown as { workspaceId: string }).workspaceId = WORKSPACE
    next()
  })
  app.use('/api/test-runs', mod.default)
  server = createServer(app)
  await new Promise<void>(resolve => server!.listen(0, resolve))
  url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/test-runs`
})

beforeEach(async () => {
  if (mongoReachable) await TestRunLog.deleteMany({})
})

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

async function linesOf(runId: string): Promise<Array<{ message: string; words?: unknown }>> {
  const res = await fetch(`${url}/${runId}/logs`)
  expect(res.status).toBe(200)
  return ((await res.json()) as { logs: Array<{ message: string; words?: unknown }> }).logs
}

describe.skipIf(!mongoReachable)("a run log line's words, through the logs route", () => {
  it('come back as saved with the line', async () => {
    const parts = notRepairedParts({ test: 'Filter loans by date', failedStep: 'Open the loans page', failureKind: 'navigation-error', planSteps: [{ perform: 'Open the loans page' }], tries: ['changed the page address'] })
    await testRunLogRepo.append('run-new', WORKSPACE, 'warn', runLogLine(parts), undefined, 'healer', undefined, runLogWordsFor(parts))
    await testRunLogRepo.append('run-new', WORKSPACE, 'info', 'Planner — using a model', undefined, 'planner')

    const [line, plain] = await linesOf('run-new')
    expect(line!.words).toEqual({ stage: 'repair', result: 'not-repaired', test: 'Filter loans by date', stepNumber: 1, stepWords: 'Open the loans page' })
    expect(plain!.words).toBeUndefined()
  })

  it("keep the words saved with a line, even when its text reads otherwise", async () => {
    const words = { stage: 'write' as const, result: 'not-seen' as const, test: 'Sort loans (signed in)', stepNumber: 3 }
    await testRunLogRepo.append('run-kept', WORKSPACE, 'warn', 'run · failed · test: Something else', undefined, 'generator', undefined, words)
    expect((await linesOf('run-kept'))[0]!.words).toEqual(words)
  })

  it("are read from the text of a row saved before lines carried them, and only from the fixed words", async () => {
    await TestRunLog.create([
      { runId: 'run-old', workspaceId: WORKSPACE, sequence: 0, level: 'warn', message: 'run · failed · test: Filter loans by date · step 2: Open the loans page · the page didn\'t load' },
      { runId: 'run-old', workspaceId: WORKSPACE, sequence: 1, level: 'warn', message: '✗ Filter loans by date (8.2s)' },
    ])
    const [line, tick] = await linesOf('run-old')
    expect(line!.words).toEqual({ stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'Open the loans page' })
    expect(tick!.words).toBeUndefined()
  })

  it('refuse a stage or result outside the fixed lists when saving', async () => {
    await expect(testRunLogRepo.append('run-bad', WORKSPACE, 'info', 'x', undefined, undefined, undefined, { stage: 'writing', result: 'done' } as never)).rejects.toThrow()
  })

  // A line names its test as plain text. An older row saved with a link
  // comes back without it, and none is found by the test's name.
  it('come back with no link to a test, though an older row saved one', async () => {
    const words = { stage: 'repair' as const, result: 'not-repaired' as const, test: 'Filter loans by date' }
    await TestRunLog.create([
      { runId: 'run-linked', workspaceId: WORKSPACE, sequence: 0, level: 'warn', message: 'repair · not-repaired · test: Filter loans by date', words: { ...words, testRef: { kind: 'test', id: 'tc-saved' } } },
      { runId: 'run-linked', workspaceId: WORKSPACE, sequence: 1, level: 'warn', message: 'run · failed · test: Filter loans by date · step 2: Open the loans page' },
    ])
    const [saved, old] = await linesOf('run-linked')
    expect(saved!.words).toEqual(words)
    expect(old!.words).toEqual({ stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'Open the loans page' })
  })
})
