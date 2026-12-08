/**
 * At startup, a run the server restart cut off is marked failed with its
 * saved reason, for the phase it was in. A finished run keeps its outcome.
 *
 * Real Mongo: the reason is saved by an update, and an update drops a field
 * the schema doesn't list, without a word.
 */
import mongoose from 'mongoose'
import { afterAll, describe, expect, it } from 'vitest'

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-run-reaper-test'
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
const { create, findById, reapOrphanedRunningRuns } = await import('@server/domain/testRuns/runRepository.js')

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

const base = { workspaceId: 'ws-reaper', applicationId: 'app-1', variantId: 'v-1', templateId: 'tpl-1', testSuiteId: '' }

describe.skipIf(!mongoReachable)('reapOrphanedRunningRuns', () => {
  it("marks each running run failed with its phase's reason, and leaves a finished one alone", async () => {
    await create({ ...base, _id: 'run-writing', status: 'running', currentPhase: 'generating' } as never)
    await create({ ...base, _id: 'run-no-phase', status: 'running' })
    await create({ ...base, _id: 'run-done', status: 'completed' })

    const reaped = await reapOrphanedRunningRuns(phase => `restarted during ${phase ?? 'nothing'}`)

    expect(reaped.map(r => r.runId).sort()).toEqual(['run-no-phase', 'run-writing'])
    expect(reaped.find(r => r.runId === 'run-writing')).toEqual({ runId: 'run-writing', workspaceId: 'ws-reaper', currentPhase: 'generating' })
    const writing = (await findById('run-writing'))!.toObject()
    expect(writing.status).toBe('failed')
    expect(writing.errorReason).toBe('restarted during generating')
    expect(writing.completedAt).toBeInstanceOf(Date)
    expect((await findById('run-no-phase'))!.toObject().errorReason).toBe('restarted during nothing')
    const done = (await findById('run-done'))!.toObject()
    expect(done.status).toBe('completed')
    expect(done.errorReason).toBeUndefined()
  })
})
