/**
 * Tests for the RunMetrics orgId backfill migration.
 *
 * The migration is cross-connection: it reads the `runMetrics`
 * cursor off the BI connection and resolves `workspaces` off the
 * OLTP connection. So the test mocks two seams — `mongoose`
 * (OLTP `mongoose.connection.db`) and `@server/db/biConnection.js`
 * (`getBiConnection()`) — and supplies a collection spy behind
 * each. The spy abstraction mirrors `backfillRunType.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

interface FakeRunMetricsDoc {
  _id: string
  workspaceId: string
  orgId?: string
}

interface FakeWorkspaceDoc {
  _id: string
  orgId: string
}

/** RunMetrics collection spy — `find()` cursor filtered on
 * `{ orgId: { $exists: false } }`, plus `updateOne` that stamps
 * `orgId` (mirroring the migration's idempotency contract). */
function makeRunMetricsCollection(docs: FakeRunMetricsDoc[]) {
  const updates: Array<{ filter: unknown; update: unknown }> = []
  return {
    docs,
    updates,
    find(filter: { orgId?: { $exists: boolean } }, _projection?: unknown) {
      const wantsMissing = filter?.orgId?.$exists === false
      const matching = wantsMissing
        ? docs.filter(d => d.orgId === undefined)
        : docs
      return {
        [Symbol.asyncIterator]: async function* () {
          for (const d of matching) yield d
        },
      }
    },
    async updateOne(filter: { _id: string }, update: { $set: { orgId: string } }) {
      updates.push({ filter, update })
      const target = docs.find(d => d._id === filter._id)
      if (target) target.orgId = update.$set.orgId
      return { acknowledged: true, modifiedCount: 1 }
    },
  }
}

/** Workspace collection spy — only `findOne` by `_id`. */
function makeWorkspaceCollection(docs: FakeWorkspaceDoc[]) {
  return {
    docs,
    findOne: vi.fn(async (filter: { _id: string }, _projection?: unknown) => {
      return docs.find(d => d._id === filter._id) ?? null
    }),
  }
}

const dbMock = {
  runMetrics: makeRunMetricsCollection([]),
  workspaces: makeWorkspaceCollection([]),
}

vi.mock('mongoose', () => ({
  default: {
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'workspaces') return dbMock.workspaces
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

const { backfillRunMetricsOrgId } = await import(
  '@server/db/migrations/backfillRunMetricsOrgId.js'
)

beforeEach(() => {
  dbMock.runMetrics = makeRunMetricsCollection([])
  dbMock.workspaces = makeWorkspaceCollection([])
})

describe('backfillRunMetricsOrgId', () => {
  it('stamps orgId resolved from the run workspace onto every doc missing it', async () => {
    dbMock.runMetrics.docs.push(
      { _id: 'rm-1', workspaceId: 'ws-1' },
      { _id: 'rm-2', workspaceId: 'ws-2' },
    )
    dbMock.workspaces.docs.push(
      { _id: 'ws-1', orgId: 'org-A' },
      { _id: 'ws-2', orgId: 'org-B' },
    )

    const result = await backfillRunMetricsOrgId()

    expect(result.stamped).toBe(2)
    expect(result.orphaned).toBe(0)
    expect(dbMock.runMetrics.docs.find(d => d._id === 'rm-1')?.orgId).toBe('org-A')
    expect(dbMock.runMetrics.docs.find(d => d._id === 'rm-2')?.orgId).toBe('org-B')
  })

  it('idempotent — a re-run after success processes zero docs', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-1', workspaceId: 'ws-1', orgId: 'org-A' })
    dbMock.workspaces.docs.push({ _id: 'ws-1', orgId: 'org-A' })

    const result = await backfillRunMetricsOrgId()

    expect(result.stamped).toBe(0)
    expect(result.orphaned).toBe(0)
    expect(dbMock.runMetrics.updates).toHaveLength(0)
  })

  it('counts a RunMetrics doc as orphaned (not stamped) when its workspace is gone', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-orphan', workspaceId: 'ws-deleted' })
    // workspaces intentionally empty

    const result = await backfillRunMetricsOrgId()

    expect(result.stamped).toBe(0)
    expect(result.orphaned).toBe(1)
    // Orphan stays orgId-absent — re-attempted on the next boot.
    expect(dbMock.runMetrics.docs[0]?.orgId).toBeUndefined()
    expect(dbMock.runMetrics.updates).toHaveLength(0)
  })

  it('caches the workspace lookup — does not re-query per RunMetrics doc', async () => {
    // 4 RunMetrics docs all in the same workspace → findOne hits once.
    for (let i = 0; i < 4; i++) {
      dbMock.runMetrics.docs.push({ _id: `rm-${i}`, workspaceId: 'ws-shared' })
    }
    dbMock.workspaces.docs.push({ _id: 'ws-shared', orgId: 'org-shared' })

    const result = await backfillRunMetricsOrgId()

    expect(result.stamped).toBe(4)
    expect(dbMock.workspaces.findOne).toHaveBeenCalledTimes(1)
    expect(dbMock.runMetrics.docs.every(d => d.orgId === 'org-shared')).toBe(true)
  })

  it('mixed estate — stamps resolvable docs, orphans the rest, in one pass', async () => {
    dbMock.runMetrics.docs.push(
      { _id: 'rm-ok', workspaceId: 'ws-live' },
      { _id: 'rm-bad', workspaceId: 'ws-missing' },
    )
    dbMock.workspaces.docs.push({ _id: 'ws-live', orgId: 'org-live' })

    const result = await backfillRunMetricsOrgId()

    expect(result.stamped).toBe(1)
    expect(result.orphaned).toBe(1)
    expect(dbMock.runMetrics.docs.find(d => d._id === 'rm-ok')?.orgId).toBe('org-live')
    expect(dbMock.runMetrics.docs.find(d => d._id === 'rm-bad')?.orgId).toBeUndefined()
  })

  it('logs an orphan warning when a workspace cannot be resolved', async () => {
    dbMock.runMetrics.docs.push({ _id: 'rm-orphan', workspaceId: 'ws-missing' })
    const warnLogs: string[] = []
    await backfillRunMetricsOrgId((level, msg) => {
      if (level === 'warn') warnLogs.push(msg)
    })
    expect(warnLogs.some(l => l.includes('no ') && l.includes('workspace'))).toBe(true)
  })

  it('throws on a disconnected OLTP connection', async () => {
    const mongoose = await import('mongoose')
    const original = mongoose.default.connection.db
    ;(mongoose.default.connection as unknown as { db?: unknown }).db = undefined
    try {
      await expect(backfillRunMetricsOrgId()).rejects.toThrow(/connection\.db is undefined/)
    } finally {
      ;(mongoose.default.connection as unknown as { db?: unknown }).db = original
    }
  })
})
