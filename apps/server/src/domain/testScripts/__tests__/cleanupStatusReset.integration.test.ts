/**
 * A script's `cleanupStatus` describes its saved code, so every write that
 * replaces the code clears it, and the next run sets it again: a
 * regenerated script, the linter's write-back, and a saved fix. Left
 * alone, a rewritten script would keep an old "not confirmed" and the test
 * page would offer Run and Fix for code whose cleanup has never run.
 *
 * **Why a real database.** The rewrite path reads a live document, sets a
 * path to undefined and calls `save()`, and the other two use `$unset`;
 * whether the field is gone only shows against a real connection. Skips
 * when Mongo isn't reachable on the dev port, like its siblings.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-cleanup-status-reset-integration-test'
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

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

afterAll(async () => {
  if (!mongoReachable) return
  try { await mongoose.connection.db!.dropDatabase() } catch { /* ignore */ }
  await mongoose.disconnect()
})

beforeEach(async () => {
  if (!mongoReachable) return
  await TestScript.deleteMany({})
})

const base = {
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  variantId: 'var-1',
  testCaseId: 'case-1',
  name: 'Add a new employee',
}

async function scriptWhoseCleanupDidNotConfirm(): Promise<void> {
  await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-1' })
  await TestScript.updateOne({ testCaseId: 'case-1' }, { $set: { healthStatus: 'passing', cleanupStatus: 'not-confirmed' } })
}

const statusOf = async () => (await TestScript.findOne({ testCaseId: 'case-1' }).lean())!.cleanupStatus

describe.skipIf(!mongoReachable)('a write that replaces a script\'s code clears its cleanupStatus', () => {
  it('a regenerated script', async () => {
    await scriptWhoseCleanupDidNotConfirm()
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'rewritten', createdByRunId: 'run-2' })
    expect(await statusOf()).toBeUndefined()
  })

  it('but not the same code written again', async () => {
    await scriptWhoseCleanupDidNotConfirm()
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-2' })
    expect(await statusOf()).toBe('not-confirmed')
  })

  it("the linter's write-back", async () => {
    await scriptWhoseCleanupDidNotConfirm()
    await testScriptRepo.applyLinterScriptCode({ testCaseId: 'case-1' }, 'linted', 'run-2')
    expect(await statusOf()).toBeUndefined()
  })

  it('a saved fix', async () => {
    await scriptWhoseCleanupDidNotConfirm()
    expect(await testScriptRepo.recordHealing('case-1', 'healed', 'run-2', 'first', 'reason', 'changes')).toBe(true)
    expect(await statusOf()).toBeUndefined()
  })

  it('code edited by hand, but not a save of the same code', async () => {
    await scriptWhoseCleanupDidNotConfirm()
    const id = String((await TestScript.findOne({ testCaseId: 'case-1' }).lean())!._id)
    await testScriptRepo.updateOneByIdInWorkspace(id, 'ws-1', { scriptCode: 'first' })
    expect(await statusOf()).toBe('not-confirmed')
    const updated = await testScriptRepo.updateOneByIdInWorkspace(id, 'ws-1', { scriptCode: 'edited by hand' })
    expect(updated!.scriptCode).toBe('edited by hand')
    expect(await statusOf()).toBeUndefined()
  })

  it('a fix with no script to take it reports so', async () => {
    expect(await testScriptRepo.recordHealing('case-missing', 'healed', 'run-2', 'first', 'reason', 'changes')).toBe(false)
  })
})
