/**
 * The two dates Resume reads to decide whether a failing script gets one
 * retry before it is rewritten: `lastPassedAt` and `rerunFailedAt`.
 *
 * **Why a real database.** Clearing the pass date on a rewrite happens in
 * `upsertByTestCase`'s overwrite branch, which reads a live document, sets
 * a path to undefined and calls `save()`. Whether that removes the field
 * only shows against a real connection; a mocked model would report
 * whatever the mock was told. The lean view Resume reads is a projection,
 * and a field left out of it is simply absent, which only a real query
 * shows too.
 *
 * **Skip-when-unreachable.** Mirrors the sibling integration tests: probe
 * Mongo at file load on the conventional dev port (27018), skip if absent.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { TestScript } from '@server/db/models/TestScript.js'

const TEST_DB = 'ottotester-resume-retry-history-integration-test'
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
  name: 'Login as Workspace Admin',
}

const passedAt = new Date('2026-11-06T19:00:00Z')

async function existingScriptThatPassed(): Promise<void> {
  await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-1' })
  await TestScript.updateOne({ testCaseId: 'case-1' }, { $set: { healthStatus: 'failing', lastPassedAt: passedAt } })
}

describe.skipIf(!mongoReachable)('upsertByTestCase — the pass date on a rewrite', () => {
  it('clears the pass date when the code changes, since the new code has not passed', async () => {
    await existingScriptThatPassed()
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'rewritten', createdByRunId: 'run-2' })
    const row = await TestScript.findOne({ testCaseId: 'case-1' }).lean()
    expect(row!.scriptCode).toBe('rewritten')
    expect(row!.lastPassedAt).toBeUndefined()
    expect(row!.healthStatus).toBe('unknown')
  })

  it('keeps the pass date when the same code is written again', async () => {
    await existingScriptThatPassed()
    await testScriptRepo.upsertByTestCase({ ...base, scriptCode: 'first', createdByRunId: 'run-2' })
    const row = await TestScript.findOne({ testCaseId: 'case-1' }).lean()
    expect(row!.lastPassedAt).toEqual(passedAt)
  })
})

describe.skipIf(!mongoReachable)('markRerunFailed and the lean view Resume reads', () => {
  it('records a failed retry without touching the pass date', async () => {
    await existingScriptThatPassed()
    await testScriptRepo.markRerunFailed(['case-1'])
    const row = await TestScript.findOne({ testCaseId: 'case-1' }).lean()
    expect(row!.rerunFailedAt).toBeInstanceOf(Date)
    expect(row!.rerunFailedAt!.getTime()).toBeGreaterThan(passedAt.getTime())
    // The generator's working examples still see that this code passed.
    expect(row!.lastPassedAt).toEqual(passedAt)
  })

  it('hands Resume both dates for each failing script', async () => {
    await existingScriptThatPassed()
    await testScriptRepo.markRerunFailed(['case-1'])
    const rows = await testScriptRepo.findFailingForVariant({ variantId: 'var-1', statuses: ['failing'], lean: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.testCaseId).toBe('case-1')
    expect(rows[0]!.lastPassedAt).toEqual(passedAt)
    expect(rows[0]!.rerunFailedAt).toBeInstanceOf(Date)
  })

  it('does nothing for an empty list', async () => {
    await existingScriptThatPassed()
    await testScriptRepo.markRerunFailed([])
    const row = await TestScript.findOne({ testCaseId: 'case-1' }).lean()
    expect(row!.rerunFailedAt).toBeUndefined()
  })
})
