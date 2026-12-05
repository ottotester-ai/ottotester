/**
 * Tests for the RunMetrics testScriptCount backfill.
 *
 * Cross-connection like its siblings: the `runMetrics` cursor comes off
 * the BI connection, `testruns` off the OLTP connection. Both seams are
 * mocked with collection spies, mirroring `backfillRunMetricsOrgId.test.ts`.
 *
 * The load-bearing case is the filter. `testScriptCount` is `required:
 * true` with `default: 0`, so an `$exists: false` predicate would match
 * NOTHING — the migration has to match zero as well, which is what the
 * first two tests pin.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeRunMetricsDoc {
  _id: string
  runId: string
  testScriptCount?: number
}

interface FakeTestRunDoc {
  _id: string
  generatedCount?: number
}

/** RunMetrics spy. `find()` honors the migration's real predicate —
 * `testScriptCount` absent OR zero — so a test that regressed the filter
 * to `$exists` would see an empty cursor rather than a silent pass. */
function makeRunMetricsCollection(docs: FakeRunMetricsDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(filter: { $or?: Array<Record<string, unknown>> }, _projection?: unknown) {
      const clauses = filter?.$or ?? []
      const wantsAbsent = clauses.some(c => (c.testScriptCount as { $exists?: boolean })?.$exists === false)
      const wantsZero = clauses.some(c => c.testScriptCount === 0)
      const matching = docs.filter(d =>
        (wantsAbsent && d.testScriptCount === undefined)
        || (wantsZero && d.testScriptCount === 0))
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(filter: { _id: string }, update: { $set: { testScriptCount: number } }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) target.testScriptCount = update.$set.testScriptCount
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

function makeTestRunCollection(docs: FakeTestRunDoc[]) {
  return {
    docs,
    findOne: vi.fn(async (filter: { _id: string }, _projection?: unknown) =>
      docs.find(d => d._id === filter._id) ?? null),
  }
}

const dbMock = {
  runMetrics: makeRunMetricsCollection([]),
  testruns: makeTestRunCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'testruns') return dbMock.testruns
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
        if (name === 'runMetrics') return dbMock.runMetrics
        throw new Error(`unexpected BI collection: ${name}`)
      },
    },
  }),
}))

const { backfillRunMetricsTestScriptCount } = await import(
  '@server/db/migrations/backfillRunMetricsTestScriptCount.js'
)

beforeEach(() => {
  dbMock.runMetrics = makeRunMetricsCollection([])
  dbMock.testruns = makeTestRunCollection([])
})

describe('backfillRunMetricsTestScriptCount', () => {
  it('stamps the run’s generated count onto a doc sitting at zero', async () => {
    // The real-world shape: the field defaulted to 0, so this is what
    // every older row looks like — not an absent field.
    dbMock.runMetrics.docs.push({ _id: 'rm-1', runId: 'run-1', testScriptCount: 0 })
    dbMock.testruns.docs.push({ _id: 'run-1', generatedCount: 3 })

    const result = await backfillRunMetricsTestScriptCount()

    expect(result.stamped).toBe(1)
    expect(dbMock.runMetrics.docs[0].testScriptCount).toBe(3)
  })

  it('also stamps a doc missing the field entirely', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-1', runId: 'run-1' })
    dbMock.testruns.docs.push({ _id: 'run-1', generatedCount: 2 })

    expect((await backfillRunMetricsTestScriptCount()).stamped).toBe(1)
    expect(dbMock.runMetrics.docs[0].testScriptCount).toBe(2)
  })

  it('never overwrites a doc that already has a positive count', async () => {
    // The materializer owns newer runs; this pass repairs
    // history and must not fight it.
    dbMock.runMetrics.docs.push({ _id: 'rm-1', runId: 'run-1', testScriptCount: 5 })
    dbMock.testruns.docs.push({ _id: 'run-1', generatedCount: 3 })

    const result = await backfillRunMetricsTestScriptCount()

    expect(result.stamped).toBe(0)
    expect(dbMock.runMetrics.updates).toHaveLength(0)
    expect(dbMock.runMetrics.docs[0].testScriptCount).toBe(5)
  })

  it('leaves a run that generated nothing at zero rather than stamping it', async () => {
    // A plan-only or execute-only run: zero is the correct value, not a
    // gap. Cost-per-test falls back to the execution count for these.
    dbMock.runMetrics.docs.push({ _id: 'rm-1', runId: 'run-1', testScriptCount: 0 })
    dbMock.testruns.docs.push({ _id: 'run-1', generatedCount: 0 })

    const result = await backfillRunMetricsTestScriptCount()

    expect(result.stamped).toBe(0)
    expect(result.noGeneratedCount).toBe(1)
    expect(dbMock.runMetrics.updates).toHaveLength(0)
  })

  it('counts a doc whose run was hard-deleted as orphaned and leaves it alone', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-1', runId: 'gone' })

    const result = await backfillRunMetricsTestScriptCount()

    expect(result.orphaned).toBe(1)
    expect(result.stamped).toBe(0)
    expect(dbMock.runMetrics.updates).toHaveLength(0)
  })

  it('is idempotent — a second pass changes nothing and reports zero stamped', async () => {
    dbMock.runMetrics.docs.push(
      { _id: 'rm-1', runId: 'run-1', testScriptCount: 0 },
      { _id: 'rm-2', runId: 'run-2', testScriptCount: 0 },
    )
    dbMock.testruns.docs.push(
      { _id: 'run-1', generatedCount: 3 },
      { _id: 'run-2', generatedCount: 2 },
    )

    expect((await backfillRunMetricsTestScriptCount()).stamped).toBe(2)
    const updatesAfterFirst = dbMock.runMetrics.updates.length

    const second = await backfillRunMetricsTestScriptCount()

    expect(second.stamped).toBe(0)
    expect(dbMock.runMetrics.updates).toHaveLength(updatesAfterFirst)
    expect(dbMock.runMetrics.docs.map(d => d.testScriptCount)).toEqual([3, 2])
  })

  it('reports zero work on an empty collection', async () => {
    const result = await backfillRunMetricsTestScriptCount()
    expect(result).toEqual({ stamped: 0, noGeneratedCount: 0, orphaned: 0 })
  })
})
