/**
 * CandidateTest priority — real-Mongoose integration tests.
 *
 * Schema constraints (enum, no default) only fire against a real schema, so this
 * exercises the live model + repository rather than a mock, per the project's
 * schema-test rule. Probe-and-skip on local Mongo (27018); runs in CI.
 *
 * Covers enum validation + no silent default,
 * both write paths assign via the shared inferPriority, the priority override
 * flips userEdited, the boot backfill is idempotent, and the list is P0-ordered.
 */
import mongoose from 'mongoose'
import { describe, it, expect } from 'vitest'

const TEST_DB = 'ottotester-candidate-priority-integration'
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
  describe.skip('candidate priority — real-Mongoose integration', () => {
    it('skipped — local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { CandidateTest } = await import('@server/db/models/CandidateTest.js')
  const {
    upsertProposedCandidates,
    createUserCandidate,
    updateCandidate,
    listForApplication,
    findById,
    computeCandidateContentHash,
  } = await import('@server/domain/candidateTests/candidateTestRepository.js')
  const { runCandidatePriorityBackfill } = await import('@server/domain/candidateTests/priorityBackfill.js')

  const { afterAll, beforeEach } = await import('vitest')

  const WS = 'ws-priority-test'

  beforeEach(async () => {
    await CandidateTest.deleteMany({})
  })

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  // Return `any` so Mongoose 9.7's stricter `create()` input type accepts this
  // intentionally-loose factory — several cases pass invalid ('P4') or omitted
  // fields to exercise the schema's runtime validation.
  const baseDoc = (over: Record<string, unknown> = {}): any => ({
    workspaceId: WS,
    applicationId: 'app-1',
    name: 'Some candidate',
    description: 'desc',
    source: 'proposed',
    contentHash: `h-${Math.random().toString(36).slice(2)}`,
    proposerVersion: 'test@1',
    ...over,
  })

  describe('schema', () => {
    it('accepts P0–P3 and round-trips', async () => {
      for (const p of ['P0', 'P1', 'P2', 'P3'] as const) {
        const doc = await CandidateTest.create(baseDoc({ priority: p }))
        const read = await CandidateTest.findById(doc._id).lean()
        expect(read?.priority).toBe(p)
      }
    })

    it('rejects any non-P0–P3 value', async () => {
      for (const bad of ['P4', 'high', '']) {
        await expect(CandidateTest.create(baseDoc({ priority: bad }))).rejects.toBeTruthy()
      }
    })

    it('stores priority UNSET when omitted — no silent default', async () => {
      const doc = await CandidateTest.create(baseDoc())
      const read = await CandidateTest.findById(doc._id).lean()
      expect(read?.priority).toBeUndefined()
    })
  })

  describe('write paths assign priority via inferPriority', () => {
    it('proposer path: a core happy-path candidate becomes P0', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS,
        applicationId: 'app-1',
        referenceDocId: 'ref-1',
        proposerVersion: 'test@1',
        candidates: [{ name: 'Checkout success', description: 'd', intent: 'happy-path', tags: [] }],
      })
      const row = await findById(res.candidateIds[0])
      expect(row?.priority).toBe('P0')
    })

    it('user-create path: an edge-case candidate becomes P2 — never undefined', async () => {
      const row = await createUserCandidate({
        workspaceId: WS, applicationId: 'app-1',
        name: 'Weird edge', description: 'd', intent: 'edge-case',
      })
      expect(row.priority).toBe('P2')
    })

    it('an explicit priority overrides the inferred one', async () => {
      const row = await createUserCandidate({
        workspaceId: WS, applicationId: 'app-1',
        name: 'Checkout success', description: 'd', intent: 'happy-path', priority: 'P3',
      })
      expect(row.priority).toBe('P3') // not the inferred P0
    })
  })

  describe('priority override', () => {
    it('editing priority via updateCandidate sets userEdited and the new band', async () => {
      const row = await createUserCandidate({
        workspaceId: WS, applicationId: 'app-1', name: 'Browse', description: 'd', intent: 'happy-path',
      })
      // createUserCandidate already sets userEdited; assert priority change persists + keeps userEdited.
      const updated = await updateCandidate(row._id, { priority: 'P0' })
      expect(updated?.priority).toBe('P0')
      expect(updated?.userEdited).toBe(true)
    })

    it('a proposed candidate edited only for priority becomes userEdited (survives re-extraction)', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-1', referenceDocId: 'ref-1', proposerVersion: 'test@1',
        candidates: [{ name: 'Browse catalog', description: 'd', intent: 'happy-path', tags: [] }],
      })
      const id = res.candidateIds[0]
      expect((await findById(id))?.userEdited).toBe(false)
      await updateCandidate(id, { priority: 'P0' })
      expect((await findById(id))?.userEdited).toBe(true)
    })

    // Priority is clearable inline. An explicit `null` must
    // `$unset` the field back to absent (the "not specified" signal),
    // not store a literal null, and it flips userEdited like any override.
    it('clearing priority (null) $unsets it back to absent and flips userEdited', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-1', referenceDocId: 'ref-1', proposerVersion: 'test@1',
        candidates: [{ name: 'Browse catalog', description: 'd', intent: 'happy-path', tags: [] }],
      })
      const id = res.candidateIds[0]
      expect((await findById(id))?.priority).toBeDefined() // inferred (P1 here)
      expect((await findById(id))?.userEdited).toBe(false)

      const cleared = await updateCandidate(id, { priority: null })
      expect(cleared?.priority).toBeUndefined()
      expect(cleared?.userEdited).toBe(true)
      // The field is genuinely removed, not stored as null.
      const raw = await CandidateTest.findById(id).lean()
      expect(raw?.priority).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(raw ?? {}, 'priority')).toBe(false)
    })

    // The test-type clear has the same Mongoose trap: `$set: undefined`
    // is stripped, so clearing must `$unset`. A frontend test only proves the
    // UI SENDS { intent: null }; this proves it actually persists as absent.
    it('clearing test type (intent: null) $unsets it back to absent', async () => {
      const res = await upsertProposedCandidates({
        workspaceId: WS, applicationId: 'app-1', referenceDocId: 'ref-1', proposerVersion: 'test@1',
        candidates: [{ name: 'Browse catalog', description: 'd', intent: 'happy-path', tags: [] }],
      })
      const id = res.candidateIds[0]
      expect((await findById(id))?.intent).toBe('happy-path')

      const cleared = await updateCandidate(id, { intent: null })
      expect(cleared?.intent).toBeUndefined()
      const raw = await CandidateTest.findById(id).lean()
      expect(raw?.intent).toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(raw ?? {}, 'intent')).toBe(false)
    })

    it('clearing an already-absent priority is a no-op — no spurious userEdited', async () => {
      // Direct model create bypasses inference → no priority, userEdited false.
      const doc = await CandidateTest.create(baseDoc({ name: 'Legacy', intent: 'happy-path' }))
      const id = String(doc._id)
      expect((await findById(id))?.priority).toBeUndefined()
      expect((await findById(id))?.userEdited).toBe(false)

      const after = await updateCandidate(id, { priority: null })
      expect(after?.priority).toBeUndefined()
      expect(after?.userEdited).toBe(false)
    })
  })

  // Preconditions + steps are nullable content with the same
  // Mongoose `$set: undefined` strip trap the priority/intent clears hit.
  // A mocked test can't reach this (the clear reads a live document), so it
  // lives here against real Mongoose.
  describe('clearing nullable content fields', () => {
    it('clearing preconditions (null) $unsets the field, does not store undefined', async () => {
      const doc = await CandidateTest.create(baseDoc({
        name: 'Has prereqs', description: 'd',
        intent: 'happy-path', preconditions: ['User is signed in'],
      }))
      const id = String(doc._id)
      expect((await findById(id))?.preconditions).toEqual(['User is signed in'])

      const cleared = await updateCandidate(id, { preconditions: null })
      expect(cleared?.preconditions).toBeUndefined()
      const raw = await CandidateTest.findById(id).lean()
      expect(Object.prototype.hasOwnProperty.call(raw ?? {}, 'preconditions')).toBe(false)
    })

    it('clearing steps (null) $unsets the field AND rehashes to empty steps', async () => {
      const doc = await CandidateTest.create(baseDoc({
        name: 'Has steps', description: 'desc here', intent: 'happy-path',
        steps: [{ perform: 'Click', expect: [{ kind: 'freeform', description: 'ok' }] }],
      }))
      const id = String(doc._id)
      expect((await findById(id))?.steps?.length).toBe(1)

      const cleared = await updateCandidate(id, { steps: null })
      expect(cleared?.steps).toBeUndefined()
      const raw = await CandidateTest.findById(id).lean()
      expect(Object.prototype.hasOwnProperty.call(raw ?? {}, 'steps')).toBe(false)
      // The stored hash reflects the now-empty steps, not the old ones — a
      // `?? existing.steps` fallback would have hashed the stale value.
      expect(raw?.contentHash).toBe(
        computeCandidateContentHash({ name: 'Has steps', description: 'desc here', steps: [] }),
      )
    })

    // A clear when the field is ALREADY absent is a
    // no-op — it must not flip userEdited, invalidate the embedding, or rehash.
    it('clearing already-absent preconditions is a no-op — no userEdited flip, no rehash', async () => {
      const doc = await CandidateTest.create(baseDoc({ name: 'No prereqs', intent: 'happy-path' }))
      const id = String(doc._id)
      const before = await findById(id)
      expect(before?.preconditions).toBeUndefined()
      expect(before?.userEdited).toBe(false)

      const after = await updateCandidate(id, { preconditions: null })
      expect(after?.userEdited).toBe(false)
      expect(after?.contentHash).toBe(before?.contentHash)
    })
  })

  describe('backfill', () => {
    it('stamps legacy rows, then a re-run updates zero', async () => {
      // Two rows created WITHOUT priority (direct model — bypasses inference).
      await CandidateTest.create(baseDoc({ name: 'Login flow', intent: 'happy-path' }))
      await CandidateTest.create(baseDoc({ name: 'Odd thing', intent: 'edge-case' }))

      const first = await runCandidatePriorityBackfill()
      expect(first.scanned).toBe(2)
      expect(first.updated).toBe(2)
      const rows = await CandidateTest.find({}).lean()
      expect(rows.find(r => r.name === 'Login flow')?.priority).toBe('P0')
      expect(rows.find(r => r.name === 'Odd thing')?.priority).toBe('P2')

      const second = await runCandidatePriorityBackfill()
      expect(second.scanned).toBe(0)
      expect(second.updated).toBe(0)
    })

    it('never overwrites an existing priority', async () => {
      await CandidateTest.create(baseDoc({ name: 'Login flow', intent: 'happy-path', priority: 'P3' }))
      const r = await runCandidatePriorityBackfill()
      expect(r.scanned).toBe(0)
      expect((await CandidateTest.findOne({ name: 'Login flow' }).lean())?.priority).toBe('P3')
    })
  })

  describe('list ordering', () => {
    it('returns candidates P0 first, then by recency within a band', async () => {
      await createUserCandidate({ workspaceId: WS, applicationId: 'app-1', name: 'Edge', description: 'd', intent: 'edge-case' }) // P2
      await createUserCandidate({ workspaceId: WS, applicationId: 'app-1', name: 'Checkout success', description: 'd', intent: 'happy-path' }) // P0
      await createUserCandidate({ workspaceId: WS, applicationId: 'app-1', name: 'Bad login', description: 'd', intent: 'negative' }) // P1

      const list = await listForApplication('app-1')
      expect(list.map(c => c.priority)).toEqual(['P0', 'P1', 'P2'])
    })

    it('sorts a missing-priority (legacy, pre-backfill) row LAST, not first', async () => {
      // Direct model create bypasses inference → no priority. In Mongo a missing
      // field sorts as null (BEFORE strings), so this guards the $ifNull fix.
      await CandidateTest.create(baseDoc({ applicationId: 'app-2', name: 'Legacy row' }))
      await createUserCandidate({ workspaceId: WS, applicationId: 'app-2', name: 'Checkout success', description: 'd', intent: 'happy-path' }) // P0

      const list = await listForApplication('app-2')
      expect(list.map(c => c.priority)).toEqual(['P0', undefined])
    })
  })
}
