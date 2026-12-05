/**
 * Tests for the regression-delta query.
 *
 * Mocks both `RunExecutionSummary` and `TestExecution`. The most
 * important behaviors to lock in:
 *   - Returns `null` when current run not found (route 404s on this)
 *   - Returns `priorRunId: null` with empty buckets on first-run-ever
 *   - Each status transition lands in the right bucket
 *   - `runsFailedInARow` walks back correctly, stops on first non-fail
 *   - Workspace scoping in $match of every query
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Capture all aggregations/findOnes so tests can assert call shape.
const runSummaryFindOneSpy = vi.fn()
const runSummaryAggregateSpy = vi.fn<(pipeline: unknown[]) => Promise<unknown[]>>()
const testExecAggregateSpy = vi.fn<(pipeline: unknown[]) => Promise<unknown[]>>()

// Per-call return queue for findOne. The query function calls findOne
// twice: first for the current run, second for the prior run. Tests
// set the sequence via `mockFindOneSequence(...)` in their setup.
let findOneQueue: Array<unknown | null> = []
function mockFindOneSequence(results: Array<unknown | null>) {
  findOneQueue = results
}

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: (filter: unknown, projection: unknown) => {
      runSummaryFindOneSpy(filter, projection)
      // Each findOne call returns either a direct .lean() or
      // .sort().lean(). Both pull from the same per-call queue
      // indexed by call number — call N returns findOneQueue[N].
      const idx = runSummaryFindOneSpy.mock.calls.length - 1
      const result = findOneQueue[idx] ?? null
      return {
        sort: () => ({ lean: () => Promise.resolve(result) }),
        lean: () => Promise.resolve(result),
      }
    },
    aggregate: (pipeline: unknown[]) => runSummaryAggregateSpy(pipeline),
  },
}))

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    aggregate: (pipeline: unknown[]) => testExecAggregateSpy(pipeline),
  },
}))

const {
  getRegressionDelta,
  isFailing,
  FAILING_STATUSES,
  PERSISTENT_FAILURE_LOOKBACK,
} = await import('@server/application/testReporting/index.js')

beforeEach(() => {
  runSummaryFindOneSpy.mockReset()
  runSummaryAggregateSpy.mockReset()
  testExecAggregateSpy.mockReset()
  findOneQueue = []
  // Defaults so tests can be terse — override per test.
  runSummaryAggregateSpy.mockResolvedValue([])
  testExecAggregateSpy.mockResolvedValue([])
})

describe('isFailing helper', () => {
  it('returns true for failed/timedOut/interrupted, false for passed/skipped', () => {
    expect(isFailing('failed')).toBe(true)
    expect(isFailing('timedOut')).toBe(true)
    expect(isFailing('interrupted')).toBe(true)
    expect(isFailing('passed')).toBe(false)
    expect(isFailing('skipped')).toBe(false)
    expect(FAILING_STATUSES.size).toBe(3)
  })
})

describe('getRegressionDelta', () => {
  const baseArgs = { workspaceId: 'ws-1', runId: 'run-cur' }

  it('returns null when current run is not found', async () => {
    mockFindOneSequence([null])
    const result = await getRegressionDelta(baseArgs)
    expect(result).toBeNull()
  })

  it('first-run edge case — priorRunId is null, all buckets empty', async () => {
    mockFindOneSequence([
      // Current run summary
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      // No prior run
      null,
    ])

    const result = await getRegressionDelta(baseArgs)
    expect(result).toEqual({
      runId: 'run-cur',
      runType: 'replay',
      priorRunId: null,
      newlyFailing: [],
      newlyPassing: [],
      persistentlyFailing: [],
      flipped: [],
    })
  })

  it('newlyFailing — test passed before, failing now', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])

    testExecAggregateSpy
      // current run rows
      .mockResolvedValueOnce([
        { testName: 'login.flow', status: 'failed', errorType: 'selector-not-found' },
      ])
      // prior run rows
      .mockResolvedValueOnce([
        { testName: 'login.flow', status: 'passed' },
      ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyFailing).toEqual([
      {
        testName: 'login.flow',
        currentStatus: 'failed',
        errorType: 'selector-not-found',
        priorStatus: 'passed',
      },
    ])
    expect(result?.newlyPassing).toEqual([])
    expect(result?.persistentlyFailing).toEqual([])
  })

  // Two files can hold tests with one title. Each keeps its own result, so
  // one that starts failing is reported, never hidden by the other.
  it('compares two same-titled tests in two files each with its own earlier result', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([
        { testName: 'Search', testScriptId: 'sc-admin', status: 'failed', errorType: 'assertion' },
        { testName: 'Search', testScriptId: 'sc-public', status: 'passed' },
      ])
      .mockResolvedValueOnce([
        { testName: 'Search', testScriptId: 'sc-admin', status: 'passed' },
        { testName: 'Search', testScriptId: 'sc-public', status: 'passed' },
      ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyFailing).toEqual([
      { testName: 'Search', currentStatus: 'failed', errorType: 'assertion', priorStatus: 'passed' },
    ])
    expect(result?.flipped).toEqual([])
  })

  it('newlyPassing — test failed before, passing now', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])

    testExecAggregateSpy
      .mockResolvedValueOnce([
        { testName: 'checkout.flow', status: 'passed' },
      ])
      .mockResolvedValueOnce([
        { testName: 'checkout.flow', status: 'timedOut', errorType: 'timeout' },
      ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyPassing).toEqual([
      {
        testName: 'checkout.flow',
        currentStatus: 'passed',
        priorStatus: 'timedOut',
        priorErrorType: 'timeout',
      },
    ])
  })

  it('persistentlyFailing — test failing in both, includes runsFailedInARow', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])

    testExecAggregateSpy
      // current
      .mockResolvedValueOnce([
        { testName: 'flaky.search', status: 'failed', errorType: 'assertion-failure' },
      ])
      // prior
      .mockResolvedValueOnce([
        { testName: 'flaky.search', status: 'failed', errorType: 'assertion-failure' },
      ])

    // Streak walk: pull recent runIds + their test rows.
    runSummaryAggregateSpy.mockResolvedValueOnce([
      { runId: 'run-cur' },
      { runId: 'run-prev' },
      { runId: 'run-older' },
    ])
    testExecAggregateSpy.mockResolvedValueOnce([
      { runId: 'run-cur', testName: 'flaky.search', status: 'failed' },
      { runId: 'run-prev', testName: 'flaky.search', status: 'failed' },
      { runId: 'run-older', testName: 'flaky.search', status: 'passed' },
    ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.persistentlyFailing).toEqual([
      {
        testName: 'flaky.search',
        errorType: 'assertion-failure',
        runsFailedInARow: 2, // run-cur + run-prev, breaks on run-older.passed
      },
    ])
  })

  it('flipped — non-pass/fail transitions (e.g. skipped ↔ passed)', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])

    testExecAggregateSpy
      .mockResolvedValueOnce([
        { testName: 'admin.test', status: 'skipped' },
      ])
      .mockResolvedValueOnce([
        { testName: 'admin.test', status: 'passed' },
      ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.flipped).toEqual([
      { testName: 'admin.test', currentStatus: 'skipped', priorStatus: 'passed' },
    ])
    expect(result?.newlyFailing).toEqual([])
    expect(result?.newlyPassing).toEqual([])
  })

  it('passed → passed is omitted (no regression signal)', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'healthy.test', status: 'passed' }])
      .mockResolvedValueOnce([{ testName: 'healthy.test', status: 'passed' }])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyFailing).toEqual([])
    expect(result?.newlyPassing).toEqual([])
    expect(result?.persistentlyFailing).toEqual([])
    expect(result?.flipped).toEqual([])
  })

  it('test absent in prior + failing now → newlyFailing', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([
        { testName: 'new.broken.test', status: 'failed', errorType: 'navigation-error' },
      ])
      .mockResolvedValueOnce([]) // prior had no rows

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyFailing).toEqual([
      {
        testName: 'new.broken.test',
        currentStatus: 'failed',
        errorType: 'navigation-error',
        priorStatus: 'passed',
      },
    ])
  })

  it('test absent in prior + passing now is omitted (first appearance, not a regression)', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'fresh.test', status: 'passed' }])
      .mockResolvedValueOnce([])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.newlyPassing).toEqual([])
    expect(result?.newlyFailing).toEqual([])
  })

  it('workspace scoping — every query includes workspaceId in $match', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await getRegressionDelta({ workspaceId: 'ws-tenant-X', runId: 'run-cur' })

    // findOne #1: current run — filter includes workspaceId
    const findOneFilter1 = runSummaryFindOneSpy.mock.calls[0]?.[0] as Record<string, unknown>
    expect(findOneFilter1.workspaceId).toBe('ws-tenant-X')

    // findOne #2: prior run — filter includes workspaceId
    const findOneFilter2 = runSummaryFindOneSpy.mock.calls[1]?.[0] as Record<string, unknown>
    expect(findOneFilter2.workspaceId).toBe('ws-tenant-X')

    // testExec aggregates — first $match has workspaceId
    for (const call of testExecAggregateSpy.mock.calls) {
      const pipeline = call[0] as Array<{ $match?: Record<string, unknown> }>
      const firstMatch = pipeline[0]?.$match
      expect(firstMatch?.workspaceId).toBe('ws-tenant-X')
    }
  })

  it('runsFailedInARow caps at PERSISTENT_FAILURE_LOOKBACK', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'broken.test', status: 'failed' }])
      .mockResolvedValueOnce([{ testName: 'broken.test', status: 'failed' }])

    // Simulate every one of the lookback runs failing.
    const recentRuns = Array.from({ length: PERSISTENT_FAILURE_LOOKBACK }, (_, i) => ({
      runId: `run-${i}`,
    }))
    runSummaryAggregateSpy.mockResolvedValueOnce(recentRuns)
    const allFailing = recentRuns.map(r => ({
      runId: r.runId, testName: 'broken.test', status: 'failed',
    }))
    testExecAggregateSpy.mockResolvedValueOnce(allFailing)

    const result = await getRegressionDelta(baseArgs)
    // Streak is the full lookback count — cap is implicit via the
    // recentRunIds array length.
    expect(result?.persistentlyFailing[0]?.runsFailedInARow).toBe(PERSISTENT_FAILURE_LOOKBACK)
  })

  // A run that used every row of its Set saves each later row apart, under
  // `<test> [row N]`; run against run, and a streak, read the first row only.
  it("reads each test's first data row only, in the comparison and the streak", async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'Download A Patent PDF', status: 'failed' }])
      .mockResolvedValueOnce([{ testName: 'Download A Patent PDF', status: 'failed' }])
    runSummaryAggregateSpy.mockResolvedValueOnce([{ runId: 'run-cur' }, { runId: 'run-prev' }])
    testExecAggregateSpy.mockResolvedValueOnce([])

    await getRegressionDelta(baseArgs)

    expect(testExecAggregateSpy).toHaveBeenCalledTimes(3)
    for (const call of testExecAggregateSpy.mock.calls) {
      const firstMatch = (call[0] as Array<{ $match?: Record<string, unknown> }>)[0]?.$match
      expect(firstMatch?.dataRowIndex).toEqual({ $exists: false })
    }
  })

  it('runsFailedInARow stops at first non-failure', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'broken.test', status: 'failed' }])
      .mockResolvedValueOnce([{ testName: 'broken.test', status: 'failed' }])

    runSummaryAggregateSpy.mockResolvedValueOnce([
      { runId: 'run-cur' }, { runId: 'run-prev' }, { runId: 'run-older' },
      { runId: 'run-oldest' },
    ])
    testExecAggregateSpy.mockResolvedValueOnce([
      { runId: 'run-cur', testName: 'broken.test', status: 'failed' },
      { runId: 'run-prev', testName: 'broken.test', status: 'failed' },
      { runId: 'run-older', testName: 'broken.test', status: 'passed' },
      // run-oldest has it failing again, but we should NOT count it
      // because the streak broke at run-older.passed
      { runId: 'run-oldest', testName: 'broken.test', status: 'failed' },
    ])

    const result = await getRegressionDelta(baseArgs)
    expect(result?.persistentlyFailing[0]?.runsFailedInARow).toBe(2)
  })

  // ── runType discriminator ─────────────────────────────────────────

  it('throws RegressionDeltaNotApplicableError when the target run is discovery', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'discovery' },
    ])
    const { RegressionDeltaNotApplicableError } = await import('@server/application/testReporting/index.js')
    await expect(getRegressionDelta(baseArgs)).rejects.toBeInstanceOf(RegressionDeltaNotApplicableError)
  })

  it('filters the prior-run lookup to runType="replay"', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await getRegressionDelta(baseArgs)

    // findOne call #2 is the prior-run lookup. Its filter must
    // include `runType: 'replay'` so a discovery run between two
    // replays doesn't get used as the comparison baseline.
    const priorFilter = runSummaryFindOneSpy.mock.calls[1]?.[0] as Record<string, unknown>
    expect(priorFilter.runType).toBe('replay')
  })

  it('filters the runsFailedInARow lookback to runType="replay"', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      { runId: 'run-prev', createdAt: new Date('2026-05-09') },
    ])
    testExecAggregateSpy
      .mockResolvedValueOnce([{ testName: 'broken', status: 'failed' }])
      .mockResolvedValueOnce([{ testName: 'broken', status: 'failed' }])
    runSummaryAggregateSpy.mockResolvedValueOnce([{ runId: 'run-cur' }])
    testExecAggregateSpy.mockResolvedValueOnce([
      { runId: 'run-cur', testName: 'broken', status: 'failed' },
    ])

    await getRegressionDelta(baseArgs)

    // The lookback aggregation's first $match must include
    // `runType: 'replay'`.
    const pipeline = runSummaryAggregateSpy.mock.calls[0]?.[0] as Array<{ $match?: Record<string, unknown> }>
    expect(pipeline[0]?.$match?.runType).toBe('replay')
  })

  it('echoes the current run runType on the response', async () => {
    mockFindOneSequence([
      { runId: 'run-cur', variantId: 'var-A', createdAt: new Date('2026-05-10'), runType: 'replay' },
      null, // first run
    ])
    const result = await getRegressionDelta(baseArgs)
    expect(result?.runType).toBe('replay')
  })
})
