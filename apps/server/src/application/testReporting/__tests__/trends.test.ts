/**
 * Tests for the trends query.
 *
 * Mocks the Mongoose model with a captured-call spy — same pattern as
 * `resultsReporter.test.ts`. The aggregation pipeline is asserted to:
 *   - put `workspaceId` in the FIRST `$match` (index pruning + tenancy)
 *   - sort + limit + project as specified
 *   - clamp limit at `MAX_TRENDS_LIMIT`
 *   - default to `DEFAULT_TRENDS_WINDOW_MS` when window omitted
 *
 * The query function's response mapping is asserted directly against
 * fake aggregation outputs (passRate computation, empty-result shape,
 * ISO date formatting).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const aggregateSpy = vi.fn<(pipeline: unknown[]) => Promise<unknown[]>>()

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    aggregate: (pipeline: unknown[]) => aggregateSpy(pipeline),
  },
}))

// Run tags live on TestRun; trends resolves them via the
// testRuns repository after the summary aggregation.
const findTagsByRunIdsSpy =
  vi.fn<(runIds: readonly string[]) => Promise<Map<string, Record<string, string>>>>()
// Suite filter resolves runIds via the testRuns repository.
const findRunIdsBySuiteSpy =
  vi.fn<(ws: string, v: string, s: string, cap: number) => Promise<string[]>>()

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findTagsByRunIds: (runIds: readonly string[]) => findTagsByRunIdsSpy(runIds),
  findRunIdsBySuite: (ws: string, v: string, s: string, cap: number) =>
    findRunIdsBySuiteSpy(ws, v, s, cap),
}))

const {
  getRunTrends,
  DEFAULT_TRENDS_WINDOW_MS,
  DEFAULT_TRENDS_LIMIT,
  MAX_TRENDS_LIMIT,
} = await import('@server/application/testReporting/index.js')

beforeEach(() => {
  aggregateSpy.mockReset()
  aggregateSpy.mockResolvedValue([])
  findTagsByRunIdsSpy.mockReset()
  findTagsByRunIdsSpy.mockResolvedValue(new Map())
  findRunIdsBySuiteSpy.mockReset()
})

describe('getRunTrends', () => {
  const NOW = new Date('2026-05-11T00:00:00Z')
  const baseArgs = {
    workspaceId: 'ws-1',
    variantId: 'var-A',
    now: NOW,
  }

  it('puts workspaceId in the FIRST $match stage (index pruning + tenancy)', async () => {
    await getRunTrends(baseArgs)

    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    const firstStage = pipeline[0] as { $match: Record<string, unknown> }
    expect(firstStage).toHaveProperty('$match')
    expect(firstStage.$match.workspaceId).toBe('ws-1')
    expect(firstStage.$match.variantId).toBe('var-A')
  })

  it('default window is 30 days, default limit is 50', async () => {
    await getRunTrends(baseArgs)
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>

    const match = pipeline[0] as { $match: { createdAt: { $gte: Date; $lte: Date } } }
    const expectedStart = new Date(NOW.getTime() - DEFAULT_TRENDS_WINDOW_MS)
    expect(match.$match.createdAt.$gte.getTime()).toBe(expectedStart.getTime())
    expect(match.$match.createdAt.$lte.getTime()).toBe(NOW.getTime())

    // Pipeline order: $match, $sort, $limit, $project
    expect(pipeline[1]).toEqual({ $sort: { createdAt: -1 } })
    expect(pipeline[2]).toEqual({ $limit: DEFAULT_TRENDS_LIMIT })
  })

  it('clamps limit to MAX_TRENDS_LIMIT', async () => {
    await getRunTrends({ ...baseArgs, limit: 100_000 })
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect(pipeline[2]).toEqual({ $limit: MAX_TRENDS_LIMIT })
  })

  it('constrains the $match to the suite runs when suiteId is set', async () => {
    findRunIdsBySuiteSpy.mockResolvedValueOnce(['r-1', 'r-2'])
    await getRunTrends({ ...baseArgs, suiteId: 'suite-9' })
    expect(findRunIdsBySuiteSpy).toHaveBeenCalledWith(
      'ws-1',
      'var-A',
      'suite-9',
      expect.any(Number),
    )
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect((pipeline[0] as { $match: Record<string, unknown> }).$match.runId).toEqual({
      $in: ['r-1', 'r-2'],
    })
  })

  it('returns an empty trend without aggregating when the suite has no runs', async () => {
    findRunIdsBySuiteSpy.mockResolvedValueOnce([])
    const res = await getRunTrends({ ...baseArgs, suiteId: 'suite-empty' })
    expect(res.runs).toEqual([])
    expect(aggregateSpy).not.toHaveBeenCalled()
  })

  it('floor-clamps limit to 1 (rejects zero / negative)', async () => {
    await getRunTrends({ ...baseArgs, limit: 0 })
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect(pipeline[2]).toEqual({ $limit: 1 })

    aggregateSpy.mockClear()
    aggregateSpy.mockResolvedValue([])
    await getRunTrends({ ...baseArgs, limit: -5 })
    const pipeline2 = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    expect(pipeline2[2]).toEqual({ $limit: 1 })
  })

  it('happy path — maps rows into TrendsRunEntry with computed passRate', async () => {
    aggregateSpy.mockResolvedValueOnce([
      {
        runId: 'run-2',
        createdAt: new Date('2026-05-10T00:00:00Z'),
        runType: 'replay',
        totalTests: 10,
        passed: 8,
        failed: 2,
        skipped: 0,
        flaky: 1,
        durationMs: 30000,
      },
      {
        runId: 'run-1',
        createdAt: new Date('2026-05-09T00:00:00Z'),
        runType: 'replay',
        totalTests: 5,
        passed: 5,
        failed: 0,
        skipped: 0,
        flaky: 0,
        durationMs: 12000,
      },
    ])
    // run-2 carries tags on TestRun; run-1 has none. trends passes the
    // tag map through verbatim.
    findTagsByRunIdsSpy.mockResolvedValueOnce(
      new Map([['run-2', { release: 'v1.2.3', environment: 'staging' }]]),
    )

    const result = await getRunTrends(baseArgs)
    expect(result.variantId).toBe('var-A')
    expect(result.windowEnd).toBe(NOW.toISOString())
    expect(result.runs).toHaveLength(2)
    expect(result.runs[0]).toMatchObject({
      runId: 'run-2',
      createdAt: '2026-05-10T00:00:00.000Z',
      tags: { release: 'v1.2.3', environment: 'staging' },
      passed: 8,
      failed: 2,
      passRate: 0.8,
    })
    expect(result.runs[1]).toMatchObject({
      runId: 'run-1',
      passRate: 1,
      tags: {},
    })
  })

  it('passRate is 0 (not NaN) when totalTests === 0', async () => {
    aggregateSpy.mockResolvedValueOnce([
      {
        runId: 'run-empty',
        createdAt: new Date('2026-05-10T00:00:00Z'),
        runType: 'replay',
        totalTests: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        flaky: 0,
        durationMs: 0,
      },
    ])
    const result = await getRunTrends(baseArgs)
    expect(result.runs[0]?.passRate).toBe(0)
  })

  it('empty result returns empty runs array with echoed window', async () => {
    aggregateSpy.mockResolvedValueOnce([])
    const result = await getRunTrends(baseArgs)
    expect(result.runs).toEqual([])
    expect(result.windowStart).toBe(new Date(NOW.getTime() - DEFAULT_TRENDS_WINDOW_MS).toISOString())
    expect(result.windowEnd).toBe(NOW.toISOString())
  })

  it('workspace scoping — does not leak data from another workspace', async () => {
    // The mock returns whatever the test wants, but the query's $match
    // shape is what enforces scoping. Verify it's there.
    await getRunTrends({ ...baseArgs, workspaceId: 'ws-other' })
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    const firstStage = pipeline[0] as { $match: Record<string, unknown> }
    expect(firstStage.$match.workspaceId).toBe('ws-other')
    // The variantId is also matched — cross-workspace variant id reuse
    // (if a UUID happened to collide) is blocked by the workspace check.
    expect(firstStage.$match.variantId).toBe('var-A')
  })

  // ── runType filter ────────────────────────────────────────────────

  it('defaults the runType filter to "replay" (customer primary use case)', async () => {
    await getRunTrends(baseArgs)
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    const firstMatch = (pipeline[0] as { $match: Record<string, unknown> }).$match
    expect(firstMatch.runType).toBe('replay')
  })

  it('honors an explicit runType=discovery filter at the first $match', async () => {
    await getRunTrends({ ...baseArgs, runType: 'discovery' })
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    const firstMatch = (pipeline[0] as { $match: Record<string, unknown> }).$match
    expect(firstMatch.runType).toBe('discovery')
  })

  it('omits the runType $match when runType=all (operator escape hatch)', async () => {
    await getRunTrends({ ...baseArgs, runType: 'all' })
    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<Record<string, unknown>>
    const firstMatch = (pipeline[0] as { $match: Record<string, unknown> }).$match
    expect(firstMatch.runType).toBeUndefined()
  })

  it('echoes the resolved runType filter on the response', async () => {
    const resA = await getRunTrends(baseArgs)
    expect(resA.runType).toBe('replay')
    const resB = await getRunTrends({ ...baseArgs, runType: 'all' })
    expect(resB.runType).toBe('all')
  })

  it('includes runType on every TrendsRunEntry row', async () => {
    aggregateSpy.mockResolvedValueOnce([
      {
        runId: 'd1', createdAt: new Date('2026-05-10'),
        runType: 'discovery', totalTests: 3, passed: 3, failed: 0,
        skipped: 0, flaky: 0, durationMs: 1000,
      },
    ])
    const res = await getRunTrends({ ...baseArgs, runType: 'all' })
    expect(res.runs[0]?.runType).toBe('discovery')
  })
})
