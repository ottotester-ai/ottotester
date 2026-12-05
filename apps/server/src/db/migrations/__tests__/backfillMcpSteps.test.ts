/**
 * Tests for the mcpSteps backfill migration.
 *
 * Same shape as backfillTestScriptId.test.ts — mocks mongoose.connection.db
 * with an in-memory collection spy that supports `find()` (cursor) +
 * `updateOne` / `updateMany` / `countDocuments`. The migration's value
 * is in the per-doc transformation + post-state verification; this
 * file exercises both.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeTestCaseDoc {
  _id: string
  steps?: string[]
  expectedResult?: string
  mcpSteps?: Array<{ perform?: string; expect?: string[] }>
}

function matchDoc(doc: FakeTestCaseDoc, filter: any): boolean {
  if (filter.$and) return filter.$and.every((f: any) => matchDoc(doc, f))
  if (filter.$or) return filter.$or.some((f: any) => matchDoc(doc, f))
  // The migration uses a handful of recognizable filter shapes. Implement
  // each one rather than trying to be a general Mongo filter — keeps the
  // test mock honest about exactly what the migration relies on.
  if (filter.mcpSteps?.$exists === false) {
    return !Object.prototype.hasOwnProperty.call(doc, 'mcpSteps')
  }
  if (filter.mcpSteps?.$size === 0) {
    return Array.isArray(doc.mcpSteps) && doc.mcpSteps.length === 0
  }
  if (filter.mcpSteps === null) {
    return doc.mcpSteps === null
  }
  if (filter.steps?.$exists === true && filter.steps?.$not?.$size === 0) {
    return Array.isArray(doc.steps) && doc.steps.length > 0
  }
  if (filter.steps?.$exists === true) {
    return Object.prototype.hasOwnProperty.call(doc, 'steps')
  }
  if (filter.expectedResult?.$exists === true) {
    return Object.prototype.hasOwnProperty.call(doc, 'expectedResult')
  }
  if (filter._id !== undefined) {
    return doc._id === filter._id
  }
  // Unknown filter shape — surface it so a migration change without
  // matching test support doesn't silently match nothing.
  throw new Error(`unhandled filter shape: ${JSON.stringify(filter)}`)
}

function makeTestCasesCollection(docs: FakeTestCaseDoc[]) {
  return {
    docs,
    find(filter: any, _proj?: any) {
      const matching = docs.filter(d => matchDoc(d, filter))
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(filter: any, update: any) {
      const target = docs.find(d => matchDoc(d, filter))
      if (!target) return { acknowledged: true, modifiedCount: 0 }
      if (update.$set) Object.assign(target, update.$set)
      return { acknowledged: true, modifiedCount: 1 }
    },
    async updateMany(filter: any, update: any) {
      const matching = docs.filter(d => matchDoc(d, filter))
      for (const t of matching) {
        if (update.$set) Object.assign(t, update.$set)
        if (update.$unset) {
          for (const k of Object.keys(update.$unset)) delete (t as any)[k]
        }
      }
      return { acknowledged: true, modifiedCount: matching.length }
    },
    async countDocuments(filter: any): Promise<number> {
      return docs.filter(d => matchDoc(d, filter)).length
    },
  }
}

const dbMock = {
  testCases: makeTestCasesCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'testcases') return dbMock.testCases
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { backfillMcpSteps, legacyStepsToMcpSteps } = await import('@server/db/migrations/backfillMcpSteps.js')

beforeEach(() => {
  dbMock.testCases = makeTestCasesCollection([])
})

describe('legacyStepsToMcpSteps (pure conversion)', () => {
  it('builds per-step performs and stamps expectedResult as a freeform clause on the last step', () => {
    const out = legacyStepsToMcpSteps(['Open page', 'Submit form'], 'See dashboard')
    expect(out).toEqual([
      { perform: 'Open page', expect: [], schemaVersion: 2 },
      { perform: 'Submit form', expect: [{ kind: 'freeform', text: 'See dashboard' }], schemaVersion: 2 },
    ])
  })

  it('returns [] when steps is empty / undefined', () => {
    expect(legacyStepsToMcpSteps(undefined, 'whatever')).toEqual([])
    expect(legacyStepsToMcpSteps([], 'whatever')).toEqual([])
  })

  it('omits expectedResult from the last step when blank or whitespace-only', () => {
    const out = legacyStepsToMcpSteps(['only step'], '   ')
    expect(out).toEqual([{ perform: 'only step', expect: [], schemaVersion: 2 }])
  })
})

describe('backfillMcpSteps migration', () => {
  it('backfills mcpSteps from legacy fields for docs missing it', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-1',
      steps: ['s1', 's2'],
      expectedResult: 'done',
    })

    const result = await backfillMcpSteps()
    expect(result.mcpStepsBackfilled).toBe(1)
    expect(dbMock.testCases.docs[0].mcpSteps).toEqual([
      { perform: 's1', expect: [], schemaVersion: 2 },
      { perform: 's2', expect: [{ kind: 'freeform', text: 'done' }], schemaVersion: 2 },
    ])
  })

  it('skips docs that already have populated mcpSteps (preserves the higher-fidelity data)', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-rich',
      steps: ['lossy s1'],
      expectedResult: 'lossy expected',
      mcpSteps: [{ perform: 'rich step', expect: ['rich a', 'rich b'] }],
    })

    await backfillMcpSteps()
    // mcpSteps is untouched (still the rich version).
    expect(dbMock.testCases.docs[0].mcpSteps).toEqual([
      { perform: 'rich step', expect: ['rich a', 'rich b'] },
    ])
  })

  it('sets mcpSteps to [] on docs with neither legacy steps nor existing mcpSteps', async () => {
    // E.g. a malformed older row that never had a real plan.
    dbMock.testCases.docs.push({ _id: 'tc-empty' })

    await backfillMcpSteps()
    expect(dbMock.testCases.docs[0].mcpSteps).toEqual([])
  })

  it('$unsets legacy steps + expectedResult from every doc', async () => {
    dbMock.testCases.docs.push(
      { _id: 'tc-1', steps: ['s1'], expectedResult: 'e' },
      { _id: 'tc-2', steps: [], expectedResult: '' },
      { _id: 'tc-3', mcpSteps: [{ perform: 'x', expect: [] }] },
    )

    const result = await backfillMcpSteps()
    expect(result.legacyFieldsUnset).toBeGreaterThan(0)
    for (const d of dbMock.testCases.docs) {
      expect(Object.prototype.hasOwnProperty.call(d, 'steps')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(d, 'expectedResult')).toBe(false)
    }
  })

  it('idempotent — re-running after success backfills zero docs and unsets zero legacy fields', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-1',
      steps: ['s1'],
      expectedResult: 'e',
    })

    await backfillMcpSteps() // first pass
    const second = await backfillMcpSteps()
    expect(second.mcpStepsBackfilled).toBe(0)
    expect(second.legacyFieldsUnset).toBe(0)
  })

  it('throws when post-state shows any doc still missing mcpSteps', async () => {
    // Force the orphan check to fire by mutating the doc after the
    // backfill would normally seed []. We simulate the orphan by
    // dropping the field again before the countDocuments call.
    //
    // Easier: stub countDocuments to lie about an orphan being present.
    // The point is to prove the throw path fires.
    dbMock.testCases.docs.push({ _id: 'tc-1' })
    const orig = dbMock.testCases.countDocuments.bind(dbMock.testCases)
    dbMock.testCases.countDocuments = async () => 1
    try {
      await expect(backfillMcpSteps()).rejects.toThrow(/post-state check failed/)
    } finally {
      dbMock.testCases.countDocuments = orig
    }
  })

  it('throws on a disconnected mongoose connection', async () => {
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(backfillMcpSteps()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
