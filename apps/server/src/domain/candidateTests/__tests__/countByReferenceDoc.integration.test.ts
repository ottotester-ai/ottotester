/**
 * `countCandidatesByReferenceDoc` — real-Mongoose integration tests.
 *
 * This helper is an aggregation (`$match` + `$group`). A mocked model
 * cannot run a pipeline, so a unit test here would only assert that we
 * called a mock with an object — it would pass against a pipeline that
 * grouped on the wrong key, or filtered on nothing at all. Probe-and-skip
 * on local Mongo (27018); runs in CI.
 *
 * The behaviors worth pinning are the ones the doc row depends on:
 * grouping is per document, archived rows are excluded so the number
 * matches what the View link actually opens on, and rows belonging to no
 * document (imported issues, hand-written candidates) never inflate a
 * document's count.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-candidate-refdoc-count-integration'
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
  describe.skip('countCandidatesByReferenceDoc — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const { countCandidatesByReferenceDoc } = await import(
    '@server/domain/candidateTests/candidateTestRepository.js'
  )
  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-refdoc-count'
  const APP = 'app-refdoc-count'

  let seq = 0
  async function seed(over: Record<string, unknown> = {}) {
    seq += 1
    return CandidateTest.create({
      workspaceId: WS,
      applicationId: APP,
      name: `Candidate ${seq}`,
      description: 'seeded for the count test',
      source: 'proposed',
      contentHash: `hash-${seq}`,
      proposerVersion: 'test@1',
      ...over,
    })
  }

  beforeEach(async () => {
    await CandidateTest.deleteMany({})
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('countCandidatesByReferenceDoc — real-Mongoose integration', () => {
    it('groups the counts per reference doc', async () => {
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-b' })

      const counts = (await countCandidatesByReferenceDoc([APP])).get(APP)
      expect(counts?.get('doc-a')).toBe(2)
      expect(counts?.get('doc-b')).toBe(1)
    })

    it('omits a doc that produced nothing rather than returning zero', async () => {
      await seed({ referenceDocId: 'doc-a' })
      const counts = (await countCandidatesByReferenceDoc([APP])).get(APP)
      // The row renders "No tests found" from a missing key; the map
      // only carries docs that actually produced something.
      expect(counts?.has('doc-quiet')).toBe(false)
    })

    it('excludes archived candidates by default', async () => {
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-a', active: false })

      const counts = (await countCandidatesByReferenceDoc([APP])).get(APP)
      // Must match what the View link opens on — the Proposed list
      // defaults to its active filter and hides archived rows.
      expect(counts?.get('doc-a')).toBe(1)
    })

    it('includes archived candidates when asked', async () => {
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-a', active: false })

      const counts = (await countCandidatesByReferenceDoc([APP], { includeInactive: true })).get(APP)
      expect(counts?.get('doc-a')).toBe(2)
    })

    it('ignores candidates that belong to no document', async () => {
      await seed({ referenceDocId: 'doc-a' })
      // An imported issue or a hand-written candidate: referenceDocId
      // defaults to null. Grouping without the null guard would emit a
      // bucket keyed `null` and could be mistaken for a doc.
      await seed({ referenceDocId: null })
      await seed({ referenceDocId: null })

      const counts = (await countCandidatesByReferenceDoc([APP])).get(APP)
      expect(counts?.get('doc-a')).toBe(1)
      expect(counts?.size).toBe(1)
    })

    it('does not count another application\'s candidates', async () => {
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-a', applicationId: 'other-app' })

      const counts = (await countCandidatesByReferenceDoc([APP])).get(APP)
      expect(counts?.get('doc-a')).toBe(1)
    })

    it("keeps each application's docs in its own bucket", async () => {
      // The whole point of the compound grouping: one round trip for
      // the applications page, with no cross-app bleed.
      await seed({ referenceDocId: 'doc-a' })
      await seed({ referenceDocId: 'doc-a', applicationId: 'app-two' })
      await seed({ referenceDocId: 'doc-b', applicationId: 'app-two' })

      const byApp = await countCandidatesByReferenceDoc([APP, 'app-two'])
      expect(byApp.get(APP)?.get('doc-a')).toBe(1)
      expect(byApp.get('app-two')?.get('doc-a')).toBe(1)
      expect(byApp.get('app-two')?.get('doc-b')).toBe(1)
    })

    it('makes no round trip for an empty id list', async () => {
      const byApp = await countCandidatesByReferenceDoc([])
      expect(byApp.size).toBe(0)
    })

    it('returns an empty map for an application with no candidates', async () => {
      const byApp = await countCandidatesByReferenceDoc(['app-with-nothing'])
      expect(byApp.size).toBe(0)
    })
  })
}
