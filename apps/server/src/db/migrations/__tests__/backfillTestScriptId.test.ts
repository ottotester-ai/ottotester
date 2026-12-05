/**
 * Tests for the testScriptId backfill migration.
 *
 * Mocks `mongoose.connection.db` directly so the test exercises the
 * cursor-walk + per-collection update logic without needing a real
 * Mongo connection. Mirrors the shape of `backfillRunType.test.ts`
 * — same collection-spy abstraction, just augmented to track
 * the `find().limit().toArray()` shape the TestScript lookup uses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeTestExecutionDoc {
  _id: string
  variantId: string
  testName: string
  testScriptId?: string | null
  schemaVersion?: number
}

interface FakeTestScriptDoc {
  _id: string
  variantId: string
  name: string
}

/** Minimal collection spy for TestExecution — supports the migration's
 * cursor + updateOne call shape. Identical to the backfillRunType
 * spy. */
function makeTestExecutionCollection(docs: FakeTestExecutionDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(filter: { testScriptId?: { $exists: boolean } }) {
      // Mirror the migration's filter — `{ testScriptId: { $exists: false } }`
      // — so the test asserts idempotency correctly (re-running after
      // a partial stamp processes only the still-unstamped docs).
      // After a stamp the field is present (even when value is null),
      // so $exists: false excludes those rows.
      const wantsMissing = filter?.testScriptId?.$exists === false
      const matching = wantsMissing
        ? docs.filter(d => !Object.prototype.hasOwnProperty.call(d, 'testScriptId'))
        : docs
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(
      filter: { _id: string },
      update: { $set: { testScriptId: string | null; schemaVersion: number } },
    ) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) {
        target.testScriptId = update.$set.testScriptId
        target.schemaVersion = update.$set.schemaVersion
      }
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

/** Minimal collection spy for TestScript — supports the migration's
 * `find(...).limit(2).toArray()` shape used by
 * `resolveTestScriptIdForTest`. */
function makeTestScriptCollection(docs: FakeTestScriptDoc[]) {
  return {
    docs,
    find(filter: { variantId?: string; name?: string }, _projection?: unknown) {
      const matching = docs.filter(
        d => d.variantId === filter.variantId && d.name === filter.name,
      )
      const cursor = {
        _docs: matching,
        limit(n: number) {
          cursor._docs = matching.slice(0, n)
          return cursor
        },
        async toArray() {
          return cursor._docs
        },
      }
      return cursor
    },
  }
}

const dbMock = {
  testExecutions: makeTestExecutionCollection([]),
  testScripts: makeTestScriptCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'testexecutions') return dbMock.testExecutions
          if (name === 'testscripts') return dbMock.testScripts
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { backfillTestScriptId } = await import('@server/db/migrations/backfillTestScriptId.js')

beforeEach(() => {
  dbMock.testExecutions = makeTestExecutionCollection([])
  dbMock.testScripts = makeTestScriptCollection([])
})

describe('backfillTestScriptId', () => {
  it('stamps the matching TestScript._id when (variantId, name) matches exactly one TestScript', async () => {
    dbMock.testExecutions.docs.push(
      { _id: 'te-1', variantId: 'v-A', testName: 'login flow' },
      { _id: 'te-2', variantId: 'v-A', testName: 'checkout flow' },
    )
    dbMock.testScripts.docs.push(
      { _id: 'script-login', variantId: 'v-A', name: 'login flow' },
      { _id: 'script-checkout', variantId: 'v-A', name: 'checkout flow' },
    )

    const result = await backfillTestScriptId()
    expect(result.testExecutionsStamped).toBe(2)
    expect(result.testExecutionsResolved).toBe(2)
    expect(result.testExecutionsOrphaned).toBe(0)
    expect(dbMock.testExecutions.docs[0]?.testScriptId).toBe('script-login')
    expect(dbMock.testExecutions.docs[1]?.testScriptId).toBe('script-checkout')
  })

  it('stamps null when no TestScript matches (variantId, testName)', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-orphan', variantId: 'v-A', testName: 'deleted test' })
    // testScripts intentionally empty for this name

    const result = await backfillTestScriptId()
    expect(result.testExecutionsStamped).toBe(1)
    expect(result.testExecutionsResolved).toBe(0)
    expect(result.testExecutionsOrphaned).toBe(1)
    expect(dbMock.testExecutions.docs[0]?.testScriptId).toBe(null)
  })

  it('stamps null when multiple TestScripts match (ambiguous — would join wrong script)', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-ambig', variantId: 'v-A', testName: 'common name' })
    dbMock.testScripts.docs.push(
      { _id: 'script-x', variantId: 'v-A', name: 'common name' },
      { _id: 'script-y', variantId: 'v-A', name: 'common name' },
    )

    const result = await backfillTestScriptId()
    expect(result.testExecutionsStamped).toBe(1)
    expect(result.testExecutionsResolved).toBe(0)
    expect(result.testExecutionsOrphaned).toBe(1)
    expect(dbMock.testExecutions.docs[0]?.testScriptId).toBe(null)
  })

  it('scopes the lookup by variantId (same testName on different variants resolves differently)', async () => {
    dbMock.testExecutions.docs.push(
      { _id: 'te-A', variantId: 'v-A', testName: 'shared name' },
      { _id: 'te-B', variantId: 'v-B', testName: 'shared name' },
    )
    dbMock.testScripts.docs.push(
      { _id: 'script-A', variantId: 'v-A', name: 'shared name' },
      { _id: 'script-B', variantId: 'v-B', name: 'shared name' },
    )

    await backfillTestScriptId()
    expect(dbMock.testExecutions.docs[0]?.testScriptId).toBe('script-A')
    expect(dbMock.testExecutions.docs[1]?.testScriptId).toBe('script-B')
  })

  it('idempotent — re-running after success processes zero docs', async () => {
    // Initial state: both rows already carry testScriptId (one resolved,
    // one null). The migration should skip both on the second pass.
    dbMock.testExecutions.docs.push(
      { _id: 'te-1', variantId: 'v-A', testName: 'a', testScriptId: 'script-a', schemaVersion: 3 },
      { _id: 'te-2', variantId: 'v-A', testName: 'b', testScriptId: null, schemaVersion: 3 },
    )
    dbMock.testScripts.docs.push({ _id: 'script-a', variantId: 'v-A', name: 'a' })

    const result = await backfillTestScriptId()
    expect(result.testExecutionsStamped).toBe(0)
    expect(dbMock.testExecutions.updates).toHaveLength(0)
  })

  it('bumps schemaVersion to 3 on every stamped doc (including null-stamped orphans)', async () => {
    dbMock.testExecutions.docs.push(
      { _id: 'te-resolved', variantId: 'v-A', testName: 'a' },
      { _id: 'te-orphan', variantId: 'v-A', testName: 'b' },
    )
    dbMock.testScripts.docs.push({ _id: 'script-a', variantId: 'v-A', name: 'a' })

    await backfillTestScriptId()
    // Both updates carry schemaVersion: 3 even though one stamped null.
    for (const u of dbMock.testExecutions.updates) {
      const update = u.update as { $set: { schemaVersion: number } }
      expect(update.$set.schemaVersion).toBe(3)
    }
  })

  it('caches the (variantId, testName) lookup — does not re-query TestScript per duplicate row', async () => {
    // 5 TestExecutions sharing the same (variantId, testName) — the
    // TestScript find should hit ONCE, not 5 times.
    for (let i = 0; i < 5; i++) {
      dbMock.testExecutions.docs.push({ _id: `te-${i}`, variantId: 'v-A', testName: 'shared test' })
    }
    dbMock.testScripts.docs.push({ _id: 'script-shared', variantId: 'v-A', name: 'shared test' })
    const findSpy = vi.spyOn(dbMock.testScripts, 'find')

    await backfillTestScriptId()
    expect(findSpy).toHaveBeenCalledTimes(1)
    // All five rows got the same script_id from the cache.
    for (const d of dbMock.testExecutions.docs) {
      expect(d.testScriptId).toBe('script-shared')
    }
  })

  it('logs an orphan warning when zero TestScripts match', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-1', variantId: 'v-A', testName: 'nothing-matches' })
    const warnLogs: string[] = []
    await backfillTestScriptId((level, msg) => {
      if (level === 'warn') warnLogs.push(msg)
    })
    expect(warnLogs.some(l => /no TestScript matching/i.test(l))).toBe(true)
  })

  it('logs an ambiguous warning when multiple TestScripts match', async () => {
    dbMock.testExecutions.docs.push({ _id: 'te-1', variantId: 'v-A', testName: 'dupe' })
    dbMock.testScripts.docs.push(
      { _id: 's1', variantId: 'v-A', name: 'dupe' },
      { _id: 's2', variantId: 'v-A', name: 'dupe' },
    )
    const warnLogs: string[] = []
    await backfillTestScriptId((level, msg) => {
      if (level === 'warn') warnLogs.push(msg)
    })
    expect(warnLogs.some(l => /matched multiple/i.test(l))).toBe(true)
  })

  it('throws on a disconnected mongoose connection', async () => {
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(backfillTestScriptId()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
