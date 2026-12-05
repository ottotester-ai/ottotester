/**
 * Real-Mongoose test that a test's `keepsAllChecks` and the code of its
 * checks (`sourceChecks`) are saved on create, set by a re-plan that sends
 * them, and kept by one that doesn't. The update
 * builder lists fields one by one, so only a real save shows the overwrite
 * branch writes it.
 *
 * Skip-when-unreachable, like the sibling integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-case-keeps-checks-integration-test'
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
  describe.skip('keepsAllChecks: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = { workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1', name: 'Finds a stopword' }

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

  describe('keepsAllChecks', () => {
    it('is saved on create, and absent on a test planned without it', async () => {
      const kept = await testCaseRepo.upsertByName({ ...base, keepsAllChecks: true } as never)
      expect((await testCaseRepo.findById(kept._id))!.keepsAllChecks).toBe(true)
      const plain = await testCaseRepo.upsertByName({ ...base, name: 'Sorts by date' } as never)
      expect((await testCaseRepo.findById(plain._id))!.keepsAllChecks).toBeUndefined()
    })

    it('is set by a re-plan that sends it, and kept by one that leaves it out', async () => {
      const created = await testCaseRepo.upsertByName({ ...base } as never)
      expect((await testCaseRepo.findById(created._id))!.keepsAllChecks).toBeUndefined()
      // The overwrite branch writes it, not only the insert.
      await testCaseRepo.upsertByName({ ...base, keepsAllChecks: true } as never)
      expect((await testCaseRepo.findById(created._id))!.keepsAllChecks).toBe(true)
      // A later re-plan from an ordinary pick, or with no link, never clears it.
      await testCaseRepo.upsertByName({ ...base } as never)
      expect((await testCaseRepo.findById(created._id))!.keepsAllChecks).toBe(true)
    })
  })

  describe('sourceChecks', () => {
    const first = [{ words: 'The box is checked', code: 'expect(box).toBeChecked()' }]
    const second = [{ words: 'Two chips show', code: 'expect(chips).toHaveCount(2)', runs: 'always' }, { words: 'The banner shows', code: 'expect(banner).toBeVisible()', runs: 'sometimes', swallowed: true }, ...first]
    const saved = async (id: string) => (await testCaseRepo.findById(id))!.sourceChecks

    it('is saved on create, and absent on a test planned without it', async () => {
      const kept = await testCaseRepo.upsertByName({ ...base, sourceChecks: first } as never)
      expect(await saved(kept._id)).toEqual(first)
      const plain = await testCaseRepo.upsertByName({ ...base, name: 'Sorts by date', sourceChecks: [] } as never)
      expect(await saved(plain._id)).toBeUndefined()
    })

    it('is written over by a re-plan that sends it, kept by one that leaves it out, and cleared by an empty one', async () => {
      const created = await testCaseRepo.upsertByName({ ...base } as never)
      expect(await saved(created._id)).toBeUndefined()
      await testCaseRepo.upsertByName({ ...base, sourceChecks: first } as never)
      expect(await saved(created._id)).toEqual(first)
      await testCaseRepo.upsertByName({ ...base, sourceChecks: second } as never)
      expect(await saved(created._id)).toEqual(second)
      await testCaseRepo.upsertByName({ ...base } as never)
      expect(await saved(created._id)).toEqual(second)
      await testCaseRepo.upsertByName({ ...base, sourceChecks: [] } as never)
      expect(await saved(created._id)).toBeUndefined()
    })
  })
}
