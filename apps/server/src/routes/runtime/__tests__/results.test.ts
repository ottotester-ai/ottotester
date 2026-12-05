/**
 * POST /api/runtime/runs/:runId/results and .../results/totals, where a
 * run's reporter saves each result and the run's totals.
 *
 * A real express server with the real `requireRunToken` gate (mocking
 * only the run-token lookup), the real route and the real saves in the
 * testExecutions domain module, with the real models' fields. Only the
 * two models' `updateOne` is stood in for, to see exactly what reaches
 * the database: the run, workspace and variant always come from the run
 * the token is for, never from the body, and a change the reporter never makes is refused with
 * 400 before the database is touched. The same saves against real Mongo
 * are in `resultsReporter.integration.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import mongoose from 'mongoose'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({ findRunForSubprocessAuth: vi.fn<(...a: unknown[]) => unknown>() }))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunForSubprocessAuth: hoisted.findRunForSubprocessAuth,
}))

const { resultsRuntimeRouter } = await import('@server/routes/runtime/results.js')
const { TestExecution } = await import('@server/db/models/TestExecution.js')
const { RunExecutionSummary } = await import('@server/db/models/RunExecutionSummary.js')

const TOKEN = 'c'.repeat(64)
const resultWrites = vi.spyOn(TestExecution, 'updateOne')
const totalsWrites = vi.spyOn(RunExecutionSummary, 'updateOne')
// An open connection, so a write's own error is read as that write's.
const readyState = vi.spyOn(mongoose.connection, 'readyState', 'get')

const app = express()
app.use(express.json())
app.use('/api/runtime/runs', resultsRuntimeRouter)
const server = createServer(app)
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runtime/runs`
afterAll(() => new Promise<void>((r) => server.close(() => r())))

async function post(path: string, body: unknown, authorization = `Bearer ${TOKEN}`) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) as Record<string, string> : {} }
}

/** A result save as the reporter sends it. */
function resultSave(over: { filter?: Record<string, unknown>; update?: Record<string, unknown> } = {}) {
  return {
    filter: { runId: 'run-1', testFile: '/runs/run-1/tests/search.spec.ts', testName: 'Search', dataRowIndex: { $exists: false }, ...over.filter },
    update: over.update ?? {
      $set: { workspaceId: 'ws-1', variantId: 'var-1', runId: 'run-1', testName: 'Search', status: 'passed', durationMs: 5, retryCount: 0, steps: [], runType: 'replay', testScriptId: 's-1' },
      $setOnInsert: { _id: 'e-1', schemaVersion: 4 },
      $unset: { errorMessage: 1, errorStack: 1, errorType: 1, attachments: 1 },
    },
  }
}
/** The run's totals as the reporter sends them. */
function totalsSave(update?: Record<string, unknown>) {
  return {
    update: update ?? {
      $set: { _id: 'run-1', workspaceId: 'ws-1', variantId: 'var-1', runId: 'run-1', totalTests: 1, passed: 1, runType: 'replay', browser: 'chromium' },
      $setOnInsert: { createdAt: new Date().toISOString(), schemaVersion: 4 },
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resultWrites.mockResolvedValue({ acknowledged: true } as never)
  totalsWrites.mockResolvedValue({ acknowledged: true } as never)
  readyState.mockReturnValue(1)
  hoisted.findRunForSubprocessAuth.mockImplementation(async (runId: unknown) =>
    (runId === 'run-1' ? { workspaceId: 'ws-1', variantId: 'var-1', subprocessToken: TOKEN }
      : runId === 'run-2' ? { workspaceId: 'ws-2', variantId: 'var-2', subprocessToken: 'd'.repeat(64) }
        : runId === 'run-no-variant' ? { workspaceId: 'ws-1', subprocessToken: TOKEN } : null))
})

describe('POST /:runId/results', () => {
  it('saves the result as an upsert, with the changes the reporter sent', async () => {
    const res = await post('/run-1/results', resultSave())
    expect(res.status).toBe(204)
    expect(resultWrites).toHaveBeenCalledTimes(1)
    const [filter, update, options] = resultWrites.mock.calls[0]! as unknown as [Record<string, unknown>, Record<string, Record<string, unknown>>, Record<string, unknown>]
    expect(filter).toEqual({ runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1', testFile: '/runs/run-1/tests/search.spec.ts', testName: 'Search', dataRowIndex: { $exists: false } })
    expect(update.$set).toMatchObject({ status: 'passed', testScriptId: 's-1', runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1' })
    expect(update.$setOnInsert).toEqual({ _id: 'e-1', schemaVersion: 4 })
    expect(update.$unset).toEqual({ errorMessage: 1, errorStack: 1, errorType: 1, attachments: 1 })
    expect(options).toMatchObject({ upsert: true, runValidators: true })
  })

  it("takes the run, workspace and variant from the token's run, whatever the body names", async () => {
    const res = await post('/run-1/results', resultSave({
      filter: { runId: 'run-2' },
      update: { $set: { workspaceId: 'ws-2', runId: 'run-2', variantId: 'var-other', testName: 'Search', status: 'failed' } },
    }))
    expect(res.status).toBe(204)
    const [filter, update] = resultWrites.mock.calls[0]! as unknown as [Record<string, unknown>, Record<string, Record<string, unknown>>]
    expect(filter).toMatchObject({ runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1' })
    expect(update.$set).toMatchObject({ runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1' })
  })

  it.each<[string, ReturnType<typeof resultSave> | Record<string, unknown>]>([
    ['an operator the reporter never uses', resultSave({ update: { $set: { status: 'passed' }, $rename: { status: 'old' } } })],
    ['a server-side expression', resultSave({ update: { $set: { status: 'passed' }, $where: 'sleep(1000)' } })],
    ['an $inc on a result', resultSave({ update: { $set: { status: 'passed' }, $inc: { retryCount: 1 } } })],
    ['no $set', resultSave({ update: { $unset: { errorMessage: 1 } } })],
    ['a field the result model has not', resultSave({ update: { $set: { status: 'passed', isAdmin: true } } })],
    ['a dotted path', resultSave({ update: { $set: { 'steps.0.name': 'x' } } })],
    ['an operator nested in $set', resultSave({ update: { $set: { $inc: { retryCount: 1 } } } })],
    ['the id in $set', resultSave({ update: { $set: { _id: 'other' } } })],
    ['clearing a field every result has', resultSave({ update: { $set: { status: 'passed' }, $unset: { workspaceId: 1 } } })],
    ['the workspace in $setOnInsert', resultSave({ update: { $set: { status: 'passed' }, $setOnInsert: { workspaceId: 'ws-2' } } })],
    ['the variant in $setOnInsert', resultSave({ update: { $set: { status: 'passed' }, $setOnInsert: { variantId: 'var-other' } } })],
    ['an operator as a key of $set', resultSave({ update: { $set: { $where: 'sleep(1000)' } } })],
    ['a dotted path in $setOnInsert', resultSave({ update: { $set: { status: 'passed' }, $setOnInsert: { 'issuesSummary.console': {} } } })],
    ['a filter on another field', resultSave({ filter: { status: 'failed' } })],
    ['a filter that matches the name by an operator', resultSave({ filter: { testName: { $ne: 'x' } } })],
    ['a filter that matches the file by an operator', resultSave({ filter: { testFile: { $regex: '.*' } } })],
    ['a $where in the filter', resultSave({ filter: { $where: 'sleep(1000)' } })],
    ['a filter value that is a list', resultSave({ filter: { testName: ['Search', 'Export'] } })],
    ['a row filter other than a number or none', resultSave({ filter: { dataRowIndex: { $gt: 0 } } })],
    ['"no row" on a field other than the row', resultSave({ filter: { testFile: { $exists: false } } })],
    ['something beside the filter and update', { ...resultSave(), upsert: false }],
  ])('refuses %s with 400 and writes nothing', async (_case, body) => {
    const res = await post('/run-1/results', body)
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('not-allowed')
    expect(res.body.message).toBeTruthy()
    expect(resultWrites).not.toHaveBeenCalled()
  })

  it('refuses a save without a token, with the token of another run, or for a run with no variant', async () => {
    expect((await post('/run-1/results', resultSave(), '')).status).toBe(401)
    expect((await post('/run-2/results', resultSave())).status).toBe(401)
    expect((await post('/run-no-variant/results', resultSave())).status).toBe(401)
    expect(resultWrites).not.toHaveBeenCalled()
  })

  // The run's process holds a team's own code, so nothing the database
  // said, such as its address, may reach it: each kind has a fixed message.
  const SENTINEL = 'db-internal-7.example:27017'
  it.each<[string, unknown, number, string]>([
    ['a second result with one file and name', Object.assign(new Error(`E11000 duplicate key error collection: testexecutions on ${SENTINEL}`), { name: 'MongoServerError', code: 11000 }), 409, 'duplicate'],
    ['a value the model refuses', Object.assign(new Error(`status: \`done\` is not a valid enum value (${SENTINEL})`), { name: 'ValidationError' }), 422, 'invalid'],
    ['a database that went away', Object.assign(new Error(`connection to ${SENTINEL} closed`), { name: 'MongoNetworkError' }), 503, 'unreachable'],
    ['anything else', new Error(`something nobody planned for at ${SENTINEL}`), 500, 'internal'],
  ])('answers %s with %i, naming it, and none of the database\'s own words', async (_case, err, status, error) => {
    resultWrites.mockRejectedValueOnce(err)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await post('/run-1/results', resultSave())
      expect(res).toMatchObject({ status, body: { error } })
      expect(JSON.stringify(res.body)).not.toContain(SENTINEL)
      expect(res.body.message).toMatch(/\S/)
      // What the database said is in the server's own log.
      expect([...warn.mock.calls, ...errLog.mock.calls].flat().map(String).join(' ')).toContain(SENTINEL)
    } finally {
      warn.mockRestore()
      errLog.mockRestore()
    }
  })
})

describe('POST /:runId/results/totals', () => {
  it("sets the run's totals keyed on the run, with the run, its id, workspace and variant from the token", async () => {
    const body = totalsSave({
      $set: { _id: 'run-2', workspaceId: 'ws-2', runId: 'run-2', variantId: 'var-other', runType: 'replay' },
      $inc: { totalTests: 1, failed: 1 },
      $setOnInsert: { schemaVersion: 4 },
    })
    expect((await post('/run-1/results/totals', body)).status).toBe(204)
    const [filter, update] = totalsWrites.mock.calls[0]! as unknown as [Record<string, unknown>, Record<string, Record<string, unknown>>]
    expect(filter).toEqual({ runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1' })
    expect(update.$set).toMatchObject({ _id: 'run-1', runId: 'run-1', workspaceId: 'ws-1', variantId: 'var-1' })
    expect(update.$inc).toEqual({ totalTests: 1, failed: 1 })
  })

  it.each<[string, Record<string, unknown>]>([
    ['an operator the reporter never uses', { $set: { passed: 1 }, $unset: { browser: 1 } }],
    ['an $inc on a field that is not a number', { $set: { passed: 1 }, $inc: { runType: 1 } }],
    ['an $inc by something other than a number', { $set: { passed: 1 }, $inc: { passed: '1' } }],
    ['an $inc on the run', { $set: { passed: 1 }, $inc: { runId: 1 } }],
    ['a field the totals model has not', { $set: { passed: 1, costCents: 10 } }],
  ])('refuses %s with 400 and writes nothing', async (_case, update) => {
    const res = await post('/run-1/results/totals', totalsSave(update))
    expect(res.status).toBe(400)
    expect(totalsWrites).not.toHaveBeenCalled()
  })

  it('answers a database that went away with 503', async () => {
    totalsWrites.mockRejectedValueOnce(Object.assign(new Error('pool cleared'), { name: 'MongoPoolClearedError' }))
    expect(await post('/run-1/results/totals', totalsSave())).toMatchObject({ status: 503, body: { error: 'unreachable' } })
  })
})
