/**
 * Tests for the runType backfill migration.
 *
 * Mocks `mongoose.connection.db` directly so the test exercises the
 * cursor-walk + per-collection update logic without needing a real
 * Mongo connection. The collection abstraction is small enough that
 * a hand-rolled spy matches the production interface — we use
 * `find().[Symbol.asyncIterator]` for the cursors and capture
 * `updateOne` calls per collection.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeDoc {
  _id: string
  runId: string
  runType?: string
}

/** Minimal collection spy — supports `find().[asyncIterator]` and
 * `findOne` + `updateOne` with the call shape the migration uses. */
function makeCollection(docs: FakeDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(filter: { runType?: { $exists: boolean } }) {
      // The migration filters by `{ runType: { $exists: false } }`.
      // Mirror that filter so the test surfaces idempotency correctly
      // (re-running after a partial stamp processes only the
      // still-unstamped docs).
      const wantsMissing = filter?.runType?.$exists === false
      const matching = wantsMissing
        ? docs.filter(d => d.runType === undefined)
        : docs
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(filter: { _id: string }, update: { $set: { runType: string; schemaVersion: number } }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) {
        target.runType = update.$set.runType
      }
      return { acknowledged: true, modifiedCount: 1 }
    },
    async findOne(filter: { _id: string }, _projection: unknown) {
      return docs.find(d => d._id === filter._id) ?? null
    },
  }
}

const dbMock = {
  testExecutions: makeCollection([]),
  runSummaries: makeCollection([]),
  testRuns: makeCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'testexecutions') return dbMock.testExecutions
          if (name === 'runexecutionsummaries') return dbMock.runSummaries
          if (name === 'testruns') return dbMock.testRuns
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { backfillRunType } = await import('@server/db/migrations/backfillRunType.js')

beforeEach(() => {
  dbMock.testExecutions = makeCollection([])
  dbMock.runSummaries = makeCollection([])
  dbMock.testRuns = makeCollection([])
})

describe('backfillRunType', () => {
  it('stamps runType=replay (fallback) onto every doc missing the field', async () => {
    dbMock.testExecutions.docs.push(
      { _id: 'te-1', runId: 'r-1' },
      { _id: 'te-2', runId: 'r-1' },
    )
    dbMock.runSummaries.docs.push({ _id: 'r-1', runId: 'r-1' })
    dbMock.testRuns.docs.push({ _id: 'r-1', runId: 'r-1' } as FakeDoc)

    const result = await backfillRunType()
    expect(result.testExecutionsStamped).toBe(2)
    expect(result.runSummariesStamped).toBe(1)
    expect(dbMock.testExecutions.docs[0]?.runType).toBe('replay')
    expect(dbMock.testExecutions.docs[1]?.runType).toBe('replay')
    expect(dbMock.runSummaries.docs[0]?.runType).toBe('replay')
  })

  it('idempotent — re-running after success processes zero docs', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-1', runId: 'r-1', runType: 'replay' })
    dbMock.runSummaries.docs.push({ _id: 'r-1', runId: 'r-1', runType: 'replay' })
    dbMock.testRuns.docs.push({ _id: 'r-1', runId: 'r-1' } as FakeDoc)

    const result = await backfillRunType()
    expect(result.testExecutionsStamped).toBe(0)
    expect(result.runSummariesStamped).toBe(0)
    expect(dbMock.testExecutions.updates).toHaveLength(0)
    expect(dbMock.runSummaries.updates).toHaveLength(0)
  })

  it('orphan TestRun (run doc missing) — still stamps runType=replay (conservative default)', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-orphan', runId: 'r-deleted' })
    dbMock.runSummaries.docs.push({ _id: 'r-deleted', runId: 'r-deleted' })
    // testRuns intentionally empty

    const result = await backfillRunType()
    expect(result.testExecutionsStamped).toBe(1)
    expect(result.runSummariesStamped).toBe(1)
    expect(dbMock.testExecutions.docs[0]?.runType).toBe('replay')
    expect(dbMock.runSummaries.docs[0]?.runType).toBe('replay')
  })

  it('logs an orphan warning when a runId has no matching TestRun doc', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-orphan', runId: 'r-missing' })
    const warnLogs: string[] = []
    await backfillRunType((level, msg) => {
      if (level === 'warn') warnLogs.push(msg)
    })
    expect(warnLogs.some(l => l.includes('no TestRun doc'))).toBe(true)
  })

  it('caches the runType lookup per runId — does not re-query TestRun per doc', async () => {
    // 5 TestExecutions all sharing the same runId — the TestRun
    // findOne should hit ONCE, not 5 times, thanks to the cache.
    for (let i = 0; i < 5; i++) {
      dbMock.testExecutions.docs.push({ _id: `te-${i}`, runId: 'r-shared' })
    }
    dbMock.testRuns.docs.push({ _id: 'r-shared', runId: 'r-shared' } as FakeDoc)
    const findOneSpy = vi.spyOn(dbMock.testRuns, 'findOne')

    await backfillRunType()
    expect(findOneSpy).toHaveBeenCalledTimes(1)
  })

  it('also bumps schemaVersion to 2 on each stamped doc', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-1', runId: 'r-1' })
    dbMock.testRuns.docs.push({ _id: 'r-1', runId: 'r-1' } as FakeDoc)
    await backfillRunType()
    const update = dbMock.testExecutions.updates[0]?.update as {
      $set: { runType: string; schemaVersion: number }
    }
    expect(update.$set.schemaVersion).toBe(2)
  })

  it('throws on a disconnected mongoose connection', async () => {
    // Replace mongoose.connection.db with undefined to simulate the
    // "boot ordered the migration before db connect" case. Restore
    // afterwards so other tests aren't affected.
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(backfillRunType()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
