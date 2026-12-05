/**
 * Real-Mongoose integration test for `markWasConsumed`'s answer. The healer
 * reports a test as having used up its setup only when this resolves true,
 * so it must say whether a test case was actually matched. A mocked model
 * can't show that: `matchedCount` comes from the database.
 *
 * Skip-when-unreachable, like the sibling integration tests: CI brings Mongo
 * up on 27018, host-side runs without it skip cleanly.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-case-was-consumed-integration-test'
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
  describe.skip('markWasConsumed: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const { testCaseRepo } = await import('../caseRepository.js')

  const base = { workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1', name: 'Create a user' }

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

  describe('markWasConsumed', () => {
    it('saves the marker and resolves true for a test case that exists', async () => {
      const created = await testCaseRepo.upsertByName(base as never)
      expect(await testCaseRepo.markWasConsumed(created._id, 'The setup was used up.')).toBe(true)
      expect(await testCaseRepo.findById(created._id)).toMatchObject({ wasConsumed: true, wasConsumedDiagnosis: 'The setup was used up.' })
    })

    it('resolves false, and saves nothing, for a test case that no longer exists', async () => {
      const created = await testCaseRepo.upsertByName(base as never)
      await TestCase.deleteOne({ _id: created._id })
      expect(await testCaseRepo.markWasConsumed(created._id, 'The setup was used up.')).toBe(false)
      expect(await TestCase.countDocuments({})).toBe(0)
    })
  })
}
