/**
 * Tests for the RunMetrics modelSpecs[]/runAgents[] backfill.
 *
 * Unlike the orgId backfill this one is single-connection: it reads and
 * writes the `runMetrics` cursor off the BI connection only (no OLTP
 * workspace lookup). So the test mocks one seam —
 * `@server/db/biConnection.js` (`getBiConnection()`) — behind a
 * collection spy. The spy abstraction mirrors `backfillRunMetricsOrgId.test.ts`.
 *
 * The behavior under test:
 *  - derives the arrays from each row's OWN byModel/byAgent keys,
 *    dropping falsy + "unknown";
 *  - re-stamps a doc that's missing EITHER array (the `$or` gate), not
 *    just docs missing both;
 *  - is idempotent — a fully-stamped doc is skipped on re-run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeRunMetricsDoc {
  _id: string
  byModel?: Record<string, unknown>
  byAgent?: Record<string, unknown>
  modelSpecs?: string[]
  runAgents?: string[]
}

/** RunMetrics collection spy — `find()` honors the `$or` "either
 * array missing" cursor filter, and `updateOne` stamps both arrays
 * (mirroring the migration's idempotency contract). */
function makeRunMetricsCollection(docs: FakeRunMetricsDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(
      filter: { $or?: Array<Record<string, { $exists: boolean }>> },
      _projection?: unknown,
    ) {
      // The migration filters on EITHER array missing.
      const wantsMissing = Array.isArray(filter?.$or)
      const matching = wantsMissing
        ? docs.filter(d => d.modelSpecs === undefined || d.runAgents === undefined)
        : docs
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(
      filter: { _id: string },
      update: { $set: { modelSpecs: string[]; runAgents: string[] } },
    ) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) {
        target.modelSpecs = update.$set.modelSpecs
        target.runAgents = update.$set.runAgents
      }
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

const dbMock = {
  runMetrics: makeRunMetricsCollection([]),
}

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

const { backfillRunMetricsModelAgentArrays } = await import(
  '@server/db/migrations/backfillRunMetricsModelAgentArrays.js'
)

beforeEach(() => {
  dbMock.runMetrics = makeRunMetricsCollection([])
})

describe('backfillRunMetricsModelAgentArrays', () => {
  it('derives modelSpecs/runAgents from byModel/byAgent keys, dropping unknown + empty', async () => {
    dbMock.runMetrics.docs.push({
      _id: 'rm-1',
      byModel: { 'anthropic:claude-3-5-sonnet': {}, 'gpt-5.4-mini': {}, unknown: {}, '': {} },
      byAgent: { planner: {}, generator: {}, unknown: {} },
    })

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(1)
    const doc = dbMock.runMetrics.docs[0]!
    expect([...(doc.modelSpecs ?? [])].sort()).toEqual([
      'anthropic:claude-3-5-sonnet', 'gpt-5.4-mini',
    ])
    expect([...(doc.runAgents ?? [])].sort()).toEqual(['generator', 'planner'])
  })

  it('stamps an empty array (not undefined) for a row with no models/agents', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-empty', byModel: {}, byAgent: {} })

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(1)
    // Field present (so the row isn't re-attempted), just empty.
    expect(dbMock.runMetrics.docs[0]!.modelSpecs).toEqual([])
    expect(dbMock.runMetrics.docs[0]!.runAgents).toEqual([])
  })

  it('treats a missing byModel/byAgent map as no keys', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-nomap' }) // neither map present

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(1)
    expect(dbMock.runMetrics.docs[0]!.modelSpecs).toEqual([])
    expect(dbMock.runMetrics.docs[0]!.runAgents).toEqual([])
  })

  it('idempotent — a fully-stamped doc is skipped on re-run', async () => {
    dbMock.runMetrics.docs.push({
      _id: 'rm-done',
      byModel: { 'gpt-5.4-mini': {} },
      byAgent: { planner: {} },
      modelSpecs: ['gpt-5.4-mini'],
      runAgents: ['planner'],
    })

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(0)
    expect(dbMock.runMetrics.updates).toHaveLength(0)
  })

  it('re-stamps a doc missing EITHER array (partial state), not just both', async () => {
    // Has modelSpecs but lost runAgents — the `$or` gate must still
    // pick it up and re-derive both from the stored maps.
    dbMock.runMetrics.docs.push({
      _id: 'rm-partial',
      byModel: { 'gpt-5.4-mini': {} },
      byAgent: { planner: {}, healer: {} },
      modelSpecs: ['gpt-5.4-mini'],
      // runAgents intentionally absent
    })

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(1)
    expect([...(dbMock.runMetrics.docs[0]!.runAgents ?? [])].sort()).toEqual([
      'healer', 'planner',
    ])
    expect(dbMock.runMetrics.docs[0]!.modelSpecs).toEqual(['gpt-5.4-mini'])
  })

  it('processes a mixed estate in one pass — stamps the unstamped, skips the done', async () => {
    dbMock.runMetrics.docs.push(
      { _id: 'rm-new', byModel: { 'gpt-5.4-mini': {} }, byAgent: { planner: {} } },
      {
        _id: 'rm-old',
        byModel: { x: {} },
        byAgent: { auditor: {} },
        modelSpecs: ['x'],
        runAgents: ['auditor'],
      },
    )

    const result = await backfillRunMetricsModelAgentArrays()

    expect(result.stamped).toBe(1)
    expect(dbMock.runMetrics.updates).toHaveLength(1)
    expect((dbMock.runMetrics.updates[0]!.filter as { _id: string })._id).toBe('rm-new')
  })

  it('throws when the BI connection has no db handle', async () => {
    const biConn = await import('@server/db/biConnection.js')
    const spy = vi
      .spyOn(biConn, 'getBiConnection')
      .mockReturnValueOnce({ db: undefined } as unknown as ReturnType<
        typeof biConn.getBiConnection
      >)
    try {
      await expect(backfillRunMetricsModelAgentArrays()).rejects.toThrow(/no db handle/)
    } finally {
      spy.mockRestore()
    }
  })
})
