/**
 * A finished run's count of tests that were not written survives the save.
 *
 * Real Mongo, per the test-depth rule: the run's summary is saved by an
 * update, and an update drops a nested key the schema does not list,
 * without a word. The count was once dropped exactly that way, so a run
 * that lost two of its tests was saved as "4 of 4 passed". A mocked model
 * accepts any key, so only a real database shows whether the field holds.
 */
import mongoose from 'mongoose'
import { afterAll, describe, expect, it } from 'vitest'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-run-summary-not-written-test'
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
const { create, updateRunStatus, findById } = await import('@server/domain/testRuns/runRepository.js')

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const base = {
  workspaceId: 'ws-not-written',
  applicationId: 'app-1',
  variantId: 'v-1',
  templateId: 'tpl-1',
  testSuiteId: '',
}

describe.skipIf(!mongoReachable)('a run summary with tests that were not written', () => {
  it('keeps the count through the finishing update, apart from total', async () => {
    const run = await create({ ...base, _id: 'run-not-written', status: 'running' })
    await updateRunStatus(run._id, {
      status: 'completed',
      summary: { total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 2 },
    })

    const saved = await findById(run._id)
    expect(saved?.toObject().summary).toEqual({ total: 4, passed: 4, failed: 0, skipped: 0, generationFailed: 2 })
    // Stored, not only cast on read: the raw document has it too.
    const raw = await mongoose.connection.db!.collection('testruns').findOne({ _id: run._id as never })
    expect(raw?.summary.generationFailed).toBe(2)
  })

  it('leaves it absent when every test was written', async () => {
    const run = await create({ ...base, _id: 'run-all-written', status: 'running' })
    await updateRunStatus(run._id, {
      status: 'completed',
      summary: { total: 4, passed: 4, failed: 0, skipped: 0 },
    })

    const saved = await findById(run._id)
    expect(saved?.toObject().summary).not.toHaveProperty('generationFailed')
  })
})
