/**
 * A test's cleanup steps and its no-cleanup note, saved by `upsertByName`
 * against real Mongoose. Only a real document reaches the upsert's
 * overwrite branch, so a mocked model would test the insert branch alone:
 * written when sent, cleared when sent empty, kept when left out.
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

const TEST_DB = 'ottotester-cleanup-fields-integration-test'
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
  describe.skip('cleanup fields: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = { workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1', name: 'Add a new employee' }
  const steps = [{ perform: 'Find the employee by name and delete it', expect: [{ kind: 'freeform', text: 'The employee is gone' }], schemaVersion: 1 }]
  const saved = async (id: string) => (await testCaseRepo.findById(id))!

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  beforeEach(async () => {
    await TestCase.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('upsertByName with a cleanup', () => {
    it('writes the steps on insert, keeps them when left out, and clears them when sent empty', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, cleanupSteps: steps } as never)
      expect((await saved(created._id)).cleanupSteps).toEqual([expect.objectContaining({ perform: 'Find the employee by name and delete it' })])

      await testCaseRepo.upsertByName({ ...base } as never)
      expect((await saved(created._id)).cleanupSteps).toHaveLength(1)

      await testCaseRepo.upsertByName({ ...base, cleanupSteps: [] } as never)
      expect((await saved(created._id)).cleanupSteps).toBeUndefined()
    })

    it('keeps the cleanup when the test gains a Provides label', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, cleanupSteps: steps } as never)
      expect(await testCaseRepo.addStateIdIfAbsent(created._id, 'employee:created')).toBe(true)
      const row = await saved(created._id)
      expect(row.stateId).toBe('employee:created')
      expect(row.cleanupSteps).toHaveLength(1)
    })

    it('swaps the steps for a no-cleanup note on the overwrite branch, and clears the note when sent empty', async () => {
      const created = await testCaseRepo.upsertByName({ ...base, cleanupSteps: steps } as never)

      await testCaseRepo.upsertByName({ ...base, cleanupSteps: [], noCleanupReason: 'Employees can only be archived.' } as never)
      expect(await saved(created._id)).toMatchObject({ noCleanupReason: 'Employees can only be archived.' })
      expect((await saved(created._id)).cleanupSteps).toBeUndefined()

      await testCaseRepo.upsertByName({ ...base, noCleanupReason: '' } as never)
      expect((await saved(created._id)).noCleanupReason).toBeUndefined()
    })
  })
}
