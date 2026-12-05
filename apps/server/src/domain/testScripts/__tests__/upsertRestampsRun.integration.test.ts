/**
 * A regenerated script belongs to the run that regenerated it.
 *
 * **The bug this guards.** The generator-quality auditor finds a run's
 * output by `createdByRunId`. `upsertByTestCase` set that field only on
 * insert, so when a resume regenerated a failing script — the one thing a
 * resume exists to do — the row kept the id of the run that first created
 * it. The generator reported the case as written, the auditor's fetch found
 * no script belonging to the current run, and the regenerated script went
 * ungraded. Exactly the defect an earlier fix closed, surviving on its most
 * important path.
 *
 * A mocked model cannot catch this: the overwrite branch reads a live
 * document and calls `save()`, so the behavior only exists against a real
 * connection. That is also why the original fix's live verification missed
 * it — the repro used only fresh cases and never took the overwrite branch.
 *
 * **Skip-when-unreachable.** Mirrors the sibling integration tests: probe
 * Mongo at file load on the conventional dev port (27018), skip if absent.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-upsert-restamp-run-integration-test'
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
  name: 'Checkout',
}

describe.skipIf(!mongoReachable)('upsertByTestCase — run attribution on overwrite', () => {
  it('restamps createdByRunId when a later run regenerates the script', async () => {
    await testScriptRepo.upsertByTestCase({
      ...base, scriptCode: 'first', createdByRunId: 'run-1',
    })
    await testScriptRepo.upsertByTestCase({
      ...base, scriptCode: 'regenerated', createdByRunId: 'run-2',
    })

    const rows = await TestScript.find({ testCaseId: 'case-1' }).lean()
    expect(rows).toHaveLength(1) // overwrite, not a second row
    expect(rows[0]!.scriptCode).toBe('regenerated')
    expect(rows[0]!.createdByRunId).toBe('run-2')
  })

  it('marks a rewritten script as not yet run, and keeps the result when the code is unchanged', async () => {
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-1' })
    await TestScript.updateOne({ testCaseId: 'case-1' }, { $set: { healthStatus: 'passing' } })
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-2' })
    expect((await TestScript.findOne({ testCaseId: 'case-1' }).lean())!.healthStatus).toBe('passing')
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'rewritten', createdByRunId: 'run-3' })
    expect((await TestScript.findOne({ testCaseId: 'case-1' }).lean())!.healthStatus).toBe('unknown')
  })

  it('makes the regenerated script findable as the new run’s output', async () => {
    // The end the restamp exists for: this lookup is how the auditor
    // decides what a run produced. Before the fix it returned nothing here,
    // so a regenerated script was never graded.
    await testScriptRepo.upsertByTestCase({
      ...base, scriptCode: 'first', createdByRunId: 'run-1',
    })
    await testScriptRepo.upsertByTestCase({
      ...base, scriptCode: 'regenerated', createdByRunId: 'run-2',
    })

    const forNewRun = await testScriptRepo.findGeneratedScriptsByRunForCases('run-2', ['case-1'])
    expect(forNewRun.map(s => s.scriptCode)).toEqual(['regenerated'])

    // And it no longer counts as the earlier run's output — otherwise the
    // old run's score set would grow every time a later run touched it.
    const forOldRun = await testScriptRepo.findGeneratedScriptsByRunForCases('run-1', ['case-1'])
    expect(forOldRun).toHaveLength(0)
  })

  it('still stamps the creating run on a first write', async () => {
    await testScriptRepo.upsertByTestCase({
      ...base, scriptCode: 'first', createdByRunId: 'run-1',
    })
    const row = await TestScript.findOne({ testCaseId: 'case-1' }).lean()
    expect(row!.createdByRunId).toBe('run-1')
  })
})
