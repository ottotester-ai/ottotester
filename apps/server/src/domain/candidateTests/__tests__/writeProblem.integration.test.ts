/**
 * Real-Mongoose integration test for the reason a test was not written,
 * kept on the proposed test it came from (`writeProblem`): recorded by a
 * run, replaced by a later one, and cleared when the person edits the
 * proposed test or a later run writes it.
 *
 * Real Mongo because the field is a nested subdocument with required
 * parts, and the clear on edit rides `updateCandidate`'s own `$unset`,
 * which a mocked model cannot check.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-write-problem-integration'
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

if (!mongoReachable) {
  describe.skip('writeProblem: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const repo = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { afterAll, beforeAll, beforeEach } = await import('vitest')

  beforeAll(async () => { await mongoose.connection.db!.dropDatabase() })
  beforeEach(async () => { await CandidateTest.deleteMany({}) })
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  })

  const proposed = () => repo.createUserCandidate({
    workspaceId: 'ws-1', applicationId: 'app-1',
    name: 'Open a result in the document viewer',
    description: 'Selecting a result opens the document',
    steps: [{ perform: 'Select a search result', expect: [{ kind: 'freeform', description: 'The document viewer opens' }] }],
  })
  const problem = (runId: string) => ({
    reason: "OttoTester couldn't see one step working in the app, so it didn't save a test with guessed checks.",
    steps: ['Preview only shows a thumbnail; the Open text link opens the document.'],
    runId,
  })
  const stored = async (id: string) => (await CandidateTest.findById(id).lean())!.writeProblem

  describe('writeProblem on a proposed test', () => {
    it('records the reason with its steps and run, and a later run replaces it', async () => {
      const c = await proposed()
      await repo.recordWriteProblem(c._id, problem('run-1'))
      expect(await stored(c._id)).toMatchObject({ ...problem('run-1'), at: expect.any(Date) })
      await repo.recordWriteProblem(c._id, problem('run-2'))
      expect((await stored(c._id))!.runId).toBe('run-2')
    })

    it('clears it when a later run writes a test, and clearing twice is harmless', async () => {
      const c = await proposed()
      await repo.recordWriteProblem(c._id, problem('run-1'))
      await repo.clearWriteProblem(c._id)
      expect(await stored(c._id)).toBeUndefined()
      await repo.clearWriteProblem(c._id)
      expect(await stored(c._id)).toBeUndefined()
    })

    it('clears it when the person edits the steps, but not on a priority change', async () => {
      const c = await proposed()
      await repo.recordWriteProblem(c._id, problem('run-1'))
      await repo.updateCandidate(c._id, { priority: 'P0' })
      expect(await stored(c._id)).toBeDefined()
      await repo.updateCandidate(c._id, {
        steps: [{ perform: 'Click the Open text link', expect: [{ kind: 'freeform', description: 'The document opens in a new tab' }] }],
      })
      expect(await stored(c._id)).toBeUndefined()
    })
  })
}
