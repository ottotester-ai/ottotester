/**
 * Tests for the stranded-fixture status reconcile.
 *
 * Same hand-rolled `mongoose.connection.db` mocking pattern as the
 * other backfill tests here. The reconcile reads two collections
 * (`testcases` planned fixtures + their `testscripts` health), then
 * bulk-promotes the ones backed by a non-failing script.
 *
 * What's pinned:
 *   - planned fixture + passing script → promoted to scripted
 *   - planned fixture + failing script → left alone (generator will rebuild)
 *   - planned fixture with no script / a dangling script → left alone
 *   - scripted fixtures and regular tests are never examined
 *   - the run is idempotent (second pass promotes nothing)
 *   - the summary log fires only when something was promoted
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface TcDoc {
  _id: string
  type: string
  status: string
  testScriptId?: string | null
}
interface TsDoc {
  _id: string
  healthStatus?: string
}

function hasUsableScriptId(d: TcDoc): boolean {
  return Object.prototype.hasOwnProperty.call(d, 'testScriptId')
    && d.testScriptId !== null
    && d.testScriptId !== ''
    && d.testScriptId !== undefined
}

function makeTestcases(docs: TcDoc[]) {
  return {
    docs,
    find(filter: { type?: string; status?: string; testScriptId?: unknown }) {
      const matched = docs.filter(d =>
        d.type === filter.type
        && d.status === filter.status
        && hasUsableScriptId(d),
      )
      return { project: () => ({ toArray: async () => matched.map(d => ({ _id: d._id, testScriptId: d.testScriptId })) }) }
    },
    async updateMany(
      filter: { _id: { $in: string[] }; status: string },
      update: { $set: { status: string } },
    ) {
      const matched = docs.filter(d => filter._id.$in.includes(d._id) && d.status === filter.status)
      for (const d of matched) d.status = update.$set.status
      return { acknowledged: true, matchedCount: matched.length, modifiedCount: matched.length }
    },
  }
}

function makeTestscripts(docs: TsDoc[]) {
  return {
    docs,
    find(filter: { _id: { $in: string[] }; healthStatus?: { $ne: string } }) {
      const ne = filter.healthStatus?.$ne
      const matched = docs.filter(d => filter._id.$in.includes(d._id) && d.healthStatus !== ne)
      return { project: () => ({ toArray: async () => matched.map(d => ({ _id: d._id })) }) }
    },
  }
}

const dbMock = { testcases: makeTestcases([]), testscripts: makeTestscripts([]) }

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'testcases') return dbMock.testcases
          if (name === 'testscripts') return dbMock.testscripts
          throw new Error(`unexpected collection: ${name}`)
        },
      },
    },
  },
}))

const { backfillFixtureScriptedStatus } = await import('@server/db/migrations/backfillFixtureScriptedStatus.js')

beforeEach(() => {
  dbMock.testcases = makeTestcases([])
  dbMock.testscripts = makeTestscripts([])
})

describe('backfillFixtureScriptedStatus', () => {
  it('promotes a planned fixture backed by a passing script', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts1' })
    dbMock.testscripts.docs.push({ _id: 'ts1', healthStatus: 'passing' })
    const res = await backfillFixtureScriptedStatus()
    expect(res).toEqual({ scanned: 1, promoted: 1 })
    expect(dbMock.testcases.docs[0].status).toBe('scripted')
  })

  it('promotes a planned fixture whose script has never run (non-failing health)', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts1' })
    dbMock.testscripts.docs.push({ _id: 'ts1' /* healthStatus undefined */ })
    const res = await backfillFixtureScriptedStatus()
    expect(res.promoted).toBe(1)
    expect(dbMock.testcases.docs[0].status).toBe('scripted')
  })

  it('leaves a planned fixture with a FAILING script alone (generator will rebuild it)', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts1' })
    dbMock.testscripts.docs.push({ _id: 'ts1', healthStatus: 'failing' })
    const res = await backfillFixtureScriptedStatus()
    expect(res).toEqual({ scanned: 1, promoted: 0 })
    expect(dbMock.testcases.docs[0].status).toBe('planned')
  })

  it('leaves a planned fixture with no testScriptId alone', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned' })
    const res = await backfillFixtureScriptedStatus()
    expect(res).toEqual({ scanned: 0, promoted: 0 })
    expect(dbMock.testcases.docs[0].status).toBe('planned')
  })

  it('leaves a planned fixture with a dangling script id alone (script row gone)', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts-missing' })
    // no matching testscript
    const res = await backfillFixtureScriptedStatus()
    expect(res).toEqual({ scanned: 1, promoted: 0 })
    expect(dbMock.testcases.docs[0].status).toBe('planned')
  })

  it('never touches scripted fixtures or regular tests', async () => {
    dbMock.testcases.docs.push(
      { _id: 'fx-ok', type: 'fixture', status: 'scripted', testScriptId: 'ts1' },
      { _id: 'reg', type: 'test', status: 'planned', testScriptId: 'ts2' },
    )
    dbMock.testscripts.docs.push({ _id: 'ts1', healthStatus: 'passing' }, { _id: 'ts2', healthStatus: 'passing' })
    const res = await backfillFixtureScriptedStatus()
    expect(res).toEqual({ scanned: 0, promoted: 0 })
    expect(dbMock.testcases.docs[0].status).toBe('scripted')
    expect(dbMock.testcases.docs[1].status).toBe('planned')
  })

  it('is idempotent — the second pass promotes nothing', async () => {
    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts1' })
    dbMock.testscripts.docs.push({ _id: 'ts1', healthStatus: 'passing' })
    const first = await backfillFixtureScriptedStatus()
    expect(first.promoted).toBe(1)
    const second = await backfillFixtureScriptedStatus()
    expect(second).toEqual({ scanned: 0, promoted: 0 })
  })

  it('logs only when something was promoted', async () => {
    const log = vi.fn()
    await backfillFixtureScriptedStatus(log)
    expect(log).not.toHaveBeenCalled()

    dbMock.testcases.docs.push({ _id: 'fx1', type: 'fixture', status: 'planned', testScriptId: 'ts1' })
    dbMock.testscripts.docs.push({ _id: 'ts1', healthStatus: 'passing' })
    await backfillFixtureScriptedStatus(log)
    expect(log).toHaveBeenCalledWith('info', expect.stringMatching(/promoted 1 stranded fixture plan/))
  })
})
