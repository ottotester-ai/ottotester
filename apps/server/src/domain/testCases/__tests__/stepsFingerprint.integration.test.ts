/**
 * Real-Mongoose test that a test's steps give the same fingerprint as the
 * planner held them and as the Tests page reads them back
 * (`fingerprintTestSteps`). A plan review is stamped with the first and
 * compared with the second, so if a save added a default, an id or a key
 * in a new order, every Plan badge would turn gray. Only a real save shows
 * what the stored document holds.
 *
 * Skip-when-unreachable, like the sibling integration tests.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@server/db/models/index.js', () => ({ Application: {} }))
vi.mock('@server/infrastructure/git/appRepo.js', () => ({
  removeCanonicalFromMain: vi.fn(),
  upsertCanonicalOnMain: vi.fn(),
}))

const TEST_DB = 'ottotester-steps-fingerprint-integration-test'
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
  describe.skip('fingerprintTestSteps: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { testCaseRepo } = await import('../caseRepository.js')
  const { fingerprintTestSteps } = await import('../stepsFingerprint.js')

  const steps = [
    { perform: 'Open checkout', expect: [] },
    { perform: 'Change the address to 12 High Street', expect: [{ kind: 'visible', target: 'the new address', value: true }, { kind: 'text_equals', target: 'the order total', value: '$27.00' }] },
  ]

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('fingerprintTestSteps', () => {
    it('is the same for the steps as planned and as read back, by id and by variant', async () => {
      const saved = await testCaseRepo.upsertByName({ workspaceId: 'ws-1', applicationId: 'app-1', planId: 'plan-1', variantId: 'variant-1', name: 'Change the address', mcpSteps: steps } as never)
      const planned = fingerprintTestSteps(steps)
      expect(fingerprintTestSteps((await testCaseRepo.findById(saved._id))!.mcpSteps)).toBe(planned)
      const [listed] = await testCaseRepo.findAllByVariant('variant-1', 'ws-1')
      expect(fingerprintTestSteps(listed!.mcpSteps)).toBe(planned)
    })
  })
}
