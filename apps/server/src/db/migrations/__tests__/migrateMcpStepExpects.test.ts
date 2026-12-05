/**
 * Tests for the typed-assertion migration.
 *
 * Mirrors `backfillMcpSteps.test.ts` — an in-memory `testcases`
 * collection spy with `find` (cursor) + `updateOne` + `countDocuments`.
 * The migration's value is (a) the pure `migrateStepExpect` conversion
 * — lossless string → `{ kind: 'freeform', text }` — and (b) the
 * collection-level idempotent rewrite + post-state guard.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeStep {
  perform?: string
  expect?: unknown
  schemaVersion?: number
}
interface FakeTestCaseDoc {
  _id: string
  mcpSteps?: FakeStep[]
}

/** True when any `mcpSteps[].expect[]` entry is a bare string — the
 * `{ 'mcpSteps.expect': { $type: 'string' } }` filter the migration
 * uses. */
function hasStringExpect(doc: FakeTestCaseDoc): boolean {
  return (doc.mcpSteps ?? []).some(
    s => Array.isArray(s.expect) && s.expect.some(e => typeof e === 'string'),
  )
}

function matchDoc(doc: FakeTestCaseDoc, filter: any): boolean {
  if (filter['mcpSteps.expect']?.$type === 'string') return hasStringExpect(doc)
  if (filter._id !== undefined) return doc._id === filter._id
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
    async countDocuments(filter: any): Promise<number> {
      return docs.filter(d => matchDoc(d, filter)).length
    },
  }
}

const dbMock = { testCases: makeTestCasesCollection([]) }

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

const { migrateMcpStepExpects, migrateStepExpect } = await import(
  '@server/db/migrations/migrateMcpStepExpects.js'
)

beforeEach(() => {
  dbMock.testCases = makeTestCasesCollection([])
})

describe('migrateStepExpect (pure conversion)', () => {
  it('wraps every legacy string as a freeform clause, losslessly', () => {
    const out = migrateStepExpect(['record appears in the list', 'no error toast'])
    expect(out.converted).toBe(2)
    expect(out.typed).toEqual([
      { kind: 'freeform', text: 'record appears in the list' },
      { kind: 'freeform', text: 'no error toast' },
    ])
  })

  it('leaves already-typed clauses untouched and reports zero conversions', () => {
    const typed = [{ kind: 'visible', target: 'the heading', value: true }]
    const out = migrateStepExpect(typed)
    expect(out.converted).toBe(0)
    expect(out.typed).toEqual(typed)
  })

  it('handles a mixed array — converts strings, passes objects through', () => {
    const out = migrateStepExpect([
      'legacy prose',
      { kind: 'count_equals', target: 'rows', value: 2 },
    ])
    expect(out.converted).toBe(1)
    expect(out.typed).toEqual([
      { kind: 'freeform', text: 'legacy prose' },
      { kind: 'count_equals', target: 'rows', value: 2 },
    ])
  })

  it('returns an empty array for null / undefined expect', () => {
    expect(migrateStepExpect(undefined)).toEqual({ typed: [], converted: 0 })
  })
})

describe('migrateMcpStepExpects migration', () => {
  it('rewrites legacy string expects to freeform and stamps schemaVersion', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-1',
      mcpSteps: [
        { perform: 'Navigate', expect: [] },
        { perform: 'Click Save', expect: ['Record appears in the list'] },
      ],
    })

    const result = await migrateMcpStepExpects()
    expect(result.docsMigrated).toBe(1)
    expect(result.expectsConverted).toBe(1)
    expect(dbMock.testCases.docs[0].mcpSteps).toEqual([
      // The empty-expect step has no string entry — left untouched.
      { perform: 'Navigate', expect: [] },
      {
        perform: 'Click Save',
        expect: [{ kind: 'freeform', text: 'Record appears in the list' }],
        schemaVersion: 2,
      },
    ])
  })

  it('leaves docs whose expects are already typed untouched', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-typed',
      mcpSteps: [
        {
          perform: 'Click',
          expect: [{ kind: 'visible', target: 'the modal', value: true }],
          schemaVersion: 2,
        },
      ],
    })

    const result = await migrateMcpStepExpects()
    expect(result.docsMigrated).toBe(0)
    expect(result.expectsConverted).toBe(0)
  })

  it('is idempotent — a second run converts zero', async () => {
    dbMock.testCases.docs.push({
      _id: 'tc-1',
      mcpSteps: [{ perform: 'x', expect: ['legacy'] }],
    })

    await migrateMcpStepExpects()
    const second = await migrateMcpStepExpects()
    expect(second.docsMigrated).toBe(0)
    expect(second.expectsConverted).toBe(0)
  })

  it('throws when post-state still shows a string expect', async () => {
    dbMock.testCases.docs.push({ _id: 'tc-1', mcpSteps: [{ perform: 'x', expect: ['s'] }] })
    const orig = dbMock.testCases.countDocuments.bind(dbMock.testCases)
    dbMock.testCases.countDocuments = async () => 1
    try {
      await expect(migrateMcpStepExpects()).rejects.toThrow(/post-state check failed/)
    } finally {
      dbMock.testCases.countDocuments = orig
    }
  })

  it('throws on a disconnected mongoose connection', async () => {
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(migrateMcpStepExpects()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
