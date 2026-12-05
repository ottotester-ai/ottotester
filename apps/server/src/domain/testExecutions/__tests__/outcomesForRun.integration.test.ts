/**
 * `outcomesForRun` against real Mongoose: every execution of one run,
 * oldest first, with its script, spec file and status, and nothing from
 * another run or another workspace. The failed-only re-run reads this to
 * find which tests failed.
 *
 * Rows are written with the driver directly, as the Playwright reporter
 * leaves them.
 */
import mongoose from 'mongoose'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const { outcomesForRun } = await import('@server/domain/testExecutions/index.js')
const { TestExecution } = await import('@server/db/models/TestExecution.js')

const TEST_DB = 'ottotester-outcomes-for-run-integration'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(`mongodb://localhost:27018/${TEST_DB}`, { serverSelectionTimeoutMS: 1500 })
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

const col = () => mongoose.connection.db!.collection(TestExecution.collection.collectionName)

function row(id: string, over: Record<string, unknown>) {
  return {
    _id: id as never,
    workspaceId: 'ws-1',
    variantId: 'var-1',
    runId: 'run-1',
    testName: id,
    testFile: `/runs/run-1/tests/${id}.spec.ts`,
    status: 'passed',
    durationMs: 1,
    retryCount: 0,
    steps: [],
    runType: 'replay',
    testScriptId: `scr-${id}`,
    schemaVersion: 4,
    createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 0)),
    ...over,
  }
}

describe.skipIf(!reachable)('outcomesForRun', () => {
  beforeEach(async () => {
    await col().deleteMany({})
    await col().insertMany([
      row('b', { status: 'failed', createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 2)) }),
      row('a', { status: 'timedOut', createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 1)) }),
      row('legacy', { status: 'failed', testScriptId: null, createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 3)) }),
      row('other-run', { runId: 'run-2', status: 'failed' }),
      row('other-ws', { workspaceId: 'ws-2', runId: 'run-9', status: 'failed' }),
    ])
  })

  it('returns every execution of the run, oldest first, with script, file and status only', async () => {
    expect(await outcomesForRun('ws-1', 'run-1')).toEqual([
      { testScriptId: 'scr-a', testFile: '/runs/run-1/tests/a.spec.ts', status: 'timedOut' },
      { testScriptId: 'scr-b', testFile: '/runs/run-1/tests/b.spec.ts', status: 'failed' },
      { testScriptId: null, testFile: '/runs/run-1/tests/legacy.spec.ts', status: 'failed' },
    ])
  })

  it('returns nothing for the run asked about from another workspace', async () => {
    expect(await outcomesForRun('ws-2', 'run-1')).toEqual([])
    expect(await outcomesForRun('ws-2', 'run-9')).toHaveLength(1)
  })
})
