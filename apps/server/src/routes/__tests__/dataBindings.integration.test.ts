/**
 * Linking a test to a Test Data Set by hand, through the real route, the
 * real repositories and real MongoDB, then what reads the link: a run
 * (`resolveRuntimeData`), provisioning when the test is written again, and
 * the screens' own reads. Each of them finds a link by its test's id. The
 * route once saved it without one, and every part of that passed its own
 * tests.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import express from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-data-bindings-route-test'
const WS = 'ws-1'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}
const reachable = await probeMongo()

vi.mock('@server/infrastructure/auth/middleware.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  requireWorkspacePermission: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))
vi.mock('@server/infrastructure/git/appRepo.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), keepTestDataCurrent: vi.fn() }))

const { DataBinding } = await import('@server/db/models/DataBinding.js')
const { createTestDataSet, appendRowsBulk } = await import('@server/domain/testDataSets/index.js')
const { resolveRuntimeData } = await import('@server/application/runs/runtimeDataResolver.js')
const { autoCreateOrDiffTestData, SYSTEM_SET_CREATOR } = await import('@server/application/agents/testDataAutoCreate.js')

let server: Server
let base = ''
const db = () => mongoose.connection.db!
const links = () => db().collection<Record<string, unknown> & { _id: string }>('databindings')

beforeAll(async () => {
  if (!reachable) return
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = { id: 'u-1' } as never
    ;(req as unknown as { workspaceId: string }).workspaceId = WS
    next()
  })
  app.use('/data-bindings', (await import('@server/routes/dataBindings.js')).default)
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/data-bindings`
}, 120_000)

afterAll(async () => {
  if (!reachable) return
  await new Promise<void>(resolve => server.close(() => resolve()))
  await db().dropDatabase()
  await mongoose.disconnect()
})

/** A test that reads one value, with its script. */
async function makeTest(id: string): Promise<void> {
  await db().collection('testcases').insertOne({
    _id: id as never, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', planId: 'plan-1', name: `Test ${id}`, type: 'test', mcpSteps: [],
    plannedDataFields: [{ key: 'organization', value: 'Planned name', source: 'fill' }],
  })
  await db().collection('testscripts').insertOne({
    _id: `script-${id}` as never, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', testCaseId: id, name: `Test ${id}`, scriptCode: '// spec',
    hash: id, createdByRunId: 'run-0', createdAt: new Date(), updatedAt: new Date(),
  })
}

/** A Set a person made, with one row. */
async function makeSet(name: string, organization: string): Promise<string> {
  const set = await createTestDataSet({ workspaceId: WS, name, createdBy: 'u-1', columns: [{ name: 'organization', type: 'string', sensitive: false }] })
  expect((await appendRowsBulk(WS, set._id, [{ values: { organization } }], 'u-1')).ok).toBe(true)
  return set._id
}

const linkByHand = (testId: string, setId: string) =>
  fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scriptId: `script-${testId}`, setId, consumption: 'reusable' }) })
const bindingOf = async (testId: string) => {
  const res = await fetch(`${base}/by-script/script-${testId}`)
  return res.status === 404 ? null : ((await res.json()) as { binding: { _id: string; setId: string } }).binding
}
const unbound = async () => ((await (await fetch(`${base}/unbound-scripts`)).json()) as { scripts: Array<{ _id: string }> }).scripts.map(s => s._id).sort()
const runData = (testId: string) => resolveRuntimeData('run-1', testId)

beforeEach(async () => {
  if (!reachable) return
  for (const c of await db().collections()) await c.deleteMany({})
  await DataBinding.createIndexes()
  await db().collection('testruns').insertOne({ _id: 'run-1' as never, workspaceId: WS, variantId: 'var-1', applicationId: 'app-1', status: 'running' })
  await makeTest('tc-1')
  await makeTest('tc-2')
})

describe.skipIf(!reachable)('linking a test to a Set by hand', () => {
  it("saves the script's test id, and the next run reads the Set without a restart", async () => {
    const setId = await makeSet('Organizations', 'Acme')
    expect(await runData('tc-1')).toMatchObject({ kind: 'error', code: 'no-binding' })

    const res = await linkByHand('tc-1', setId)

    expect(res.status).toBe(201)
    expect(((await res.json()) as { binding: { testCaseId: string } }).binding.testCaseId).toBe('tc-1')
    expect(await links().findOne({ setId })).toMatchObject({ testCaseId: 'tc-1', scriptId: 'script-tc-1' })
    expect(await runData('tc-1')).toMatchObject({ kind: 'ok', values: { organization: 'Acme' } })
  })

  it('links any number of tests, and refuses a second Set for one of them in plain words', async () => {
    const first = await makeSet('Organizations', 'Acme')
    const second = await makeSet('Partners', 'Globex')
    expect((await linkByHand('tc-1', first)).status).toBe(201)
    expect((await linkByHand('tc-2', second)).status).toBe(201)
    expect(await runData('tc-2')).toMatchObject({ kind: 'ok', values: { organization: 'Globex' } })

    const again = await linkByHand('tc-1', second)
    expect(again.status).toBe(409)
    expect(await again.json()).toEqual({ error: 'This test already reads a Test Data Set. Stop using that one first.' })
    expect(await links().countDocuments({})).toBe(2)
  })

  it('writing the test again uses that link and makes no Set', async () => {
    const setId = await makeSet('Organizations', 'Acme')
    await linkByHand('tc-1', setId)

    const outcome = await autoCreateOrDiffTestData({
      workspaceId: WS, scriptId: 'script-rewritten', testCaseId: 'tc-1', testCaseName: 'Test tc-1',
      plannedDataFields: [{ key: 'organization', value: 'Planned name', source: 'fill' }], createdBy: SYSTEM_SET_CREATOR,
    })

    expect(outcome.kind).not.toBe('created')
    expect(await db().collection('testdatasets').countDocuments({})).toBe(1)
    expect(await links().find({}).toArray()).toMatchObject([{ testCaseId: 'tc-1', setId, scriptId: 'script-rewritten' }])
    expect(await runData('tc-1')).toMatchObject({ kind: 'ok', values: { organization: 'Acme' } })
  })

  it("the screens read a script's link by its test, never an archived one", async () => {
    const setId = await makeSet('Organizations', 'Acme')
    const other = await makeSet('Partners', 'Globex')
    // As the startup repair leaves the one a run doesn't read. Written
    // first, so a read by script would find it first.
    await links().insertOne({ _id: 'aside', workspaceId: WS, scriptId: 'script-tc-1', setId: other, fieldMappings: {}, overrides: {}, consumption: 'reusable', wasOrphaned: false, archived: true, pendingDiff: null, createdAt: new Date(), updatedAt: new Date() } as never)
    expect(await bindingOf('tc-1')).toBeNull()
    expect(await unbound()).toEqual(['script-tc-1', 'script-tc-2'])

    expect((await linkByHand('tc-1', setId)).status).toBe(201)

    expect(await bindingOf('tc-1')).toMatchObject({ setId })
    expect(await unbound()).toEqual(['script-tc-2'])
    expect(await runData('tc-1')).toMatchObject({ kind: 'ok', values: { organization: 'Acme' } })
    // Still there, for the tester to see under its own Set.
    const listed = ((await (await fetch(`${base}/by-set/${other}`)).json()) as { bindings: Array<{ _id: string; archived: boolean }> }).bindings
    expect(listed).toMatchObject([{ _id: 'aside', archived: true }])
  })

  it("a script written anew under another id still reads its test's link, and the test isn't offered again", async () => {
    const setId = await makeSet('Organizations', 'Acme')
    await linkByHand('tc-1', setId)
    await db().collection('testscripts').updateOne({ _id: 'script-tc-1' as never }, { $set: { testCaseId: 'tc-1' } })
    await db().collection('testscripts').insertOne({ _id: 'script-tc-1b' as never, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', testCaseId: 'tc-1', name: 'Test tc-1', scriptCode: '// spec', hash: 'b', createdByRunId: 'run-0', createdAt: new Date(), updatedAt: new Date() })

    expect((await fetch(`${base}/by-script/script-tc-1b`)).status).toBe(200)
    expect(await unbound()).toEqual(['script-tc-2'])
  })

  it.each([['in another workspace', 'ws-2'], ['that was deleted', undefined]])('makes no link for a script that names a test %s', async (_what, testWorkspace) => {
    if (testWorkspace) await db().collection('testcases').insertOne({ _id: 'tc-foreign' as never, workspaceId: testWorkspace, name: 'Foreign' })
    await db().collection('testscripts').insertOne({ _id: 'script-tc-foreign' as never, workspaceId: WS, testCaseId: 'tc-foreign', name: 'x', scriptCode: '', hash: 'c', createdByRunId: 'r' })
    const res = await linkByHand('tc-foreign', await makeSet('Organizations', 'Acme'))
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Test not found' })
    expect(await links().countDocuments({})).toBe(0)
  })

  it("answers not found for a script that isn't the workspace's", async () => {
    await db().collection('testscripts').insertOne({ _id: 'script-elsewhere' as never, workspaceId: 'ws-2', testCaseId: 'tc-1', name: 'x', scriptCode: '', hash: 'c', createdByRunId: 'r' })
    await linkByHand('tc-1', await makeSet('Organizations', 'Acme'))
    expect((await fetch(`${base}/by-script/script-elsewhere`)).status).toBe(404)
  })
})

describe.skipIf(!reachable)("the data fields of a script's test", () => {
  const fields = async (scriptId: string) => {
    const res = await fetch(`${base}/by-script/${scriptId}/script-fields`)
    return { status: res.status, body: (await res.json()) as { scriptName?: string; fields?: unknown } }
  }

  it('are its planned fields that get a column, a checked one told apart, never what its script quotes', async () => {
    await db().collection('testcases').updateOne({ _id: 'tc-1' as never }, { $set: { plannedDataFields: [
      { key: 'organization', value: 'Acme', source: 'fill' },
      { key: 'applicantName', source: 'fill', column: 'Full name' },
      { key: 'expectedTotal', value: '42', source: 'assertion' },
      { key: 'expected_status', value: 'Open', source: 'fill' },
      { key: 'employeeName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeName' } },
      { key: 'recordId', source: 'handOn' },
    ] } })
    await db().collection('testscripts').updateOne({ _id: 'script-tc-1' as never }, { $set: { scriptCode: "await page.getByLabel('City').fill('Springfield'); await expect(page.locator('h1')).toHaveText('Orders')" } })

    expect(await fields('script-tc-1')).toEqual({ status: 200, body: { scriptId: 'script-tc-1', scriptName: 'Test tc-1', fields: [
      { name: 'organization', kind: 'input' },
      { name: 'applicantName', column: 'Full name', kind: 'input' },
      { name: 'expectedTotal', kind: 'assertion' },
      { name: 'expected_status', kind: 'input' },
    ] } })
  })

  it('are none for a test that plans none, whatever its script quotes, and for one that was deleted', async () => {
    await db().collection('testcases').updateOne({ _id: 'tc-1' as never }, { $unset: { plannedDataFields: '' } })
    await db().collection('testscripts').updateOne({ _id: 'script-tc-1' as never }, { $set: { scriptCode: "await page.getByLabel('City').fill('Springfield')" } })
    expect((await fields('script-tc-1')).body.fields).toEqual([])
    await db().collection('testcases').deleteOne({ _id: 'tc-2' as never })
    expect((await fields('script-tc-2')).body.fields).toEqual([])
  })

  it("are not given for another workspace's script, nor another workspace's test a script names", async () => {
    await db().collection('testscripts').insertMany([
      { _id: 'script-elsewhere' as never, workspaceId: 'ws-2', testCaseId: 'tc-1', name: 'x', scriptCode: '', hash: 'c', createdByRunId: 'r' },
      { _id: 'script-foreign-test' as never, workspaceId: WS, testCaseId: 'tc-foreign', name: 'x', scriptCode: '', hash: 'd', createdByRunId: 'r' },
    ])
    await db().collection('testcases').insertOne({ _id: 'tc-foreign' as never, workspaceId: 'ws-2', name: 'Foreign', plannedDataFields: [{ key: 'secretProject', source: 'fill' }] })
    expect((await fields('script-elsewhere')).status).toBe(404)
    expect((await fields('script-foreign-test')).body.fields).toEqual([])
  })
})

describe.skipIf(!reachable)('a link without its test', () => {
  it.each([['missing', undefined], ['null', null], ['empty', '']])('is refused by the model: %s', async (_what, testCaseId) => {
    await expect(DataBinding.create({ workspaceId: WS, scriptId: 'script-tc-1', testCaseId, setId: 'set-1' })).rejects.toThrow(/testCaseId/)
    expect(await links().countDocuments({})).toBe(0)
  })
})
