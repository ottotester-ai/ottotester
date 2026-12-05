/**
 * Tests for the candidateTestId backfill migration.
 *
 * Mocks `mongoose.connection.db` directly so the test exercises the
 * cursor-walk + per-app name-map lookup + per-row updateOne shape
 * without needing a real Mongo connection. Mirrors the spy abstraction
 * used by `backfillTestScriptId.test.ts` / `backfillRunType.test.ts`.
 *
 * Pins the four observable contracts:
 *   1. Stamps `candidateTestId` when the TestCase name exact-matches
 *      an INJECTED candidate from the app's retrieval log
 *   2. Skips and leaves unstamped when no match — never invents
 *      false-positive attribution
 *   3. Excludes non-injected retrieval results (below-threshold
 *      candidates were never visible to the planner; same gate
 *      `inferCandidateId` enforces at runtime)
 *   4. Scopes the name-map per APPLICATION — cross-app name
 *      collisions don't bleed (the per-app map is built once per app
 *      and reused for that app's TestCases only)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeTestCaseDoc {
  _id: string
  applicationId: string
  name: string
  candidateTestId?: string
}

interface FakeRetrievalDoc {
  applicationId: string
  results: Array<{ candidateId: string; candidateName: string; injected: boolean }>
}

function makeTestCasesCollection(docs: FakeTestCaseDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    updates,
    docs,
    find: (filter: { candidateTestId?: { $exists?: boolean } }) => ({
      project: () => null,
      [Symbol.asyncIterator]: async function* () {
        // Honor the migration's filter — `$exists: false` excludes
        // any doc that already has `candidateTestId` set (idempotency).
        const wantExists = filter.candidateTestId?.$exists
        for (const d of docs) {
          if (wantExists === false && d.candidateTestId !== undefined) continue
          if (wantExists === true && d.candidateTestId === undefined) continue
          yield d
        }
      },
    }),
    // Honors the concurrency-safe update filter the migration uses
    // (`$exists: false` on `candidateTestId`). If a doc was stamped
    // between the cursor read and this updateOne — simulating a
    // concurrent writer beating the migration to the punch — the
    // filter matches zero, modifiedCount=0, and the migration counts
    // it as a miss instead of inflating `stamped`.
    updateOne: async (
      filter: { _id: string; candidateTestId?: { $exists?: boolean } },
      update: { $set: Record<string, unknown> },
    ) => {
      updates.push({ filter, update })
      const idx = docs.findIndex(d => d._id === filter._id)
      if (idx < 0) return { matchedCount: 0, modifiedCount: 0 }
      const doc = docs[idx]!
      const wantExists = filter.candidateTestId?.$exists
      if (wantExists === false && doc.candidateTestId !== undefined) {
        return { matchedCount: 0, modifiedCount: 0 }
      }
      Object.assign(doc, update.$set)
      return { matchedCount: 1, modifiedCount: 1 }
    },
  }
}

function makeRetrievalsCollection(docs: FakeRetrievalDoc[]) {
  return {
    find: (filter: { applicationId: string }) => ({
      [Symbol.asyncIterator]: async function* () {
        for (const d of docs) {
          if (d.applicationId !== filter.applicationId) continue
          yield d
        }
      },
    }),
  }
}

/** The suggestions themselves. The backfill keeps only retrieval-log ids
 * that still exist here, so a test is never stamped with a dead id. */
function makeCandidatesCollection(existingIds: readonly string[]) {
  return {
    find: (filter: { _id: { $in: string[] } }) => ({
      toArray: async () => filter._id.$in.filter(id => existingIds.includes(id)).map(_id => ({ _id })),
    }),
  }
}

const mockDb = {
  collection: vi.fn(),
}

vi.mock('mongoose', () => ({
  default: {
    connection: { db: mockDb },
  },
}))

const { backfillCandidateTestId } = await import('../backfillCandidateTestId.js')

function setupCollections(
  testCases: FakeTestCaseDoc[],
  retrievals: FakeRetrievalDoc[],
  // Defaults to every id the retrieval logs name, so a test only states
  // this when it is about a suggestion that no longer exists.
  existingCandidateIds: readonly string[] = retrievals.flatMap(r => r.results.map(x => x.candidateId)),
) {
  const tcCol = makeTestCasesCollection(testCases)
  const crCol = makeRetrievalsCollection(retrievals)
  const cCol = makeCandidatesCollection(existingCandidateIds)
  mockDb.collection.mockImplementation((name: string) => {
    if (name === 'testcases') return tcCol
    if (name === 'candidateretrievals') return crCol
    if (name === 'candidatetests') return cCol
    throw new Error(`Unexpected collection: ${name}`)
  })
  return { tcCol, crCol }
}

beforeEach(() => {
  mockDb.collection.mockReset()
})

describe('backfillCandidateTestId', () => {
  it('stamps candidateTestId when the TestCase name exact-matches an injected retrieval entry', async () => {
    const { tcCol } = setupCollections(
      [{ _id: 'tc-1', applicationId: 'app-A', name: 'Login as Admin' }],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-admin', candidateName: 'Login as Admin', injected: true },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result).toEqual({ stamped: 1, missed: 0, applicationsScanned: 1 })
    expect(tcCol.updates).toHaveLength(1)
    expect(tcCol.updates[0]?.update).toEqual({ $set: { candidateTestId: 'cand-admin' } })
  })

  it('does not stamp a suggestion that no longer exists, even when the name matches', async () => {
    // The retrieval log remembers a suggestion a later re-read replaced.
    // Stamping its id would link the test to nothing.
    const { tcCol } = setupCollections(
      [{ _id: 'tc-1', applicationId: 'app-A', name: 'Login as Admin' }],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-gone', candidateName: 'Login as Admin', injected: true },
      ]}],
      [],
    )
    const result = await backfillCandidateTestId()
    expect(result).toEqual({ stamped: 0, missed: 1, applicationsScanned: 1 })
    expect(tcCol.updates).toHaveLength(0)
  })

  it('does NOT stamp when no candidate name matches — leaves the row unstamped (no false positives)', async () => {
    const { tcCol } = setupCollections(
      [{ _id: 'tc-2', applicationId: 'app-A', name: 'A test the planner invented' }],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-other', candidateName: 'Something completely different', injected: true },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result).toEqual({ stamped: 0, missed: 1, applicationsScanned: 1 })
    expect(tcCol.updates).toHaveLength(0)
  })

  it('case-insensitive + whitespace-tolerant matching (same normalization as Slice 2)', async () => {
    const { tcCol } = setupCollections(
      [{ _id: 'tc-3', applicationId: 'app-A', name: '  LOGIN AS ADMIN  ' }],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-admin', candidateName: 'Login as Admin', injected: true },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result.stamped).toBe(1)
    expect(tcCol.updates[0]?.update).toEqual({ $set: { candidateTestId: 'cand-admin' } })
  })

  it('excludes non-injected retrieval results (the same gate inferCandidateId uses at runtime)', async () => {
    // The TestCase name matches a candidate that was retrieved but
    // never injected into the prompt. The planner couldn't have
    // adopted it. Don't stamp — would be the exact false-positive
    // attribution the heuristic prevents.
    const { tcCol } = setupCollections(
      [{ _id: 'tc-4', applicationId: 'app-A', name: 'Below threshold but same name' }],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-hidden', candidateName: 'Below threshold but same name', injected: false },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result.stamped).toBe(0)
    expect(result.missed).toBe(1)
    expect(tcCol.updates).toHaveLength(0)
  })

  it('scopes the name map per-application — a same-name candidate in another app does NOT cross-attribute', async () => {
    // Same TestCase name in App A and App B; only App B has a
    // candidate with that name. The TestCase in App A must NOT
    // pick up App B's candidate id.
    const { tcCol } = setupCollections(
      [
        { _id: 'tc-a', applicationId: 'app-A', name: 'Shared name' },
        { _id: 'tc-b', applicationId: 'app-B', name: 'Shared name' },
      ],
      [{ applicationId: 'app-B', results: [
        { candidateId: 'cand-only-in-B', candidateName: 'Shared name', injected: true },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result.stamped).toBe(1)
    expect(result.missed).toBe(1)
    expect(result.applicationsScanned).toBe(2)
    // Only the App-B row got stamped — App-A's row stays unstamped.
    expect(tcCol.updates).toHaveLength(1)
    expect(tcCol.updates[0]?.filter).toEqual({ _id: 'tc-b', candidateTestId: { $exists: false } })
    expect(tcCol.updates[0]?.update).toEqual({ $set: { candidateTestId: 'cand-only-in-B' } })
  })

  it('idempotency: rows that already have candidateTestId are excluded by the cursor filter', async () => {
    // tc-x was stamped on a prior backfill run; tc-y was missed.
    // Re-running should touch ONLY tc-y (and re-try the match —
    // opportunistic, since fresher retrievals may now resolve it).
    const { tcCol } = setupCollections(
      [
        { _id: 'tc-x', applicationId: 'app-A', name: 'Already stamped', candidateTestId: 'cand-prior' },
        { _id: 'tc-y', applicationId: 'app-A', name: 'Try again' },
      ],
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-fresh', candidateName: 'Try again', injected: true },
      ]}],
    )
    const result = await backfillCandidateTestId()
    expect(result.stamped).toBe(1)
    expect(tcCol.updates).toHaveLength(1)
    expect(tcCol.updates[0]?.filter).toEqual({ _id: 'tc-y', candidateTestId: { $exists: false } })
    // tc-x was never touched (its candidateTestId is preserved).
  })

  it('first-injected-result wins on duplicate name across retrieval rows (matches Slice 2 inferCandidateId semantics)', async () => {
    const { tcCol } = setupCollections(
      [{ _id: 'tc-5', applicationId: 'app-A', name: 'Repeated' }],
      [
        { applicationId: 'app-A', results: [
          { candidateId: 'cand-first', candidateName: 'Repeated', injected: true },
        ]},
        { applicationId: 'app-A', results: [
          { candidateId: 'cand-later', candidateName: 'Repeated', injected: true },
        ]},
      ],
    )
    await backfillCandidateTestId()
    expect(tcCol.updates[0]?.update).toEqual({ $set: { candidateTestId: 'cand-first' } })
  })

  it('returns zero across the board when there are no TestCases needing backfill', async () => {
    setupCollections([], [])
    const result = await backfillCandidateTestId()
    expect(result).toEqual({ stamped: 0, missed: 0, applicationsScanned: 0 })
  })

  it('concurrency-safety: a TestCase stamped between cursor read and updateOne does NOT get re-stamped, counted as miss', async () => {
    // The cursor read sees a TestCase without `candidateTestId`,
    // but by the time the migration's updateOne fires, a concurrent
    // writer (live planner, admin script) has stamped the field.
    // The migration's `$exists: false` re-assertion in the update
    // filter must reject — modifiedCount=0 — and the row counted
    // as a miss, not a stamp. Otherwise this migration would
    // silently overwrite the concurrent writer's attribution.
    const docs: FakeTestCaseDoc[] = [
      { _id: 'tc-race', applicationId: 'app-A', name: 'Race target' },
    ]
    const { tcCol } = setupCollections(
      docs,
      [{ applicationId: 'app-A', results: [
        { candidateId: 'cand-migration-pick', candidateName: 'Race target', injected: true },
      ]}],
    )
    // Patch the collection to simulate a concurrent stamp landing
    // between cursor and updateOne: the find() yields the doc, then
    // an unrelated process stamps it, then updateOne fires.
    const origUpdateOne = tcCol.updateOne
    tcCol.updateOne = async (filter, update) => {
      // Concurrent write — simulates a racing writer.
      const idx = docs.findIndex(d => d._id === filter._id)
      if (idx >= 0 && docs[idx]!.candidateTestId === undefined) {
        docs[idx]!.candidateTestId = 'cand-set-by-other-writer'
      }
      return origUpdateOne(filter, update)
    }
    const result = await backfillCandidateTestId()
    expect(result.stamped).toBe(0)
    expect(result.missed).toBe(1)
    // The concurrent writer's attribution survives — the migration's
    // updateOne with `$exists: false` matched zero docs (the field
    // is now present) and the doc is untouched by the migration.
    expect(docs[0]?.candidateTestId).toBe('cand-set-by-other-writer')
  })
})
