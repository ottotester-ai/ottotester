/**
 * Real-Mongoose test of the startup pass that removes what was saved while
 * OttoTester ran a team's tests as they were: seed an imported test with
 * its script, a script marked imported with no test, an ordinary test,
 * the helper-files collection and a credentials record with settings. Run
 * it, check only the imported rows go and the rest lose the old fields,
 * then run it again and check it does nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { removeAsIsImportedTests, SUPPORT_FILES_COLLECTION } from '../removeAsIsImportedTests.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-remove-as-is-imported-tests-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try {
      await mongoose.disconnect()
    } catch {
      /* ignore */
    }
    return false
  }
}

const reachable = await probeMongo()
const suite = reachable ? describe : describe.skip
if (!reachable) {
  // eslint-disable-next-line no-console
  console.warn(`[removeAsIsImportedTests.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

suite('removeAsIsImportedTests — real Mongoose', () => {
  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) await mongoose.connect(TEST_URI)
    await Promise.all([TestCase.init(), TestScript.init()])
  })
  afterAll(async () => {
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
  })
  beforeEach(async () => {
    const db = mongoose.connection.db!
    await Promise.all(['testcases', 'testscripts', 'testdata', 'testsuites', 'testcopies'].map(c => db.collection(c).deleteMany({})))
    if ((await db.listCollections({ name: SUPPORT_FILES_COLLECTION }).toArray()).length > 0) {
      await db.collection(SUPPORT_FILES_COLLECTION).drop()
    }
  })

  async function seed() {
    const db = mongoose.connection.db!
    const testRow = (id: string, extra: Record<string, unknown> = {}) => ({
      _id: id, workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1', name: id, ...extra,
    })
    await db.collection('testcases').insertMany([
      testRow('tc-imported', { importedFrom: { source: 'team-tests', path: 'e2e/greet.spec.ts', reads: [] } }),
      testRow('tc-script-only'),
      testRow('tc-ours'),
    ] as never)
    const scriptRow = (id: string, testCaseId: string, extra: Record<string, unknown> = {}) => ({
      _id: id, workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1', testCaseId, name: testCaseId,
      scriptCode: '//', hash: id, createdByRunId: 'run-1', ...extra,
    })
    await db.collection('testscripts').insertMany([
      scriptRow('sc-imported', 'tc-imported', { source: 'imported' }),
      scriptRow('sc-script-only', 'tc-script-only', { source: 'imported' }),
      scriptRow('sc-orphan', 'tc-gone', { source: 'imported' }),
      scriptRow('sc-ours', 'tc-ours', { source: 'generated' }),
    ] as never)
    const copy = (id: string, status: string, extra: Record<string, unknown>) => ({
      _id: id, workspaceId: 'ws-1', applicationId: 'app-1', sourceVariantId: 'v-1', targetVariantId: 'v-1',
      copiedByUserId: 'u-1', status, addedTestCaseIds: [], createdSuiteIds: [], replaced: [], ...extra,
    })
    await db.collection('testcopies').insertMany([
      // A re-import cut off partway, which recovery would replay: it
      // replaced a test that has since been deleted, saved with its script.
      copy('copy-interrupted', 'copying', { replaced: [{
        testCaseId: 'tc-replaced',
        testCase: JSON.stringify({ _id: 'tc-replaced', importedFrom: { source: 'team-tests', path: 'e2e/a.spec.ts' } }),
        testScript: JSON.stringify({ _id: 'sc-replaced', source: 'imported' }),
        dataBinding: null, suiteIds: ['suite-1'],
      }] }),
      // A finished import Undo would replay: it added an imported test.
      copy('copy-finished', 'copied', { addedTestCaseIds: ['tc-imported'] }),
      // An ordinary copy between variants stays.
      copy('copy-ours', 'copied', { addedTestCaseIds: ['tc-ours'], replaced: [{
        testCaseId: 'tc-old', testCase: JSON.stringify({ _id: 'tc-old' }), testScript: JSON.stringify({ _id: 'sc-old', source: 'generated' }),
        dataBinding: null, suiteIds: [],
      }] }),
    ] as never)
    await db.collection(SUPPORT_FILES_COLLECTION).insertOne({ _id: 'sf-1', variantId: 'v-1', source: 'team-tests', path: 'utils/greet.ts' } as never)
    await db.collection('testdata').insertMany([
      { _id: 'td-1', workspaceId: 'ws-1', variantId: 'v-1', settings: [{ name: 'API_BASE', value: 'x' }] },
      { _id: 'td-2', workspaceId: 'ws-1', variantId: 'v-2' },
    ] as never)
  }

  it('deletes the imported tests and scripts and the copy records that would put them back, drops the helper files, and clears the old fields from the rest', async () => {
    await seed()
    const db = mongoose.connection.db!

    const result = await removeAsIsImportedTests()

    expect(result).toEqual({ testsDeleted: 2, scriptsDeleted: 1, copyRecordsDeleted: 2, scriptsUnmarked: 1, supportFilesDropped: true, settingsCleared: 1 })
    expect((await db.collection('testcopies').find().toArray()).map(c => c._id)).toEqual(['copy-ours'])
    expect((await db.collection('testcases').find().toArray()).map(t => t._id)).toEqual(['tc-ours'])
    expect(await db.collection('testscripts').find().toArray()).toEqual([expect.objectContaining({ _id: 'sc-ours' })])
    expect(await db.collection('testscripts').findOne({ _id: 'sc-ours' } as never)).not.toHaveProperty('source')
    expect(await db.listCollections({ name: SUPPORT_FILES_COLLECTION }).toArray()).toHaveLength(0)
    expect(await db.collection('testdata').findOne({ _id: 'td-1' } as never)).not.toHaveProperty('settings')
  })

  it('does nothing on a second start', async () => {
    await seed()
    await removeAsIsImportedTests()
    const logs: string[] = []
    expect(await removeAsIsImportedTests((_, msg) => logs.push(msg)))
      .toEqual({ testsDeleted: 0, scriptsDeleted: 0, copyRecordsDeleted: 0, scriptsUnmarked: 0, supportFilesDropped: false, settingsCleared: 0 })
    expect(logs).toEqual([])
  })
})
