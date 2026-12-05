/**
 * Tests for the per-phase HEAL efficacy backfill.
 *
 * Cross-connection like `backfillRunMetricsOrgId`: reads the
 * `hintRetrievals` cursor off the BI connection and writes `hints` off
 * the OLTP connection. Mocks both seams — `mongoose`
 * (`mongoose.connection.db`) and `@server/db/biConnection.js`
 * (`getBiConnection()`) — behind collection spies.
 *
 * Pins: injectedCountHealer = count of DISTINCT healer testCaseIds for
 * the hint (deduped across attempts); adopted/effective copied from the
 * existing heal-only totals; `$exists` idempotency gate; topk-over-rag
 * injected-set selection; null-testCaseId rows skipped.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeRetrieval {
  agentPhase: string
  testCaseId: string | null
  topkIds?: string[]
  ragIds?: string[]
}

interface FakeHint {
  _id: string
  adoptedCount?: number
  effectiveCount?: number
  injectedCountHealer?: number
  adoptedCountHealer?: number
  effectiveCountHealer?: number
}

function makeRetrievalsCollection(rows: FakeRetrieval[]) {
  return {
    rows,
    find(filter: { agentPhase?: string }, _projection?: unknown) {
      const matching = filter?.agentPhase
        ? rows.filter(r => r.agentPhase === filter.agentPhase)
        : rows
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const r of matching) yield r
        },
      }
    },
  }
}

function makeHintsCollection(docs: FakeHint[]) {
  const updates: Array<{ filter: { _id: string }; update: { $set: Record<string, number> } }> = []
  return {
    docs,
    updates,
    find(filter: { injectedCountHealer?: { $exists: boolean } }, _projection?: unknown) {
      const wantsMissing = filter?.injectedCountHealer?.$exists === false
      const matching = wantsMissing ? docs.filter(d => d.injectedCountHealer === undefined) : docs
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async findOne(filter: { injectedCountHealer?: { $exists: boolean } }, _projection?: unknown) {
      const wantsMissing = filter?.injectedCountHealer?.$exists === false
      const matching = wantsMissing ? docs.filter(d => d.injectedCountHealer === undefined) : docs
      return matching[0] ?? null
    },
    async updateOne(filter: { _id: string }, update: { $set: Record<string, number> }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) Object.assign(target, update.$set)
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

const dbMock = {
  hints: makeHintsCollection([]),
  retrievals: makeRetrievalsCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'hints') return dbMock.hints
          throw new Error(`unexpected OLTP collection: ${name}`)
        },
      },
    },
  },
}))

vi.mock('@server/db/biConnection.js', () => ({
  getBiConnection: () => ({
    db: {
      collection: (name: string) => {
        if (name === 'hintRetrievals') return dbMock.retrievals
        throw new Error(`unexpected BI collection: ${name}`)
      },
    },
  }),
}))

const { backfillHintHealerCounters } = await import(
  '@server/db/migrations/backfillHintHealerCounters.js'
)

beforeEach(() => {
  dbMock.hints = makeHintsCollection([])
  dbMock.retrievals = makeRetrievalsCollection([])
})

describe('backfillHintHealerCounters', () => {
  it('stamps injectedCountHealer = distinct healer testCaseIds, copies adopted/effective from the totals', () => {
    dbMock.retrievals.rows.push(
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1', 'h2'], ragIds: [] },
      { agentPhase: 'healer', testCaseId: 'tc-2', topkIds: ['h1'], ragIds: [] },
    )
    dbMock.hints.docs.push({ _id: 'h1', adoptedCount: 3, effectiveCount: 2 })
    dbMock.hints.docs.push({ _id: 'h2', adoptedCount: 1, effectiveCount: 0 })

    return backfillHintHealerCounters().then(result => {
      expect(result.stamped).toBe(2)
      const h1 = dbMock.hints.docs.find(d => d._id === 'h1')!
      // h1 injected for tc-1 AND tc-2 → 2 distinct heal tests.
      expect(h1.injectedCountHealer).toBe(2)
      expect(h1.adoptedCountHealer).toBe(3)
      expect(h1.effectiveCountHealer).toBe(2)
      const h2 = dbMock.hints.docs.find(d => d._id === 'h2')!
      expect(h2.injectedCountHealer).toBe(1)
      expect(h2.adoptedCountHealer).toBe(1)
    })
  })

  it('dedups multiple healer retrievals for the SAME (hint, test) — counts once', async () => {
    dbMock.retrievals.rows.push(
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] },
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] }, // retry, same test
    )
    dbMock.hints.docs.push({ _id: 'h1', adoptedCount: 0, effectiveCount: 0 })

    await backfillHintHealerCounters()
    expect(dbMock.hints.docs[0]!.injectedCountHealer).toBe(1)
  })

  it('prefers topkIds over ragIds, and skips null-testCaseId rows', async () => {
    dbMock.retrievals.rows.push(
      { agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: ['rag-only'] }, // topk wins
      { agentPhase: 'healer', testCaseId: null, topkIds: ['h1'], ragIds: [] }, // null test → skipped
    )
    dbMock.hints.docs.push({ _id: 'h1', adoptedCount: 0, effectiveCount: 0 })
    dbMock.hints.docs.push({ _id: 'rag-only', adoptedCount: 0, effectiveCount: 0 })

    await backfillHintHealerCounters()
    expect(dbMock.hints.docs.find(d => d._id === 'h1')!.injectedCountHealer).toBe(1)
    // rag-only never injected (topk won), and the null-test row is skipped.
    expect(dbMock.hints.docs.find(d => d._id === 'rag-only')!.injectedCountHealer).toBe(0)
  })

  it('idempotent — a hint that already carries injectedCountHealer is skipped', async () => {
    dbMock.retrievals.rows.push({ agentPhase: 'healer', testCaseId: 'tc-1', topkIds: ['h1'], ragIds: [] })
    dbMock.hints.docs.push({ _id: 'h1', adoptedCount: 9, injectedCountHealer: 5, adoptedCountHealer: 4 })

    const result = await backfillHintHealerCounters()
    expect(result.stamped).toBe(0)
    expect(dbMock.hints.updates).toHaveLength(0)
    // Existing values untouched.
    expect(dbMock.hints.docs[0]!.injectedCountHealer).toBe(5)
  })

  it('a hint with no heal injections still gets injectedCountHealer: 0 (not re-attempted)', async () => {
    dbMock.hints.docs.push({ _id: 'h-never', adoptedCount: 0, effectiveCount: 0 })
    const result = await backfillHintHealerCounters()
    expect(result.stamped).toBe(1)
    expect(dbMock.hints.docs[0]!.injectedCountHealer).toBe(0)
    expect(dbMock.hints.docs[0]!.adoptedCountHealer).toBe(0)
  })
})
