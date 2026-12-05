/**
 * Tests for `latestByTestName`.
 *
 * Pins the aggregation contract — sort-newest-first before group,
 * `$first` then picks the most recent execution per testName — and
 * the empty-input shortcut.
 *
 * The TestExecution model itself is mocked at module load; the
 * aggregation correctness against real Mongo is exercised by the
 * existing dashboard tests that read TestExecution directly.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const aggregateMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => { exec: () => Promise<unknown[]> }>())

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    aggregate: aggregateMock,
  },
}))

import { isDatabaseUnreachable, latestByTestName } from '@server/domain/testExecutions/index.js'

beforeEach(() => {
  aggregateMock.mockReset()
})

describe('latestByTestName', () => {
  it('returns empty array without querying when testNames is empty', async () => {
    const out = await latestByTestName('ws-1', 'var-1', [])
    expect(out).toEqual([])
    expect(aggregateMock).not.toHaveBeenCalled()
  })

  it('builds a pipeline that filters by workspace + variant + name set, sorts newest-first, then groups', async () => {
    aggregateMock.mockReturnValue({ exec: () => Promise.resolve([]) })
    await latestByTestName('ws-1', 'var-1', ['A', 'B'])

    const pipeline = aggregateMock.mock.calls[0][0] as unknown[]
    expect(pipeline[0]).toEqual({
      // The first data row only: a later row's result is saved apart.
      $match: { workspaceId: 'ws-1', variantId: 'var-1', testName: { $in: ['A', 'B'] }, dataRowIndex: { $exists: false } },
    })
    expect(pipeline[1]).toEqual({ $sort: { createdAt: -1 } })
    expect((pipeline[2] as { $group: unknown }).$group).toMatchObject({
      _id: '$testName',
      executionId: { $first: '$_id' },
      status: { $first: '$status' },
      createdAt: { $first: '$createdAt' },
    })
  })

  it('maps the aggregation rows into { testName, executionId, status, createdAt }', async () => {
    aggregateMock.mockReturnValue({
      exec: () => Promise.resolve([
        { _id: 'A', executionId: 'exec-A', status: 'passed', createdAt: new Date('2026-03-01') },
        { _id: 'B', executionId: 'exec-B', status: 'failed', createdAt: new Date('2026-03-02') },
      ]),
    })

    const out = await latestByTestName('ws-1', 'var-1', ['A', 'B'])
    expect(out).toEqual([
      { testName: 'A', executionId: 'exec-A', status: 'passed', createdAt: new Date('2026-03-01') },
      { testName: 'B', executionId: 'exec-B', status: 'failed', createdAt: new Date('2026-03-02') },
    ])
  })
})

// A save from a run's reporter that fails this way stops its saves for
// the run (the route answers 503); any other failure is that one save's.
describe('isDatabaseUnreachable', () => {
  const named = (name: string, message = 'boom') => Object.assign(new Error(message), { name })

  it('reads the driver errors for a database it can\'t reach as unreachable', () => {
    for (const name of ['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoNotConnectedError', 'MongoTopologyClosedError', 'MongoPoolClearedError', 'MongoServerClosedError']) {
      expect(isDatabaseUnreachable(named(name), 1)).toBe(true)
    }
  })

  it('reads a write that waited for a connection that never came as unreachable', () => {
    expect(isDatabaseUnreachable(new Error('Operation `testexecutions.updateOne()` buffering timed out after 10000ms'), 1)).toBe(true)
  })

  it('reads any failure on a connection that is no longer open as unreachable', () => {
    expect(isDatabaseUnreachable(new Error('write refused'), 0)).toBe(true)
  })

  it('reads a write the database refused as that one write', () => {
    expect(isDatabaseUnreachable(Object.assign(named('MongoServerError', 'E11000 duplicate key error'), { code: 11000 }), 1)).toBe(false)
    expect(isDatabaseUnreachable(named('ValidationError'), 1)).toBe(false)
  })
})
