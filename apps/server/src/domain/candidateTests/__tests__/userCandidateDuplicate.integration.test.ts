/**
 * A person adding or editing a proposed test so it matches one the app
 * already has: real-Mongoose integration.
 *
 * "Matches" is the unique `(applicationId, contentHash)` index, over the
 * name, description and steps after trimming, archived tests included.
 * Only a real index can refuse the write, so a mocked model cannot reach
 * any of this:
 *
 *   - `createUserCandidate` and `updateCandidate` turn the refusal into
 *     `CandidateDuplicateError` and save nothing.
 *   - A trim-only difference is a duplicate; different steps are not.
 *   - The proposer's bulk write still counts a repeat as an unchanged
 *     duplicate instead of failing.
 *
 * "Add as a suggestion" catches the same error to settle two saves at
 * once; `addAsSuggestion.integration.test.ts` covers that race.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-user-candidate-duplicate-integration'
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
  describe.skip('user candidate duplicates: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const repo = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { afterAll, beforeAll, beforeEach } = await import('vitest')

  const WS = 'ws-candidate-duplicate'
  const APP = 'app-candidate-duplicate'

  const checkout = {
    workspaceId: WS,
    applicationId: APP,
    name: 'Checkout works',
    description: 'A signed-in shopper can pay for the cart',
    steps: [{ perform: 'Pay with a test card', expect: [{ kind: 'freeform' as const, description: 'The order is placed' }] }],
  }
  const signIn = { ...checkout, name: 'Sign in works', description: 'A shopper can sign in' }

  const count = () => CandidateTest.countDocuments({ applicationId: APP })

  beforeAll(async () => {
    // The unique index is the rule under test; build it first.
    await CandidateTest.syncIndexes()
  })
  beforeEach(async () => {
    await CandidateTest.deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('createUserCandidate', () => {
    it('refuses the same name, description and steps with CandidateDuplicateError and saves nothing', async () => {
      await repo.createUserCandidate(checkout)
      const err = await repo.createUserCandidate(checkout).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(repo.CandidateDuplicateError)
      // The database's own error is kept for the server log.
      expect(((err as Error).cause as { code?: number }).code).toBe(11000)
      expect(await count()).toBe(1)
    })

    it('refuses a name that differs only by spaces at the start or end', async () => {
      await repo.createUserCandidate(checkout)
      await expect(repo.createUserCandidate({ ...checkout, name: '  Checkout works  ' }))
        .rejects.toBeInstanceOf(repo.CandidateDuplicateError)
      expect(await count()).toBe(1)
    })

    it('refuses a match with an archived test', async () => {
      const first = await repo.createUserCandidate(checkout)
      await repo.softDelete(first._id)
      await expect(repo.createUserCandidate(checkout)).rejects.toBeInstanceOf(repo.CandidateDuplicateError)
      expect(await count()).toBe(1)
    })

    it('adds a test with the same name and description but different steps', async () => {
      await repo.createUserCandidate(checkout)
      await repo.createUserCandidate({
        ...checkout,
        steps: [{ perform: 'Pay with a gift card', expect: [{ kind: 'freeform' as const, description: 'The order is placed' }] }],
      })
      expect(await count()).toBe(2)
    })
  })

  describe('updateCandidate', () => {
    it('refuses an edit that makes one test match another, and leaves the edited test as it was', async () => {
      await repo.createUserCandidate(checkout)
      const other = await repo.createUserCandidate(signIn)

      await expect(repo.updateCandidate(other._id, { name: checkout.name, description: checkout.description }))
        .rejects.toBeInstanceOf(repo.CandidateDuplicateError)

      const row = await CandidateTest.findById(other._id).lean().exec()
      expect(row).toMatchObject({ name: signIn.name, description: signIn.description, contentHash: other.contentHash })
    })
  })

  describe('upsertProposedCandidates', () => {
    it('two writes of the same idea at once save one and count the other as an unchanged duplicate', async () => {
      const write = () => repo.upsertProposedCandidates({
        workspaceId: WS, applicationId: APP, referenceDocId: 'doc-1', proposerVersion: 'test@1',
        candidates: [{ name: checkout.name, description: checkout.description, steps: checkout.steps, tags: [] }],
      })
      const results = await Promise.all([write(), write()])
      expect(results.reduce((n, r) => n + r.inserted, 0)).toBe(1)
      expect(results.reduce((n, r) => n + r.unchangedDuplicates, 0)).toBe(1)
      expect(await count()).toBe(1)
    })
  })
}
