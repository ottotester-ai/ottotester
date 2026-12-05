/**
 * Copying tests, with their scripts, between variants: against real
 * Mongoose and a real git repository.
 *
 * Real Mongo because the copy's two write branches are only real against
 * real rows: an insert lands a new row, and a replace overwrites a stored
 * row in place, keeping its id and `createdAt` and unsetting what the new
 * version lacks. A mocked model can't show either. Real git because the
 * copy refuses to start unless the target's history saved, and saves it
 * again afterwards.
 *
 * Two module functions are wrapped so a test can make them fail: the
 * history save, and the script copy partway through the writes.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TEST_URI = 'mongodb://localhost:27018/ottotester-test-copy'

const fail = vi.hoisted(() => ({
  history: false,
  scriptCopyAt: 0,
  scriptCopies: 0,
  restore: false,
  duringHistory: null as null | (() => Promise<void>),
}))

vi.mock('@server/infrastructure/git/appRepo.js', async importOriginal => {
  const real = await importOriginal<typeof import('@server/infrastructure/git/appRepo.js')>()
  return {
    ...real,
    saveApplicationHistory: async (...args: Parameters<typeof real.saveApplicationHistory>) => {
      if (fail.history) throw new Error('disk full')
      if (fail.duringHistory) {
        const during = fail.duringHistory
        fail.duringHistory = null
        await during()
      }
      return real.saveApplicationHistory(...args)
    },
  }
})

vi.mock('@server/domain/testScripts/scriptRepository.js', async importOriginal => {
  const real = await importOriginal<typeof import('@server/domain/testScripts/scriptRepository.js')>()
  return {
    ...real,
    copyToTestCase: async (...args: Parameters<typeof real.copyToTestCase>) => {
      fail.scriptCopies += 1
      if (fail.scriptCopyAt > 0 && fail.scriptCopies === fail.scriptCopyAt) throw new Error('write refused')
      return real.copyToTestCase(...args)
    },
    restoreRow: async (...args: Parameters<typeof real.restoreRow>) => {
      if (fail.restore) throw new Error('write refused')
      return real.restoreRow(...args)
    },
  }
})

let available = false
try {
  await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 2000 })
  available = true
} catch {
  available = false
}

const WS = 'ws-copy'
const APP = 'app-copy'
const LOCAL = 'var-local'
const DEV = 'var-dev'
const USER = 'u-copier'
const person = {
  userId: USER,
  author: { kind: 'user' as const, name: 'Casey Morgan', email: 'casey@example.test', userId: USER },
}
const application = { _id: APP, name: 'Demo Shop', workspaceId: WS }

function scope(over: Partial<import('../copyTests.js').CopyScope> = {}): import('../copyTests.js').CopyScope {
  return {
    workspaceId: WS,
    application,
    source: { _id: LOCAL, name: 'Local', baseUrl: 'http://localhost:3000' },
    target: { _id: DEV, name: 'Hosted dev', status: 'development' },
    replaceSignInHelpers: false,
    ...over,
  }
}

function scriptFor(id: string, body = 'await page.click("Pay")'): string {
  return `// testCaseId=${id}\n// DO NOT EDIT ABOVE THIS LINE — auto-managed test provenance for heal/lint persistence.\n\n` +
    `test('t', async ({ page }) => {\n  const data = await readData('${id}')\n  ${body}\n})\n`
}

async function models() {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { TestScript } = await import('@server/db/models/TestScript.js')
  const { DataBinding } = await import('@server/db/models/DataBinding.js')
  const { TestSuite } = await import('@server/db/models/TestSuite.js')
  const { TestData } = await import('@server/db/models/TestData.js')
  const { TestDataSet } = await import('@server/db/models/TestDataSet.js')
  const { TestRun } = await import('@server/db/models/TestRun.js')
  const { TestCopy } = await import('@server/db/models/TestCopy.js')
  return { TestCase, TestScript, DataBinding, TestSuite, TestData, TestDataSet, TestRun, TestCopy }
}

/** Make a finished copy's record look like one whose process died while
 * writing, `agoMs` ago: copying, holding its target, with no thirty days
 * started. Written through the driver, so `updatedAt` is what we say. */
async function cutOff(copyId: string, agoMs: number): Promise<void> {
  const m = await models()
  await m.TestCopy.collection.updateOne(
    { _id: copyId as never },
    {
      $set: { status: 'copying', activeTargetVariantId: DEV, updatedAt: new Date(Date.now() - agoMs) },
      $unset: { retainedFrom: '', finishedAt: '' },
    },
  )
}

async function addTest(row: Record<string, unknown>, script?: { code?: string; extra?: Record<string, unknown> }): Promise<void> {
  const { TestCase, TestScript } = await models()
  const variantId = String(row.variantId)
  await TestCase.create({
    workspaceId: WS,
    applicationId: APP,
    planId: `plan-${variantId}`,
    status: script ? 'scripted' : 'planned',
    type: 'test',
    ...row,
  })
  if (script) {
    await TestScript.create({
      workspaceId: WS,
      applicationId: APP,
      variantId,
      testCaseId: String(row._id),
      name: String(row.name),
      scriptCode: script.code ?? scriptFor(String(row._id)),
      hash: `hash-${row.name}`,
      createdByRunId: 'run-seed',
      ...script.extra,
    })
  }
}

/** Local: an Admin sign-in helper, a prerequisite that provides
 * `customer:created`, and two tests. "Place an order" reads a set that belongs
 * to no variant and sits in the Checkout suite. Hosted dev: its own Admin
 * login and helper, and nothing else. */
async function seed(): Promise<void> {
  const m = await models()
  const db = mongoose.connection.db!
  await db.collection('applications').insertOne({ _id: APP as never, workspaceId: WS, name: 'Demo Shop' })
  await db.collection('variants').insertMany([
    { _id: LOCAL as never, workspaceId: WS, applicationId: APP, name: 'Local', status: 'development' },
    { _id: DEV as never, workspaceId: WS, applicationId: APP, name: 'Hosted dev', status: 'development' },
  ])
  const login = (id: string) => ({ id, role: 'Admin', key: 'Admin', steps: [{ name: 'default', method: 'basic', username: 'u' }] })
  await m.TestData.collection.insertMany([
    { _id: LOCAL as never, workspaceId: WS, credentials: [login('login-local')] },
    { _id: DEV as never, workspaceId: WS, credentials: [login('login-dev')] },
  ])

  await addTest({ _id: 'fx-local', variantId: LOCAL, name: 'sign in as Admin', type: 'fixture', role: 'Admin', file: 'tests/_fixtures/admin.setup.ts' }, {})
  await addTest({ _id: 'fx-dev', variantId: DEV, name: 'sign in as Admin', type: 'fixture', role: 'Admin', file: 'tests/_fixtures/admin.setup.ts' }, {})
  await addTest({
    _id: 'pre-local', variantId: LOCAL, name: 'Create customer', role: 'Admin', stateId: 'customer:created',
    dependencies: ['fx-local'], file: 'tests/create-customer.spec.ts',
  }, {})
  await addTest({
    _id: 'order-local', variantId: LOCAL, name: 'Place an order', role: 'Admin', description: 'pays with a saved card',
    dependencies: ['fx-local', 'pre-local'], file: 'tests/place-an-order.spec.ts', candidateTestId: 'cand-local',
    blockedReason: 'old block', generationAttempts: 3,
  }, { extra: { healthStatus: 'passing', executionCount: 9, lastPassedAt: new Date(), healingHistory: [] } })
  await addTest({
    _id: 'search-local', variantId: LOCAL, name: 'Search products', role: 'Admin',
    dependencies: ['fx-local'], file: 'tests/search-products.spec.ts',
  }, {})

  await m.TestDataSet.collection.insertOne({ _id: 'set-app' as never, workspaceId: WS, applicationId: APP, name: 'Cards', columns: [], rows: [], createdBy: USER })
  await m.DataBinding.create({ workspaceId: WS, scriptId: 'ignored', testCaseId: 'order-local', setId: 'set-app', fieldMappings: { card: 'card' } })
  await m.TestSuite.create({ _id: 'suite-local', workspaceId: WS, applicationId: APP, variantId: LOCAL, name: 'Checkout', testCaseIds: ['order-local'] })
}

beforeEach(async () => {
  if (!available) return
  fail.history = false
  fail.scriptCopyAt = 0
  fail.restore = false
  fail.scriptCopies = 0
  fail.duringHistory = null
  process.env.OTTOTESTER_STATE_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'test-copy-'))
  await mongoose.connection.db!.dropDatabase()
  // The copy record's unique target index, built as startup builds it.
  // Dropping the database removes it, and without it two copies could both
  // take one target.
  await (await models()).TestCopy.syncIndexes()
  await seed()
})

afterAll(async () => {
  if (!available) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!available)('copying tests to another variant', () => {
  it('inserts new tests with their scripts pointed at the new test, a fresh run state, the target login, data link and suite', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const result = await copyTests(scope({ testCaseIds: ['order-local'] }), person)

    // The picked test and its prerequisite are new; the Admin helper is kept.
    expect(result.added).toBe(2)
    expect(result.replaced).toBe(0)
    const order = await m.TestCase.findOne({ variantId: DEV, name: 'Place an order' }).lean()
    const pre = await m.TestCase.findOne({ variantId: DEV, name: 'Create customer' }).lean()
    expect(order).toMatchObject({
      copiedFromTestCaseId: 'order-local',
      description: 'pays with a saved card',
      status: 'scripted',
      loginId: 'login-dev',
      planId: expect.any(String),
    })
    expect(order!._id).not.toBe('order-local')
    expect(order!.dependencies?.sort()).toEqual(['fx-dev', String(pre!._id)].sort())
    expect(order!.candidateTestId).toBeUndefined()
    expect(order!.blockedReason).toBeUndefined()
    expect(order!.generationAttempts).toBe(0)

    const script = await m.TestScript.findOne({ testCaseId: order!._id }).lean()
    expect(script!.scriptCode.split('\n')[0]).toBe(`// testCaseId=${order!._id}`)
    expect(script!.scriptCode).toContain(`readData('${order!._id}')`)
    expect(script!.scriptCode).not.toContain('order-local')
    expect(script).toMatchObject({ variantId: DEV, healthStatus: 'unknown', executionCount: 0, healingHistory: [] })
    expect(script!.lastPassedAt).toBeUndefined()
    expect(order!.testScriptId).toBe(script!._id)

    const link = await m.DataBinding.findOne({ testCaseId: order!._id }).lean()
    expect(link).toMatchObject({ setId: 'set-app', scriptId: script!._id })

    const suite = await m.TestSuite.findOne({ variantId: DEV, name: 'Checkout' }).lean()
    expect(suite!.testCaseIds).toEqual([order!._id])

    const record = await m.TestCopy.findById(result.copyId).lean()
    expect(record).toMatchObject({ status: 'copied', beforeVersion: expect.stringMatching(/^[0-9a-f]{40}$/), afterVersion: expect.stringMatching(/^[0-9a-f]{40}$/) })
    expect(record!.addedTestCaseIds.sort()).toEqual([String(order!._id), String(pre!._id)].sort())
  })

  it("takes the source's address out of a copied script, the source's script left as it was", async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const source = scriptFor('search-local', "await page.goto('http://localhost:3000/search')\n  await expect(page).toHaveURL(/http:\\/\\/localhost:3000\\/search(\\?|$)/)")
    await m.TestScript.updateOne({ testCaseId: 'search-local' }, { $set: { scriptCode: source } })

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)

    const search = await m.TestCase.findOne({ variantId: DEV, name: 'Search products' }).lean()
    const code = (await m.TestScript.findOne({ testCaseId: search!._id }).lean())!.scriptCode
    expect(code).toContain("page.goto(appUrl('/search'))")
    expect(code).toContain(String.raw`toHaveURL(appUrl(/\/search(\?|$)/))`)
    expect(code).toContain("import { appUrl } from './app'")
    expect(code).not.toContain('localhost')
    expect(code.split('\n')[0]).toBe(`// testCaseId=${search!._id}`)
    expect((await m.TestScript.findOne({ testCaseId: 'search-local' }).lean())!.scriptCode).toBe(source)
  })

  it('copies a sign-in helper from the library as it is: its fingerprint is taken from its source', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const source = scriptFor('fx-local', "await page.goto('http://localhost:3000/login')")
    await m.TestScript.updateOne({ testCaseId: 'fx-local' }, { $set: { scriptCode: source } })
    await m.TestCase.updateOne({ _id: 'fx-local' }, { $set: { sourceLibraryId: 'loginGov' } })

    await copyTests(scope({ testCaseIds: ['search-local'], replaceSignInHelpers: true }), person)

    const helper = await m.TestCase.findOne({ variantId: DEV, name: 'sign in as Admin' }).lean()
    expect((await m.TestScript.findOne({ testCaseId: helper!._id }).lean())!.scriptCode).toContain("page.goto('http://localhost:3000/login')")
  })

  it('copies a test that still carries an older intent, saving it as negative', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    // Planned before intents were narrowed; the schema now refuses it on a
    // new write, so it is set through the driver.
    await m.TestCase.collection.updateOne({ _id: 'search-local' as never }, { $set: { intent: 'validation' } })

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const copy = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    expect(copy!.intent).toBe('negative')
    expect((await m.TestCase.collection.findOne({ _id: 'search-local' as never }))!.intent).toBe('validation')
  })

  it('copies a sign-in helper whose recording predates recording ids, leaving the recording out', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    // Saved before recordings had an id; the schema now refuses it on a new
    // write, so it is set through the driver. Hosted dev has no Admin helper
    // of its own here, so Local's comes along.
    await m.TestCase.deleteOne({ _id: 'fx-dev' })
    await m.TestCase.collection.updateOne({ _id: 'fx-local' as never }, {
      $set: { signInNavigation: { startUrl: 'http://localhost/', steps: [], providerKey: 'okta', capturedAt: new Date(), schemaVersion: 1 } },
    })

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const helper = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'fx-local' }).lean()
    expect(helper).not.toBeNull()
    expect(helper!.signInNavigation).toBeUndefined()
    expect((await m.TestCase.collection.findOne({ _id: 'fx-local' as never }))!.signInNavigation).toBeDefined()
  })

  it("points a link to a variant's set at the target's copy of that set's original", async () => {
    const { previewCopy, copyTests } = await import('../copyTests.js')
    const m = await models()
    // The original is on a third variant. Local and Hosted dev each hold a
    // copy of it, so Local's copy is matched to Hosted dev's through it.
    const set = (_id: string, variantId: string, copiedFromSetId?: string) => ({
      _id: _id as never, workspaceId: WS, applicationId: APP, variantId, name: 'New customers',
      columns: [], rows: [], createdBy: USER, ...(copiedFromSetId ? { copiedFromSetId } : {}),
    })
    await m.TestDataSet.collection.insertMany([
      set('set-orig', 'var-third'),
      set('set-local', LOCAL, 'set-orig'),
      set('set-dev', DEV, 'set-orig'),
    ])
    await m.DataBinding.create({ workspaceId: WS, scriptId: 's2', testCaseId: 'search-local', setId: 'set-local' })

    const preview = await previewCopy(scope({ testCaseIds: ['search-local'] }))
    expect(preview.blocks).toEqual([])
    expect(preview.data).toEqual({ setsWithoutVariant: 0, targetCopies: 1 })

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const search = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    expect(await m.DataBinding.findOne({ testCaseId: search!._id }).lean()).toMatchObject({ setId: 'set-dev' })
  })

  it('points a link at the original set when the target holds it, for a copy going back', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    await m.TestDataSet.collection.insertMany([
      { _id: 'set-dev' as never, workspaceId: WS, applicationId: APP, variantId: DEV, name: 'New customers', columns: [], rows: [], createdBy: USER },
      { _id: 'set-local' as never, workspaceId: WS, applicationId: APP, variantId: LOCAL, name: 'New customers', columns: [], rows: [], createdBy: USER, copiedFromSetId: 'set-dev' },
    ])
    await m.DataBinding.create({ workspaceId: WS, scriptId: 's2', testCaseId: 'search-local', setId: 'set-local' })

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const search = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    expect(await m.DataBinding.findOne({ testCaseId: search!._id }).lean()).toMatchObject({ setId: 'set-dev' })
  })

  it('replaces a same-named target test in place, keeping its id, file and createdAt, and clearing its run state', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    await addTest({
      _id: 'order-dev', variantId: DEV, name: 'Place an order', role: 'Admin', description: 'old dev version',
      dependencies: ['fx-dev'], file: 'tests/dev-order.spec.ts', ownCopies: [{ stateId: 'cart:full' }],
    }, {
      code: scriptFor('order-dev', 'old dev code'),
      extra: { healthStatus: 'passing', executionCount: 5, lastError: 'boom', healingHistory: [{ runId: 'r', healedAt: new Date(), previousScriptCode: 'x', failureReason: 'y', changesDescription: 'z', wasSuccessful: true }] },
    })
    await m.DataBinding.create({ _id: 'link-dev', workspaceId: WS, scriptId: 's', testCaseId: 'order-dev', setId: 'set-old' })
    const before = await m.TestCase.findById('order-dev').lean()
    const beforeScript = await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean()

    const result = await copyTests(scope({ testCaseIds: ['order-local'] }), person)
    expect(result.replaced).toBe(1)

    const order = await m.TestCase.findById('order-dev').lean()
    expect(order).toMatchObject({ description: 'pays with a saved card', copiedFromTestCaseId: 'order-local', file: 'tests/dev-order.spec.ts', status: 'scripted' })
    expect(order!.createdAt.getTime()).toBe(before!.createdAt.getTime())
    expect(order!.ownCopies).toBeUndefined()
    expect(await m.TestCase.countDocuments({ variantId: DEV, name: 'Place an order' })).toBe(1)

    const script = await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean()
    expect(script!._id).toBe(beforeScript!._id)
    expect(script!.scriptCode.split('\n')[0]).toBe('// testCaseId=order-dev')
    expect(script!.scriptCode).toContain("readData('order-dev')")
    expect(script!.scriptCode).not.toContain('old dev code')
    expect(script).toMatchObject({ healthStatus: 'unknown', executionCount: 0, healingHistory: [] })
    expect(script!.lastError).toBeUndefined()

    const link = await m.DataBinding.findOne({ testCaseId: 'order-dev' }).lean()
    expect(link).toMatchObject({ _id: 'link-dev', setId: 'set-app', scriptId: script!._id })

    const record = await m.TestCopy.findById(result.copyId).lean()
    expect(record!.replaced.map(r => r.testCaseId)).toEqual(['order-dev'])
  })

  it('puts back a replaced test saved with a file a save now refuses, when the copy is rolled back', async () => {
    const { copyTests, CopyRolledBackError } = await import('../copyTests.js')
    const m = await models()
    await addTest({ _id: 'order-dev', variantId: DEV, name: 'Place an order', role: 'Admin', description: 'old dev version', file: 'tests/dev-order.spec.ts' }, { code: scriptFor('order-dev', 'old dev code') })
    // Saved before such a file was refused, so straight into the collection.
    await m.TestCase.collection.updateOne({ _id: 'order-dev' as never }, { $set: { file: 'out/dev-order.spec.ts' } })

    const err = await copyTests(scope({ testCaseIds: ['order-local'] }), person).catch(e => e)

    // The copy keeps the target's file, which a save refuses, so it rolls
    // back, and the rollback itself goes through.
    expect(err).toBeInstanceOf(CopyRolledBackError)
    expect((err as InstanceType<typeof CopyRolledBackError>).rollbackError).toBeUndefined()
    expect(await m.TestCase.findById('order-dev').lean()).toMatchObject({ description: 'old dev version', file: 'out/dev-order.spec.ts' })
  })

  it('matches a test copied before even after both sides were renamed', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const first = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    await m.TestCase.updateOne({ _id: 'search-local' }, { $set: { name: 'Search the catalog' } })
    await m.TestCase.updateOne({ _id: first!._id }, { $set: { name: 'Search (dev)' } })

    const again = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    expect(again).toMatchObject({ added: 0, replaced: 1 })
    const copies = await m.TestCase.find({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    expect(copies.map(c => [c._id, c.name])).toEqual([[first!._id, 'Search the catalog']])
  })

  it('never matches one target test twice: a second source test with its old name is added as new', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const first = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
    // The copied test is renamed on the source, and a new test takes its old name.
    await m.TestCase.updateOne({ _id: 'search-local' }, { $set: { name: 'Search the catalog' } })
    await addTest({ _id: 'search-2-local', variantId: LOCAL, name: 'Search products', dependencies: ['fx-local'] }, {})

    const again = await copyTests(scope({ testCaseIds: ['search-local', 'search-2-local'] }), person)
    expect(again).toMatchObject({ added: 1, replaced: 1 })
    const names = (await m.TestCase.find({ variantId: DEV, type: 'test' }).lean()).map(t => t.name).sort()
    expect(names).toEqual(['Search products', 'Search the catalog'])
    expect((await m.TestCase.findById(first!._id).lean())!.name).toBe('Search the catalog')
  })

  it('puts back a copy cut off partway, and a recent one blocks a second copy', async () => {
    const { copyTests, previewCopy, recoverUnfinishedCopies } = await import('../copyTests.js')
    const m = await models()
    await addTest({ _id: 'order-dev', variantId: DEV, name: 'Place an order', description: 'old dev version' }, { code: scriptFor('order-dev', 'old dev code') })
    const { copyId } = await copyTests(scope(), person)

    // As if the process died while writing: the record is still copying.
    await cutOff(copyId, 0)
    expect((await previewCopy(scope())).blocks).toContainEqual({ kind: 'copyGoing' })
    expect(await recoverUnfinishedCopies()).toBe(0)

    await cutOff(copyId, 11 * 60 * 1000)
    expect((await previewCopy(scope())).blocks).not.toContainEqual({ kind: 'copyGoing' })
    expect(await recoverUnfinishedCopies()).toBe(1)
    expect((await m.TestCase.findById('order-dev').lean())!.description).toBe('old dev version')
    expect((await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean())!.scriptCode).toContain('old dev code')
    expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(2)
    const record = await m.TestCopy.findById(copyId).lean()
    expect(record!.status).toBe('rolledBack')
    // Putting it back lets go of the target and starts its thirty days.
    expect(record!.activeTargetVariantId).toBeUndefined()
    expect(record!.retainedFrom).toBeInstanceOf(Date)
  })

  it('puts back a copy cut off partway from the scheduled check, too', async () => {
    const { copyTests } = await import('../copyTests.js')
    await import('@server/application/scheduling/jobs/index.js')
    const { listRegisteredJobs } = await import('@server/application/scheduling/jobRegistry.js')
    const m = await models()
    const job = listRegisteredJobs().find(j => j.jobId === 'testCopyRecovery')
    expect(job).toMatchObject({ editPolicy: 'code-owned-schedule', defaultCron: '*/15 * * * *' })

    const { copyId } = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    await cutOff(copyId, 11 * 60 * 1000)
    const result = await job!.run({ jobId: 'testCopyRecovery', runId: 'r1', log: () => {}, abortSignal: new AbortController().signal })
    expect(result).toMatchObject({ metrics: { recovered: 1 } })
    expect((await m.TestCopy.findById(copyId).lean())!.status).toBe('rolledBack')
    expect(await m.TestCase.countDocuments({ variantId: DEV, name: 'Search products' })).toBe(0)
  })

  it('after a copy cut off partway, a new copy adds the tests again rather than replacing ones that are gone', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const first = await copyTests(scope(), person)
    // As if that copy's process died: its record is still copying, and old.
    await cutOff(first.copyId, 11 * 60 * 1000)

    const second = await copyTests(scope(), person)
    expect(second).toMatchObject({ added: first.added, replaced: 0 })
    expect((await m.TestCopy.findById(first.copyId).lean())!.status).toBe('rolledBack')
    for (const name of ['Place an order', 'Search products', 'Create customer']) {
      expect(await m.TestCase.countDocuments({ variantId: DEV, name }), name).toBe(1)
    }
  })

  it('stops a write that would replace a test that is gone', async () => {
    const { writeCopies } = await import('@server/domain/testCases/index.js')
    await expect(writeCopies([{ _id: 'no-such-test', name: 'x' }], new Set(['no-such-test'])))
      .rejects.toThrow(/no longer exists/)
  })

  it('copies Local to Hosted dev to Staging, then Local to Staging again, replacing the same Staging test', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const STG = 'var-stg'
    await mongoose.connection.db!.collection('variants').insertOne({ _id: STG as never, workspaceId: WS, applicationId: APP, name: 'Staging', status: 'staging' })
    await m.TestData.collection.insertOne({ _id: STG as never, workspaceId: WS, credentials: [{ id: 'login-stg', role: 'Admin', key: 'Admin', steps: [{ name: 'default', method: 'basic', username: 'u' }] }] })
    await addTest({ _id: 'fx-stg', variantId: STG, name: 'sign in as Admin', type: 'fixture', role: 'Admin', file: 'tests/_fixtures/admin.setup.ts' }, {})
    const local = { _id: LOCAL, name: 'Local', baseUrl: 'http://localhost:3000' }
    const dev = { _id: DEV, name: 'Hosted dev', status: 'development' as const }
    const stg = { _id: STG, name: 'Staging', status: 'staging' as const }

    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const devCopy = await m.TestCase.findOne({ variantId: DEV, name: 'Search products' }).lean()
    expect(devCopy!.copiedFromTestCaseId).toBe('search-local')

    await copyTests(scope({ source: { _id: DEV, name: 'Hosted dev', baseUrl: 'https://dev.example.test' }, target: stg, testCaseIds: [String(devCopy!._id)] }), person)
    const stgCopy = await m.TestCase.findOne({ variantId: STG, name: 'Search products' }).lean()
    // A copy of a copy names the original test, not the copy it came from.
    expect(stgCopy!.copiedFromTestCaseId).toBe('search-local')

    await m.TestCase.updateOne({ _id: stgCopy!._id }, { $set: { name: 'Search (staging)' } })
    const again = await copyTests(scope({ source: local, target: stg, testCaseIds: ['search-local'] }), person)
    expect(again).toMatchObject({ added: 0, replaced: 1 })
    expect((await m.TestCase.find({ variantId: STG, type: 'test' }).lean()).map(t => String(t._id))).toEqual([String(stgCopy!._id)])

    // A copy back to where the test started replaces the original itself.
    // Renamed, so only the match to its original can find Local's test.
    await m.TestCase.updateOne({ _id: devCopy!._id }, { $set: { description: 'changed on dev', name: 'Search (dev)' } })
    const back = await copyTests(scope({ source: { _id: DEV, name: 'Hosted dev', baseUrl: 'https://dev.example.test' }, target: { ...dev, _id: LOCAL, name: 'Local' }, testCaseIds: [String(devCopy!._id)] }), person)
    expect(back).toMatchObject({ added: 0, replaced: 1 })
    expect((await m.TestCase.findById('search-local').lean())!.description).toBe('changed on dev')
    expect((await m.TestCase.findById('search-local').lean())!.name).toBe('Search (dev)')
    expect(await m.TestCase.countDocuments({ variantId: LOCAL, name: 'Search (dev)' })).toBe(1)
  })

  it('keeps the target sign-in helper unless asked to replace it', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    await m.TestCase.updateOne({ _id: 'fx-local' }, { $set: { description: 'local sign-in' } })
    await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    expect((await m.TestCase.findById('fx-dev').lean())!.description).toBe('')

    await copyTests(scope({ testCaseIds: ['search-local'], replaceSignInHelpers: true }), person)
    expect((await m.TestCase.findById('fx-dev').lean())).toMatchObject({ description: 'local sign-in', copiedFromTestCaseId: 'fx-local' })
  })

  describe('what blocks a copy', () => {
    it('names a name used twice on either side', async () => {
      const { previewCopy } = await import('../copyTests.js')
      await addTest({ _id: 'dup-local', variantId: LOCAL, name: 'Search products', dependencies: [] })
      expect((await previewCopy(scope())).blocks).toContainEqual({ kind: 'sourceNameRepeated', name: 'Search products' })

      await mongoose.connection.collection('testcases').deleteOne({ _id: 'dup-local' as never })
      await addTest({ _id: 'a-dev', variantId: DEV, name: 'Search products' })
      await addTest({ _id: 'b-dev', variantId: DEV, name: 'Search products', planId: 'plan-other' })
      expect((await previewCopy(scope())).blocks).toContainEqual({ kind: 'targetNameRepeated', name: 'Search products' })
    })

    it('names a Provides label held by a different target test', async () => {
      const { previewCopy } = await import('../copyTests.js')
      await addTest({ _id: 'setup-dev', variantId: DEV, name: 'New customer setup', stateId: 'customer:created' })
      expect((await previewCopy(scope({ testCaseIds: ['order-local'] }))).blocks).toContainEqual({
        kind: 'labelHeldElsewhere', label: 'a created customer', targetTestName: 'New customer setup', sourceTestName: 'Create customer',
      })
    })

    it('names a missing login and a missing Test Data copy, and a run going', async () => {
      const { previewCopy } = await import('../copyTests.js')
      const m = await models()
      await m.TestData.updateOne({ _id: LOCAL }, { $push: { credentials: { id: 'login-shop', role: 'Shopper', key: 'Shopper', steps: [{ name: 'default', method: 'basic', username: 's' }] } } })
      await m.TestCase.updateOne({ _id: 'search-local' }, { $set: { role: 'Shopper' } })
      await m.TestDataSet.collection.insertOne({ _id: 'set-local' as never, workspaceId: WS, applicationId: APP, variantId: LOCAL, name: 'New customers', columns: [], rows: [], createdBy: USER })
      await m.DataBinding.create({ workspaceId: WS, scriptId: 's2', testCaseId: 'search-local', setId: 'set-local' })
      await m.TestRun.collection.insertOne({ _id: 'run-dev' as never, workspaceId: WS, applicationId: APP, variantId: DEV, status: 'pending', startedAt: new Date() })

      const preview = await previewCopy(scope())
      const blocks = preview.blocks
      // One test misses both, and is counted once.
      expect(preview.missingForTests).toBe(1)
      expect(blocks).toContainEqual({ kind: 'missingLogin', role: 'Shopper', testCount: 1 })
      expect(blocks).toContainEqual({ kind: 'missingDataSet', setName: 'New customers', testCount: 1 })
      expect(blocks).toContainEqual({ kind: 'runGoing' })

      const { copyTests, CopyBlockedError } = await import('../copyTests.js')
      await expect(copyTests(scope(), person)).rejects.toBeInstanceOf(CopyBlockedError)
      expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(1)
    })

    it('counts the target\'s own Set for a form as missing while it lacks a column the test reads, until Test Data is imported', async () => {
      const { previewCopy } = await import('../copyTests.js')
      const m = await models()
      const sets = await import('@server/domain/testDataSets/index.js')
      const form = { formId: 'form-sf424', fieldIdPattern: 'doubleDash' as const, sourceFiles: [], importedAt: new Date(), importedByUserId: USER }
      const col = (name: string) => ({ name, type: 'string' as const, sensitive: false, formField: { path: name } })
      // Each variant imported the form on its own; dev's is the older
      // version, without zip_plus4.
      const local = await sets.createTestDataSet({ workspaceId: WS, applicationId: APP, variantId: LOCAL, name: 'SF-424', createdBy: USER, columns: [col('applicant'), col('zip_plus4')], formSchema: form })
      const dev = await sets.createTestDataSet({ workspaceId: WS, applicationId: APP, variantId: DEV, name: 'SF-424', createdBy: USER, columns: [col('applicant')], formSchema: form })
      await m.DataBinding.create({ workspaceId: WS, scriptId: 's2', testCaseId: 'search-local', setId: local._id, fieldMappings: { applicant: 'applicant', zip: 'zip_plus4' } })

      expect((await previewCopy(scope({ testCaseIds: ['search-local'] }))).blocks)
        .toContainEqual({ kind: 'missingDataSet', setName: 'SF-424', testCount: 1 })

      // Importing Test Data gives dev's own Set the column, rather than a
      // second Set, and the copy can go ahead.
      const result = await sets.copySetToVariant({ workspaceId: WS, source: (await sets.findById(WS, local._id))!, sourceVariantId: LOCAL, target: { variantId: DEV, applicationId: APP }, actorUserId: USER })
      expect(result).toMatchObject({ kind: 'columnsAdded', columns: ['zip_plus4'] })
      expect(String(result.copy._id)).toBe(String(dev._id))
      expect((await previewCopy(scope({ testCaseIds: ['search-local'] }))).blocks).toEqual([])
    })
  })

  it('previews new, replaced, only-on-target, and a replaced prerequisite with the target tests that also need it', async () => {
    const { previewCopy } = await import('../copyTests.js')
    await addTest({ _id: 'pre-dev', variantId: DEV, name: 'Create customer', stateId: 'customer:created', dependencies: ['fx-dev'] })
    await addTest({ _id: 'gift-dev', variantId: DEV, name: 'Gift card balance', dependencies: ['pre-dev'] })
    const preview = await previewCopy(scope({ testCaseIds: ['order-local'] }))
    expect(preview).toMatchObject({
      pickedCount: 1,
      copyCount: 2,
      newTests: [{ sourceId: 'order-local', name: 'Place an order' }],
      replacedTests: [{ sourceId: 'pre-local', targetId: 'pre-dev', matchedBy: 'name' }],
      onlyOnTarget: ['Gift card balance'],
      signIn: { roles: ['Admin'], targetHas: ['Admin'] },
      data: { setsWithoutVariant: 1, targetCopies: 0 },
      blocks: [],
      production: false,
    })
    expect(preview.comingAlong).toEqual([{
      sourceId: 'pre-local', name: 'Create customer', kind: 'prerequisite', neededBy: 1,
      replaces: { targetId: 'pre-dev', name: 'Create customer' }, alsoNeededOnTarget: ['Gift card balance'],
    }])
  })

  it('copies nothing when the history save fails, and gives the target back', async () => {
    const { copyTests, HistoryNotSavedError } = await import('../copyTests.js')
    const m = await models()
    fail.history = true
    await expect(copyTests(scope(), person)).rejects.toBeInstanceOf(HistoryNotSavedError)
    expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(1)
    expect(await m.TestCopy.countDocuments({})).toBe(0)

    fail.history = false
    await expect(copyTests(scope(), person)).resolves.toMatchObject({ added: 3 })
  })

  describe('one copy or Undo at a time per target', () => {
    it('lets one record at a time take a target, until it is finished', async () => {
      const copyRecords = await import('@server/domain/testCases/copyRecords.js')
      const claim = (id: string) => copyRecords.claimTargetForCopy({
        _id: id, workspaceId: WS, applicationId: APP, sourceVariantId: LOCAL, targetVariantId: DEV, copiedByUserId: USER,
      })
      expect(await claim('copy-a')).toBe(true)
      expect(await claim('copy-b')).toBe(false)
      await copyRecords.markCopyRolledBack('copy-a')
      expect(await claim('copy-b')).toBe(true)
    })

    it('lets only one of two copies started at once into a variant write', async () => {
      const { copyTests, CopyBlockedError } = await import('../copyTests.js')
      const m = await models()
      const results = await Promise.allSettled([copyTests(scope(), person), copyTests(scope(), person)])

      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
      expect(refused.reason).toBeInstanceOf(CopyBlockedError)
      expect(refused.reason.blocks).toEqual([{ kind: 'copyGoing' }])
      for (const name of ['Place an order', 'Search products', 'Create customer']) {
        expect(await m.TestCase.countDocuments({ variantId: DEV, name }), name).toBe(1)
      }
      expect(await m.TestCopy.find({}).lean()).toMatchObject([{ status: 'copied' }])
    })

    it('refuses a copy while another holds the target, before reading or writing anything', async () => {
      const { copyTests, CopyBlockedError } = await import('../copyTests.js')
      const m = await models()
      const first = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
      await cutOff(first.copyId, 0)
      const testsBefore = await m.TestCase.countDocuments({ variantId: DEV })

      await expect(copyTests(scope(), person)).rejects.toBeInstanceOf(CopyBlockedError)
      expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(testsBefore)
      expect(await m.TestCopy.countDocuments({})).toBe(1)
    })

    it('refuses an Undo while a copy into the same variant holds it', async () => {
      const { copyTests, undoCopy, CopyNotUndoableError } = await import('../copyTests.js')
      const m = await models()
      const first = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
      // Another copy into Hosted dev is writing.
      await m.TestCopy.collection.insertOne({
        _id: 'copy-going' as never, workspaceId: WS, applicationId: APP, sourceVariantId: LOCAL, targetVariantId: DEV,
        copiedByUserId: USER, status: 'copying', activeTargetVariantId: DEV, addedTestCaseIds: [], createdSuiteIds: [],
        replaced: [], createdAt: new Date(), updatedAt: new Date(),
      })

      const refused = await undoCopy(first.copyId, WS, person).catch(e => e)
      expect(refused).toBeInstanceOf(CopyNotUndoableError)
      expect(refused.reason).toBe('copyGoing')
      expect((await m.TestCopy.findById(first.copyId).lean())!.status).toBe('copied')
    })

    it('writes nothing when its target was taken back before it wrote', async () => {
      const { copyTests, CopyBlockedError } = await import('../copyTests.js')
      const m = await models()
      // While the copy saves history, it is counted as cut off and put
      // back, as a copy that waited past ten minutes would be.
      fail.duringHistory = async () => {
        await m.TestCopy.collection.updateOne(
          { status: 'copying' },
          { $set: { status: 'rolledBack' }, $unset: { activeTargetVariantId: '' } },
        )
      }
      await expect(copyTests(scope(), person)).rejects.toBeInstanceOf(CopyBlockedError)
      expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(1)
      expect(await m.TestCopy.find({}).lean()).toMatchObject([{ status: 'rolledBack' }])
    })

    it('puts back a copy that took its target and stopped before saving what it would change', async () => {
      const { copyTests, recoverUnfinishedCopies } = await import('../copyTests.js')
      const m = await models()
      await m.TestCopy.collection.insertOne({
        _id: 'copy-died' as never, workspaceId: WS, applicationId: APP, sourceVariantId: LOCAL, targetVariantId: DEV,
        copiedByUserId: USER, status: 'copying', activeTargetVariantId: DEV, addedTestCaseIds: [], createdSuiteIds: [],
        replaced: [], createdAt: new Date(Date.now() - 11 * 60 * 1000), updatedAt: new Date(Date.now() - 11 * 60 * 1000),
      })
      expect(await recoverUnfinishedCopies()).toBe(1)
      expect(await m.TestCase.countDocuments({ variantId: DEV })).toBe(1)
      await expect(copyTests(scope(), person)).resolves.toMatchObject({ added: 3 })
    })
  })

  it('puts the target back when a write fails partway', async () => {
    const { copyTests, CopyRolledBackError } = await import('../copyTests.js')
    const m = await models()
    await addTest({ _id: 'order-dev', variantId: DEV, name: 'Place an order', description: 'old dev version' }, { code: scriptFor('order-dev', 'old dev code') })
    await m.TestSuite.create({ _id: 'suite-dev', workspaceId: WS, applicationId: APP, variantId: DEV, name: 'Dev only', testCaseIds: ['order-dev'] })
    const rowsBefore = await m.TestCase.find({ variantId: DEV }).sort({ _id: 1 }).lean()
    fail.scriptCopyAt = 2

    await expect(copyTests(scope(), person)).rejects.toBeInstanceOf(CopyRolledBackError)

    const rowsAfter = await m.TestCase.find({ variantId: DEV }).sort({ _id: 1 }).lean()
    const strip = (rows: typeof rowsAfter) => rows.map(({ updatedAt: _u, ...r }) => r)
    expect(strip(rowsAfter)).toEqual(strip(rowsBefore))
    expect((await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean())!.scriptCode).toContain('old dev code')
    expect(await m.TestScript.countDocuments({ variantId: DEV })).toBe(2)
    expect(await m.TestSuite.countDocuments({ variantId: DEV })).toBe(1)
    expect(await m.DataBinding.countDocuments({ testCaseId: { $nin: ['order-local'] } })).toBe(0)
    expect((await m.TestCopy.findOne({}).lean())!.status).toBe('rolledBack')
  })

  describe('undo', () => {
    it('puts replaced tests back, removes added ones, and keeps a test changed since', async () => {
      const { copyTests, undoCopy, CopyNotUndoableError } = await import('../copyTests.js')
      const m = await models()
      await addTest({ _id: 'order-dev', variantId: DEV, name: 'Place an order', description: 'old dev version', file: 'tests/dev-order.spec.ts' }, { code: scriptFor('order-dev', 'old dev code') })
      await m.DataBinding.create({ _id: 'link-dev', workspaceId: WS, scriptId: 's', testCaseId: 'order-dev', setId: 'set-old' })
      const { copyId } = await copyTests(scope(), person)
      const searchCopy = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
      const preCopy = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'pre-local' }).lean()

      // Someone edits one added test after the copy.
      await new Promise(r => setTimeout(r, 5))
      await m.TestCase.updateOne({ _id: searchCopy!._id }, { $set: { description: 'edited on dev' } })

      const undone = await undoCopy(copyId, WS, person)
      expect(undone.kept).toEqual([{ id: String(searchCopy!._id), name: 'Search products' }])
      expect(undone.restored).toBe(1)

      const order = await m.TestCase.findById('order-dev').lean()
      expect(order).toMatchObject({ description: 'old dev version', file: 'tests/dev-order.spec.ts' })
      expect(order!.copiedFromTestCaseId).toBeUndefined()
      expect((await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean())!.scriptCode).toContain('old dev code')
      expect(await m.DataBinding.findOne({ testCaseId: 'order-dev' }).lean()).toMatchObject({ _id: 'link-dev', setId: 'set-old' })
      expect(await m.TestCase.findById(preCopy!._id).lean()).toBeNull()
      expect(await m.TestCase.findById(searchCopy!._id).lean()).not.toBeNull()
      expect(await m.TestSuite.countDocuments({ variantId: DEV, name: 'Checkout' })).toBe(0)
      expect((await m.TestCopy.findById(copyId).lean())).toMatchObject({ status: 'undone', undoneByUserId: USER })

      await expect(undoCopy(copyId, WS, person)).rejects.toBeInstanceOf(CopyNotUndoableError)
    })

    it('keeps a test whose Test Data link changed since, and the prerequisite it needs', async () => {
      const { copyTests, undoCopy } = await import('../copyTests.js')
      const m = await models()
      const { copyId } = await copyTests(scope({ testCaseIds: ['order-local'] }), person)
      const order = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'order-local' }).lean()
      const pre = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'pre-local' }).lean()

      await new Promise(r => setTimeout(r, 5))
      await m.DataBinding.updateOne({ testCaseId: order!._id }, { $set: { setId: 'set-other' } })

      const undone = await undoCopy(copyId, WS, person)
      expect(undone.kept.map(k => k.name).sort()).toEqual(['Create customer', 'Place an order'])
      expect(undone.removed).toBe(0)
      expect(await m.TestCase.findById(pre!._id).lean()).not.toBeNull()
      expect((await m.TestCase.findById(order!._id).lean())!.dependencies).toContain(String(pre!._id))
    })

    it('finishes an Undo cut off partway, from the tests it chose to leave', async () => {
      const { copyTests, undoCopy, recoverUnfinishedCopies, CopyUndoInterruptedError } = await import('../copyTests.js')
      const m = await models()
      await addTest({ _id: 'order-dev', variantId: DEV, name: 'Place an order', description: 'old dev version' }, { code: scriptFor('order-dev', 'old dev code') })
      const { copyId } = await copyTests(scope(), person)
      const search = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()
      await new Promise(r => setTimeout(r, 5))
      await m.TestCase.updateOne({ _id: search!._id }, { $set: { description: 'edited on dev' } })

      fail.restore = true
      await expect(undoCopy(copyId, WS, person)).rejects.toBeInstanceOf(CopyUndoInterruptedError)
      const cut = await m.TestCopy.findById(copyId).lean()
      expect(cut).toMatchObject({ status: 'undoing', undoKeptTestCaseIds: [String(search!._id)], activeTargetVariantId: DEV })
      // Its thirty days stop while the Undo still has to be finished.
      expect(cut!.retainedFrom).toBeUndefined()

      // A copy into the variant waits while the Undo is recent.
      const { previewCopy } = await import('../copyTests.js')
      expect((await previewCopy(scope())).blocks).toContainEqual({ kind: 'copyGoing' })

      fail.restore = false
      await m.TestCopy.collection.updateOne({ _id: copyId as never }, { $set: { undoneAt: new Date(Date.now() - 11 * 60 * 1000) } })
      expect(await recoverUnfinishedCopies()).toBe(1)
      const finished = await m.TestCopy.findById(copyId).lean()
      expect(finished!.status).toBe('undone')
      expect(finished!.activeTargetVariantId).toBeUndefined()
      expect(finished!.retainedFrom).toBeInstanceOf(Date)
      expect((await m.TestCase.findById('order-dev').lean())!.description).toBe('old dev version')
      expect((await m.TestScript.findOne({ testCaseId: 'order-dev' }).lean())!.scriptCode).toContain('old dev code')
      expect((await m.TestCase.findById(search!._id).lean())!.description).toBe('edited on dev')
    })

    it('refuses another workspace', async () => {
      const { copyTests, undoCopy, CopyNotUndoableError } = await import('../copyTests.js')
      const { copyId } = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
      await expect(undoCopy(copyId, 'ws-other', person)).rejects.toBeInstanceOf(CopyNotUndoableError)
    })
  })

  it('keeps finished copy records for thirty days, and never one still needed to put a variant back', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    // An index from an earlier build, on when the record was made, which
    // would delete a cut-off record. Startup's index sync removes it.
    await m.TestCopy.collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 60 })
    await m.TestCopy.syncIndexes()
    const indexes = await m.TestCopy.collection.indexes()
    const ttls = indexes.filter(i => i.expireAfterSeconds !== undefined)
    expect(ttls).toMatchObject([{ key: { retainedFrom: 1 }, expireAfterSeconds: 30 * 24 * 60 * 60 }])
    expect(indexes.find(i => i.name === 'activeTargetVariantId_1_unique')).toMatchObject({ unique: true })

    // Only a finished record has the date the thirty days count from.
    const { copyId } = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    expect((await m.TestCopy.findById(copyId).lean())!.retainedFrom).toBeInstanceOf(Date)
    await cutOff(copyId, 0)
    expect((await m.TestCopy.findById(copyId).lean())!.retainedFrom).toBeUndefined()
  })
})

describe.skipIf(!available)('a source that adds Test Data Sets and logins', () => {
  /** Add a Set or a login to Hosted dev, as an import's additions write them. */
  async function addSetToDev(id: string): Promise<void> {
    const m = await models()
    await m.TestDataSet.collection.insertOne({ _id: id as never, workspaceId: WS, applicationId: APP, variantId: DEV, name: id, columns: [], rows: [], createdBy: USER })
  }
  async function addLoginToDev(id: string, role: string): Promise<void> {
    const m = await models()
    await m.TestData.collection.updateOne(
      { _id: DEV as never },
      { $push: { credentials: { id, role, roles: [role], key: role, steps: [{ name: 'default', method: 'basic', username: 'u' }] } } } as never,
    )
  }
  async function loginIdsOnDev(): Promise<string[]> {
    const m = await models()
    return ((await m.TestData.collection.findOne({ _id: DEV as never }))!.credentials as Array<{ id: string }>).map(c => c.id)
  }

  /** The Local variant as the source, adding these Sets and logins. `seen`
   * records what the copy's record held, and how many scripts were
   * written, when the additions were written. */
  async function adding(
    sets: string[],
    logins: Array<{ id: string; role: string }>,
    seen: Array<Record<string, unknown>> = [],
    testCaseIds = ['search-local'],
  ) {
    const { variantSource } = await import('../copyTests.js')
    const base = scope()
    return {
      ...base,
      testCaseIds,
      from: {
        ...variantSource(base),
        additions: async () => ({
          setIds: sets,
          loginIds: logins.map(l => l.id),
          loginRoles: logins.map(l => l.role),
          write: async () => {
            const m = await models()
            const record = await m.TestCopy.findOne({}).lean()
            seen.push({ addedSetIds: record!.addedSetIds, addedLoginIds: record!.addedLoginIds, scriptsWritten: fail.scriptCopies })
            for (const id of sets) await addSetToDev(id)
            for (const l of logins) await addLoginToDev(l.id, l.role)
          },
        }),
      },
    }
  }

  it('writes them before any test, with their ids saved in the record first', async () => {
    const { copyTests } = await import('../copyTests.js')
    const m = await models()
    const seen: Array<Record<string, unknown>> = []
    const { copyId } = await copyTests(await adding(['set-added'], [{ id: 'login-added', role: 'Buyer' }], seen), person)

    expect(seen).toEqual([{ addedSetIds: ['set-added'], addedLoginIds: ['login-added'], scriptsWritten: 0 }])
    expect(await m.TestDataSet.countDocuments({ _id: 'set-added' })).toBe(1)
    expect(await loginIdsOnDev()).toEqual(['login-dev', 'login-added'])
    expect(await m.TestCopy.findById(copyId).lean()).toMatchObject({ status: 'copied', addedSetIds: ['set-added'], addedLoginIds: ['login-added'] })
  })

  it('takes them back when a write fails partway', async () => {
    const { copyTests, CopyRolledBackError } = await import('../copyTests.js')
    const m = await models()
    fail.scriptCopyAt = 1

    await expect(copyTests(await adding(['set-added'], [{ id: 'login-added', role: 'Buyer' }]), person)).rejects.toBeInstanceOf(CopyRolledBackError)
    expect(await m.TestDataSet.countDocuments({ _id: 'set-added' })).toBe(0)
    expect(await loginIdsOnDev()).toEqual(['login-dev'])
    expect((await m.TestCopy.findOne({}).lean())!.status).toBe('rolledBack')
  })

  it('on Undo, keeps a Set and a login a kept test still uses, and removes the rest', async () => {
    const { copyTests, undoCopy } = await import('../copyTests.js')
    const m = await models()
    const { copyId } = await copyTests(await adding(
      ['set-used', 'set-unused'],
      [{ id: 'login-used', role: 'Buyer' }, { id: 'login-unused', role: 'Auditor' }],
    ), person)
    const search = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'search-local' }).lean()

    // After the copy, the copied test is edited to read one added Set and
    // sign in with one added login, so Undo keeps it.
    await new Promise(r => setTimeout(r, 5))
    await m.TestCase.updateOne({ _id: search!._id }, { $set: { role: 'Buyer', loginId: 'login-used' } })
    await m.DataBinding.create({ workspaceId: WS, scriptId: 's', testCaseId: String(search!._id), setId: 'set-used' })

    const undone = await undoCopy(copyId, WS, person)
    expect(undone.kept.map(k => k.name)).toEqual(['Search products'])
    expect((await m.TestDataSet.find({ variantId: DEV }).lean()).map(s => String(s._id))).toEqual(['set-used'])
    expect(await loginIdsOnDev()).toEqual(['login-dev', 'login-used'])
  })

  it('reads an older record, with no added Sets or logins, as adding none', async () => {
    const { copyTests, undoCopy } = await import('../copyTests.js')
    const m = await models()
    const { copyId } = await copyTests(scope({ testCaseIds: ['search-local'] }), person)
    const record = await m.TestCopy.findById(copyId).lean()
    expect(record!.addedSetIds).toBeUndefined()
    expect(record!.addedLoginIds).toBeUndefined()
    await undoCopy(copyId, WS, person)
    expect(await loginIdsOnDev()).toEqual(['login-dev'])
  })

  describe('a copied test that signs in with a login the source adds', () => {
    /** A Local test that signs in as Buyer, a role Local has a login for and
     * Hosted dev doesn't. */
    async function addBuyerTest(): Promise<void> {
      const m = await models()
      await m.TestData.collection.updateOne(
        { _id: LOCAL as never },
        { $push: { credentials: { id: 'login-local-buyer', role: 'Buyer', roles: ['Buyer'], key: 'Buyer', steps: [{ name: 'default', method: 'basic', username: 'b' }] } } } as never,
      )
      await addTest({ _id: 'buy-local', variantId: LOCAL, name: 'Buy a gift card', role: 'Buyer', file: 'tests/buy-a-gift-card.spec.ts' }, {})
    }
    const buyerLogin = [{ id: 'login-buyer', role: 'Buyer' }]

    it('is blocked between variants, and copied when the source adds the login, signing in with it', async () => {
      const { copyTests, previewCopy } = await import('../copyTests.js')
      const m = await models()
      await addBuyerTest()
      expect((await previewCopy(scope({ testCaseIds: ['buy-local'] }))).blocks).toEqual([{ kind: 'missingLogin', role: 'Buyer', testCount: 1 }])

      const withLogin = await adding([], buyerLogin, [], ['buy-local'])
      expect((await previewCopy(withLogin)).blocks).toEqual([])
      await copyTests(withLogin, person)
      expect(await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'buy-local' }).lean()).toMatchObject({ role: 'Buyer', loginId: 'login-buyer' })
      expect(await loginIdsOnDev()).toEqual(['login-dev', 'login-buyer'])
    })

    it('takes the login back with the test when a write fails', async () => {
      const { copyTests, CopyRolledBackError } = await import('../copyTests.js')
      const m = await models()
      await addBuyerTest()
      fail.scriptCopyAt = 1

      await expect(copyTests(await adding([], buyerLogin, [], ['buy-local']), person)).rejects.toBeInstanceOf(CopyRolledBackError)
      expect(await m.TestCase.countDocuments({ variantId: DEV, copiedFromTestCaseId: 'buy-local' })).toBe(0)
      expect(await loginIdsOnDev()).toEqual(['login-dev'])
    })

    it('on Undo, removes the login with the test, and keeps it while the test is kept', async () => {
      const { copyTests, undoCopy } = await import('../copyTests.js')
      const m = await models()
      await addBuyerTest()

      const first = await copyTests(await adding([], buyerLogin, [], ['buy-local']), person)
      await undoCopy(first.copyId, WS, person)
      expect(await m.TestCase.countDocuments({ variantId: DEV, copiedFromTestCaseId: 'buy-local' })).toBe(0)
      expect(await loginIdsOnDev()).toEqual(['login-dev'])

      const second = await copyTests(await adding([], buyerLogin, [], ['buy-local']), person)
      const copied = await m.TestCase.findOne({ variantId: DEV, copiedFromTestCaseId: 'buy-local' }).lean()
      await new Promise(r => setTimeout(r, 5))
      await m.TestCase.updateOne({ _id: copied!._id }, { $set: { description: 'edited on dev' } })
      const undone = await undoCopy(second.copyId, WS, person)
      expect(undone.kept.map(k => k.name)).toEqual(['Buy a gift card'])
      expect(await loginIdsOnDev()).toEqual(['login-dev', 'login-buyer'])
    })
  })
})
