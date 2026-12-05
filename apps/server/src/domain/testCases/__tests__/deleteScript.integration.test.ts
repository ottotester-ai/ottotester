/**
 * Real-Mongoose integration test for deleting a test's script while keeping
 * the test: `deleteScriptById` and `deleteScriptsByVariant`.
 *
 * Real Mongo because the behavior under test is the `$unset` of the test's
 * `testScriptId` and the workspace filter, which a mocked model cannot
 * check. Git is mocked here; the spec removal itself is tested against a
 * real repository in `appRepo.test.ts`.
 *
 * Skip-when-unreachable: probe Mongo at the dev port (27018) at file load;
 * CI brings the container up, host-side runs without Mongo skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const git = vi.hoisted(() => ({
  upsertCanonicalOnMain: vi.fn(async (_opts: unknown) => ({ committed: true })),
  syncApplicationToMain: vi.fn(async () => ({ committed: true })),
  removeCanonicalFromMain: vi.fn(),
}))
vi.mock('@server/infrastructure/git/appRepo.js', () => git)

// A hook into the bulk delete, run while it deletes, so a test can save a
// new script at that moment as the generator might.
const during = vi.hoisted(() => ({ delete: undefined as undefined | (() => Promise<void>) }))
vi.mock('@server/domain/testScripts/scriptRepository.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/testScripts/scriptRepository.js')>(
    '@server/domain/testScripts/scriptRepository.js',
  )
  return {
    ...actual,
    deleteByIdsInWorkspace: async (...a: Parameters<typeof actual.deleteByIdsInWorkspace>) => {
      const res = await actual.deleteByIdsInWorkspace(...a)
      await during.delete?.()
      return res
    },
  }
})

const WS = 'ws-delete-script'
const APP = 'app-delete-script'
const VARIANT = 'variant-a'
const OTHER_VARIANT = 'variant-b'

// The git sync reads the app's name; a stub app avoids the full model.
vi.mock('@server/db/models/index.js', () => {
  const app = { _id: 'app-delete-script', name: 'App', workspaceId: 'ws-delete-script' }
  const chain = () => ({ select: () => ({ lean: async () => app }) })
  return { Application: { findById: chain, findOne: chain } }
})

const TEST_DB = 'ottotester-delete-script-integration-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500, autoIndex: false })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

let testCaseRepo: typeof import('../caseRepository.js').testCaseRepo

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  ;({ testCaseRepo } = await import('../caseRepository.js'))
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.collection('testcases').deleteMany({})
  await mongoose.connection.db!.collection('testscripts').deleteMany({})
  git.upsertCanonicalOnMain.mockClear()
  git.syncApplicationToMain.mockClear()
  during.delete = undefined
})

const cases = () => mongoose.connection.db!.collection('testcases')
const scripts = () => mongoose.connection.db!.collection('testscripts')

/** A test with a script, linked both ways, as the generator leaves them. */
async function testWithScript(
  id: string,
  opts: { variantId?: string; workspaceId?: string; status?: string } = {},
) {
  const variantId = opts.variantId ?? VARIANT
  const workspaceId = opts.workspaceId ?? WS
  await cases().insertOne({
    _id: `tc-${id}` as never, workspaceId, applicationId: APP, variantId,
    name: `Test ${id}`, type: 'test', status: opts.status ?? 'scripted',
    testScriptId: `s-${id}`, updatedAt: new Date(),
  })
  await scripts().insertOne({
    _id: `s-${id}` as never, workspaceId, applicationId: APP, variantId,
    testCaseId: `tc-${id}`, name: `Test ${id}`, scriptCode: 'test()',
  })
}

describe.skipIf(!mongoReachable)('deleteScriptById', () => {
  it('deletes the script, keeps the test, clears its link and syncs git', async () => {
    await testWithScript('one')

    expect(await testCaseRepo.deleteScriptById(WS, 's-one')).toBe(true)

    expect(await scripts().findOne({ _id: 's-one' as never })).toBeNull()
    const tc = await cases().findOne({ _id: 'tc-one' as never })
    expect(tc).not.toBeNull()
    expect(tc).not.toHaveProperty('testScriptId')
    // Back to planned, so a resumed run writes the script again.
    expect(tc).toMatchObject({ status: 'planned' })
    // The git sync is passed no script, which removes the spec.
    expect(git.upsertCanonicalOnMain).toHaveBeenCalledTimes(1)
    expect(git.upsertCanonicalOnMain.mock.calls[0]![0]).toMatchObject({ testScript: null })
  })

  it('keeps a blocked test blocked', async () => {
    await testWithScript('blocked', { status: 'blocked' })
    await testCaseRepo.deleteScriptById(WS, 's-blocked')
    expect(await cases().findOne({ _id: 'tc-blocked' as never })).toMatchObject({ status: 'blocked' })
  })

  it('finishes the job on a retry when the script is already gone', async () => {
    await testWithScript('two')
    await scripts().deleteOne({ _id: 's-two' as never })

    expect(await testCaseRepo.deleteScriptById(WS, 's-two')).toBe(true)

    expect(await cases().findOne({ _id: 'tc-two' as never })).not.toHaveProperty('testScriptId')
    expect(git.upsertCanonicalOnMain).toHaveBeenCalledTimes(1)
  })

  it('reports not found when there is neither a script nor a test pointing at it', async () => {
    expect(await testCaseRepo.deleteScriptById(WS, 's-missing')).toBe(false)
    expect(git.upsertCanonicalOnMain).not.toHaveBeenCalled()
  })

  it('changes nothing for a script in another workspace', async () => {
    await testWithScript('three', { workspaceId: 'ws-someone-else' })

    expect(await testCaseRepo.deleteScriptById(WS, 's-three')).toBe(false)

    expect(await scripts().findOne({ _id: 's-three' as never })).not.toBeNull()
    expect(await cases().findOne({ _id: 'tc-three' as never })).toMatchObject({ testScriptId: 's-three' })
  })
})

describe.skipIf(!mongoReachable)('deleteScriptsByVariant', () => {
  it('deletes the variant\'s scripts, clears every link in it, and syncs git once', async () => {
    await testWithScript('a1')
    await testWithScript('a2')
    await testWithScript('b1', { variantId: OTHER_VARIANT })

    expect(await testCaseRepo.deleteScriptsByVariant({ workspaceId: WS, applicationId: APP, variantId: VARIANT })).toBe(2)

    expect(await scripts().countDocuments({ variantId: VARIANT })).toBe(0)
    expect(await cases().countDocuments({ variantId: VARIANT, testScriptId: { $exists: true } })).toBe(0)
    expect(await cases().countDocuments({ variantId: VARIANT, status: 'scripted' })).toBe(0)
    // The other variant is untouched.
    expect(await scripts().countDocuments({ variantId: OTHER_VARIANT })).toBe(1)
    expect(await cases().findOne({ _id: 'tc-b1' as never })).toMatchObject({ testScriptId: 's-b1' })
    expect(git.syncApplicationToMain).toHaveBeenCalledTimes(1)
  })

  it('clears links left dangling by an earlier failed delete', async () => {
    await testWithScript('a3')
    await scripts().deleteOne({ _id: 's-a3' as never })

    expect(await testCaseRepo.deleteScriptsByVariant({ workspaceId: WS, applicationId: APP, variantId: VARIANT })).toBe(0)

    expect(await cases().findOne({ _id: 'tc-a3' as never })).not.toHaveProperty('testScriptId')
    expect(git.syncApplicationToMain).toHaveBeenCalledTimes(1)
  })

  it('keeps the link of a script saved while the delete runs', async () => {
    await testWithScript('a4')
    await cases().insertOne({
      _id: 'tc-new' as never, workspaceId: WS, applicationId: APP, variantId: VARIANT,
      name: 'Test new', type: 'test', status: 'planned', updatedAt: new Date(),
    })
    // The generator saves a script and links it after the old ones are gone.
    during.delete = async () => {
      await scripts().insertOne({
        _id: 's-new' as never, workspaceId: WS, applicationId: APP, variantId: VARIANT,
        testCaseId: 'tc-new', name: 'Test new', scriptCode: 'test()',
      })
      await cases().updateOne({ _id: 'tc-new' as never }, { $set: { testScriptId: 's-new', status: 'scripted' } })
    }

    await testCaseRepo.deleteScriptsByVariant({ workspaceId: WS, applicationId: APP, variantId: VARIANT })

    expect(await cases().findOne({ _id: 'tc-a4' as never })).not.toHaveProperty('testScriptId')
    expect(await cases().findOne({ _id: 'tc-new' as never })).toMatchObject({ testScriptId: 's-new', status: 'scripted' })
  })

  it('does not sync git when there was nothing to delete', async () => {
    await testCaseRepo.deleteScriptsByVariant({ workspaceId: WS, applicationId: APP, variantId: VARIANT })
    expect(git.syncApplicationToMain).not.toHaveBeenCalled()
  })
})
