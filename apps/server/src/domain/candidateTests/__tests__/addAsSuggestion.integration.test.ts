/**
 * "Add as a proposed test" and the coverage reads behind it: real-Mongoose
 * integration.
 *
 * These rules live in a unique index, a duplicate-key race, conditional
 * updates and `$nin` queries, none of which a mocked model can reach:
 *
 *   - `findOrCreateUserCandidate` ends on one suggestion under concurrent
 *     calls, returns an archived match as archived, and reports a
 *     fingerprint match with different text as a conflict.
 *   - `testCaseRepo.linkToCandidate` links one test and refuses a test
 *     linked elsewhere in the meantime.
 *   - `getCandidateCoverage` end to end: a deleted script makes a
 *     suggestion planned, and a test linked to an archived suggestion is
 *     uncounted until the suggestion is restored.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-add-as-suggestion-integration'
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
  describe.skip('add as a suggestion: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const repo = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { testCaseRepo } = await import('@server/domain/testCases/caseRepository.js')
  const { getCandidateCoverage } = await import('@server/application/testReporting/coverage/candidateCoverage.js')
  const { afterAll, beforeAll, beforeEach } = await import('vitest')

  const WS = 'ws-add-suggestion'
  const APP = 'app-add-suggestion'
  const V1 = 'variant-1'
  const V2 = 'variant-2'

  const testCases = () => mongoose.connection.db!.collection('testcases')
  const testScripts = () => mongoose.connection.db!.collection('testscripts')

  /** A test row with only the fields these rules read. Raw insert so the
   * test controls exactly what is (and is not) on the document. */
  async function insertTest(over: Record<string, unknown> & { _id: string }) {
    await testCases().insertOne({
      workspaceId: WS, applicationId: APP, variantId: V1, name: over._id, type: 'test',
      updatedAt: new Date(), ...over,
    } as never)
  }

  const text = {
    workspaceId: WS,
    applicationId: APP,
    name: 'Search for a design patent',
    description: 'Quick Lookup with D prefix',
    steps: [{ perform: 'Type D123', expect: [{ kind: 'freeform' as const, description: 'Results show D123' }] }],
  }

  beforeAll(async () => {
    // The unique (applicationId, contentHash) index is what makes the
    // concurrent case safe; build it before anything relies on it.
    await CandidateTest.syncIndexes()
  })
  beforeEach(async () => {
    await CandidateTest.deleteMany({})
    await testCases().deleteMany({})
    await testScripts().deleteMany({})
  })
  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('findOrCreateUserCandidate', () => {
    it('two concurrent calls with the same text produce one suggestion', async () => {
      const [a, b] = await Promise.all([
        repo.findOrCreateUserCandidate(text),
        repo.findOrCreateUserCandidate(text),
      ])
      expect(await CandidateTest.countDocuments({ applicationId: APP })).toBe(1)
      const ids = [a, b].map(r => (r.outcome === 'conflict' ? null : r.candidate._id))
      expect(ids[0]).toBe(ids[1])
      expect([a.outcome, b.outcome].sort()).toEqual(['created', 'existing'])
    })

    it('creates through the user builder, so re-proposing keeps it', async () => {
      const r = await repo.findOrCreateUserCandidate(text)
      expect(r.outcome).toBe('created')
      const row = await CandidateTest.findById(r.outcome === 'created' ? r.candidate._id : '').lean().exec()
      expect(row?.source).toBe('user-created')
      expect(row?.userEdited).toBe(true)
      expect(row?.referenceDocId).toBeNull()

      await repo.clearProposedForApplication(APP)
      expect(await CandidateTest.countDocuments({ applicationId: APP })).toBe(1)
    })

    it('returns an archived match as archived and leaves it archived', async () => {
      const first = await repo.findOrCreateUserCandidate(text)
      const id = first.outcome === 'created' ? first.candidate._id : ''
      await repo.softDelete(id)

      const again = await repo.findOrCreateUserCandidate(text)
      expect(again).toMatchObject({ outcome: 'existing', archived: true })
      expect((await CandidateTest.findById(id).lean().exec())?.active).toBe(false)
    })

    it('reports a fingerprint match with different steps as a conflict and creates nothing', async () => {
      // perform "a|b" expecting "c" fingerprints the same as perform "a"
      // expecting "b" and "c", because step parts are joined with "|".
      const one = { ...text, steps: [{ perform: 'a|b', expect: [{ kind: 'freeform' as const, description: 'c' }] }] }
      const two = {
        ...text,
        steps: [{
          perform: 'a',
          expect: [{ kind: 'freeform' as const, description: 'b' }, { kind: 'freeform' as const, description: 'c' }],
        }],
      }
      expect(repo.computeCandidateContentHash(one)).toBe(repo.computeCandidateContentHash(two))

      const created = await repo.findOrCreateUserCandidate(one)
      const clash = await repo.findOrCreateUserCandidate(two)
      expect(created.outcome).toBe('created')
      expect(clash).toEqual({
        outcome: 'conflict',
        existingId: created.outcome === 'created' ? created.candidate._id : '',
      })
      expect(await CandidateTest.countDocuments({ applicationId: APP })).toBe(1)
    })

    it('a saved suggestion whose link was never written is reused on the next click', async () => {
      // The crash case: the first click saved the suggestion, then stopped.
      await insertTest({ _id: 't-1' })
      const first = await repo.findOrCreateUserCandidate(text)
      const id = first.outcome === 'created' ? first.candidate._id : ''

      const second = await repo.findOrCreateUserCandidate(text)
      expect(second).toMatchObject({ outcome: 'existing', archived: false })
      expect(await testCaseRepo.linkToCandidate('t-1', id)).toBe(true)
      expect((await testCases().findOne({ _id: 't-1' as never }))?.candidateTestId).toBe(id)
      expect(await CandidateTest.countDocuments({ applicationId: APP })).toBe(1)
    })
  })

  describe('testCaseRepo.linkToCandidate', () => {
    it('links only the selected test, even when another shares its missing link', async () => {
      await insertTest({ _id: 't-v1', candidateTestId: 'c-deleted' })
      await insertTest({ _id: 't-v2', variantId: V2, candidateTestId: 'c-deleted' })

      expect(await testCaseRepo.linkToCandidate('t-v1', 'c-new', 'c-deleted')).toBe(true)
      expect((await testCases().findOne({ _id: 't-v1' as never }))?.candidateTestId).toBe('c-new')
      expect((await testCases().findOne({ _id: 't-v2' as never }))?.candidateTestId).toBe('c-deleted')
    })

    it('refuses a test linked elsewhere since the caller read it, and a sign-in helper', async () => {
      await insertTest({ _id: 't-moved', candidateTestId: 'c-someone-else' })
      await insertTest({ _id: 't-helper', type: 'fixture' })
      expect(await testCaseRepo.linkToCandidate('t-moved', 'c-new')).toBe(false)
      expect(await testCaseRepo.linkToCandidate('t-helper', 'c-new')).toBe(false)
      expect((await testCases().findOne({ _id: 't-helper' as never }))?.candidateTestId).toBeUndefined()
    })

    it('is a no-op success when the test already links to the target', async () => {
      await insertTest({ _id: 't-1', candidateTestId: 'c-new' })
      expect(await testCaseRepo.linkToCandidate('t-1', 'c-new')).toBe(true)
    })
  })

  describe('getCandidateCoverage against real data', () => {
    it('counts statuses, treats a deleted script as no script, and lists uncounted tests', async () => {
      const ready = await repo.createUserCandidate({ ...text, name: 'Ready one' })
      const gone = await repo.createUserCandidate({ ...text, name: 'Script deleted' })
      const archived = await repo.createUserCandidate({ ...text, name: 'Archived one' })
      await repo.softDelete(archived._id)

      await testScripts().insertOne({ _id: 's-pass' as never, variantId: V1, healthStatus: 'passing' })
      await insertTest({ _id: 't-ready', candidateTestId: ready._id, testScriptId: 's-pass' })
      await insertTest({ _id: 't-gone', candidateTestId: gone._id, testScriptId: 's-deleted' })
      await insertTest({ _id: 't-archived', candidateTestId: archived._id })
      await insertTest({ _id: 't-unlinked' })
      await insertTest({ _id: 't-dangling', candidateTestId: 'c-no-longer-exists' })
      await insertTest({ _id: 't-helper', type: 'fixture' })
      await insertTest({ _id: 't-other-variant', variantId: V2 })

      const cov = await getCandidateCoverage({ workspaceId: WS, applicationId: APP, variantId: V1 })
      const status = Object.fromEntries(cov.byCandidate.map(r => [r.name, r.status]))
      expect(status).toEqual({ 'Ready one': 'ready', 'Script deleted': 'planned' })
      expect(cov.summary).toEqual({ total: 2, proposed: 0, planned: 1, scripted: 0, ready: 1 })
      expect(cov.authoredCount).toBe(1)
      expect([...cov.uncountedTestIds].sort()).toEqual(['t-archived', 't-dangling', 't-unlinked'])

      // Restore brings the archived suggestion and its test back.
      await repo.updateCandidate(archived._id, { active: true })
      const after = await getCandidateCoverage({ workspaceId: WS, applicationId: APP, variantId: V1 })
      expect(after.totalActiveCandidates).toBe(3)
      expect([...after.uncountedTestIds].sort()).toEqual(['t-dangling', 't-unlinked'])
      expect(after.byCandidate.find(r => r.name === 'Archived one')?.status).toBe('planned')
    })
  })
}
