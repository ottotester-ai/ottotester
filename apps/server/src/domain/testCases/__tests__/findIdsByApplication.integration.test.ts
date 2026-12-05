/**
 * `findIdsByApplication` with a list of ids, against real Mongoose.
 *
 * A run template that names specific tests asks this which of them still
 * exist, and the run starts with only those. The answer is the filter
 * itself (the application, and the ids), which a mocked model would only
 * repeat back. So it runs against a real collection:
 *
 *   - a deleted test is not returned;
 *   - a test from another application is not returned;
 *   - an empty list returns nothing, never the whole application;
 *   - with no list, every test of the application, as before.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-find-ids-by-application-integration-test'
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

if (!mongoReachable) {
  describe.skip('findIdsByApplication: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { testCaseRepo } = await import('../caseRepository.js')
  const cases = () => mongoose.connection.db!.collection('testcases')

  async function insertTest(id: string, applicationId: string, createdAt: Date) {
    await cases().insertOne({
      _id: id as never, workspaceId: 'ws-1', applicationId, variantId: `v-${applicationId}`,
      planId: 'plan-1', name: `Test ${id}`, type: 'test', status: 'scripted', createdAt,
    })
  }

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await cases().deleteMany({})
    await insertTest('tc-first', 'app-1', new Date('2026-01-01'))
    await insertTest('tc-second', 'app-1', new Date('2026-01-02'))
    await insertTest('tc-elsewhere', 'app-2', new Date('2026-01-03'))
  })
  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  })

  describe('findIdsByApplication: real-Mongoose integration', () => {
    it('leaves out a test that was deleted', async () => {
      await cases().deleteOne({ _id: 'tc-first' as never })
      expect(await testCaseRepo.findIdsByApplication('app-1', ['tc-first', 'tc-second'])).toEqual(['tc-second'])
    })

    it('leaves out a test from another application', async () => {
      expect(await testCaseRepo.findIdsByApplication('app-1', ['tc-second', 'tc-elsewhere'])).toEqual(['tc-second'])
    })

    it('returns nothing for an empty list, not the whole application', async () => {
      expect(await testCaseRepo.findIdsByApplication('app-1', [])).toEqual([])
    })

    it('returns every test of the application when no list is given', async () => {
      expect(await testCaseRepo.findIdsByApplication('app-1')).toEqual(['tc-first', 'tc-second'])
    })
  })
}
