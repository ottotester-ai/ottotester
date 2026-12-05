/**
 * Tests for the run-tag relocation migration.
 *
 * Mocks `mongoose.connection.db` with hand-rolled collection spies —
 * same pattern as `backfillRunType.test.ts`. Exercises the cursor walk,
 * the copy onto `TestRun.tags`, the `$unset` of the legacy summary
 * fields, idempotency, and the orphan-summary path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface SummaryDoc {
  _id: string
  runId: string
  buildTag?: string
  environmentTag?: string
}
interface RunDoc {
  _id: string
  tags?: Record<string, string>
}

/** runexecutionsummaries spy — `find` yields docs still carrying a
 * legacy tag field; `updateOne` applies the `$unset`. */
function makeSummaryCollection(docs: SummaryDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(_filter: unknown, _opts?: unknown) {
      const matching = docs.filter(
        d => d.buildTag !== undefined || d.environmentTag !== undefined,
      )
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(filter: { _id: string }, update: { $unset?: Record<string, ''> }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target && update.$unset) {
        for (const key of Object.keys(update.$unset)) {
          delete (target as unknown as Record<string, unknown>)[key]
        }
      }
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

/** testruns spy — `updateOne` applies dotted `$set` keys (`tags.release`)
 * into the doc's `tags` map and reports `matchedCount`. */
function makeRunCollection(docs: RunDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    async updateOne(filter: { _id: string }, update: { $set: Record<string, string> }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (!target) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 }
      for (const [dotted, value] of Object.entries(update.$set)) {
        const key = dotted.split('.')[1] as string
        target.tags = { ...(target.tags ?? {}), [key]: value }
      }
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 }
    },
  }
}

const dbMock = {
  runSummaries: makeSummaryCollection([]),
  testRuns: makeRunCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'runexecutionsummaries') return dbMock.runSummaries
          if (name === 'testruns') return dbMock.testRuns
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { relocateRunTags } = await import('@server/db/migrations/relocateRunTags.js')

beforeEach(() => {
  dbMock.runSummaries = makeSummaryCollection([])
  dbMock.testRuns = makeRunCollection([])
})

describe('relocateRunTags', () => {
  it('copies buildTag → tags.release and environmentTag → tags.environment', async () => {
    dbMock.runSummaries.docs.push({
      _id: 'r-1', runId: 'r-1', buildTag: 'v2.3.4', environmentTag: 'staging',
    })
    dbMock.testRuns.docs.push({ _id: 'r-1' })

    const result = await relocateRunTags()
    expect(result.runsTagged).toBe(1)
    expect(result.summariesCleared).toBe(1)
    expect(dbMock.testRuns.docs[0]?.tags).toEqual({ release: 'v2.3.4', environment: 'staging' })
  })

  it('clears the legacy fields off the summary doc', async () => {
    dbMock.runSummaries.docs.push({ _id: 'r-1', runId: 'r-1', buildTag: 'v1' })
    dbMock.testRuns.docs.push({ _id: 'r-1' })

    await relocateRunTags()
    expect(dbMock.runSummaries.docs[0]?.buildTag).toBeUndefined()
    expect(dbMock.runSummaries.docs[0]?.environmentTag).toBeUndefined()
  })

  it('idempotent — a second run, after the fields are unset, processes zero docs', async () => {
    dbMock.runSummaries.docs.push({ _id: 'r-1', runId: 'r-1', buildTag: 'v1' })
    dbMock.testRuns.docs.push({ _id: 'r-1' })

    await relocateRunTags()
    const second = await relocateRunTags()
    expect(second.summariesCleared).toBe(0)
    expect(second.runsTagged).toBe(0)
  })

  it('orphan summary (no matching TestRun) — clears the fields, counts the orphan', async () => {
    dbMock.runSummaries.docs.push({ _id: 'r-gone', runId: 'r-gone', buildTag: 'v9' })
    // testRuns intentionally empty — the run was deleted.

    const warnLogs: string[] = []
    const result = await relocateRunTags((level, msg) => {
      if (level === 'warn') warnLogs.push(msg)
    })
    expect(result.orphanSummaries).toBe(1)
    expect(result.runsTagged).toBe(0)
    expect(result.summariesCleared).toBe(1)
    expect(dbMock.runSummaries.docs[0]?.buildTag).toBeUndefined()
    expect(warnLogs.some(l => l.includes('no matching TestRun'))).toBe(true)
  })

  it('only environmentTag set — copies just tags.environment', async () => {
    dbMock.runSummaries.docs.push({ _id: 'r-1', runId: 'r-1', environmentTag: 'prod' })
    dbMock.testRuns.docs.push({ _id: 'r-1' })

    await relocateRunTags()
    expect(dbMock.testRuns.docs[0]?.tags).toEqual({ environment: 'prod' })
  })

  it('throws on a disconnected mongoose connection', async () => {
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(relocateRunTags()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
