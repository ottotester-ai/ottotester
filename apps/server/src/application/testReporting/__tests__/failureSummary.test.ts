/**
 * Tests for the failure-summary query.
 *
 * Key behaviors locked in:
 *   - First `$match` includes workspaceId + runId + status filter
 *   - Failures grouped by errorType, sorted by count desc
 *   - Unset errorType buckets under 'uncategorized'
 *   - Test list capped at FAILURE_SUMMARY_TESTS_PER_CATEGORY
 *   - errorMessage truncated to FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS
 *   - truncated flag set when category exceeds the cap
 *   - Empty result when run has no failures
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const testExecAggregateSpy = vi.fn<(pipeline: unknown[]) => Promise<unknown[]>>()
// Default returns a replay run; tests that need a different shape (or
// no summary at all) override via mockResolvedValueOnce. The handler
// reads only `runType` from this lookup.
const runSummaryFindOneLeanSpy = vi.fn<() => Promise<{ runType: 'discovery' | 'replay' } | null>>()
runSummaryFindOneLeanSpy.mockResolvedValue({ runType: 'replay' })
// Fallback runType probe when the summary doc is absent — reads runType
// off any TestExecution row for the run.
const testExecFindOneLeanSpy = vi.fn<() => Promise<{ runType: 'discovery' | 'replay' } | null>>()
testExecFindOneLeanSpy.mockResolvedValue(null)

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    aggregate: (pipeline: unknown[]) => testExecAggregateSpy(pipeline),
    findOne: () => ({
      lean: () => testExecFindOneLeanSpy(),
    }),
  },
}))

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({
      lean: () => runSummaryFindOneLeanSpy(),
    }),
  },
}))

const {
  getFailureSummary,
  FAILURE_SUMMARY_TESTS_PER_CATEGORY,
  FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS,
} = await import('@server/application/testReporting/index.js')

beforeEach(() => {
  testExecAggregateSpy.mockReset().mockResolvedValue([])
  runSummaryFindOneLeanSpy.mockReset().mockResolvedValue({ runType: 'replay' })
  testExecFindOneLeanSpy.mockReset().mockResolvedValue(null)
})

describe('getFailureSummary', () => {
  const baseArgs = { workspaceId: 'ws-1', runId: 'run-1' }

  it('empty result when run has no failures', async () => {
    testExecAggregateSpy.mockResolvedValueOnce([])
    const result = await getFailureSummary(baseArgs)
    expect(result).toEqual({
      runId: 'run-1',
      runType: 'replay',
      totalFailures: 0,
      byCategory: [],
    })
  })

  it('first $match filters by workspaceId + runId + status', async () => {
    await getFailureSummary(baseArgs)
    const pipeline = testExecAggregateSpy.mock.calls[0]?.[0] as Array<{ $match?: Record<string, unknown> }>
    const match = pipeline[0]?.$match as Record<string, unknown>
    expect(match.workspaceId).toBe('ws-1')
    expect(match.runId).toBe('run-1')
    expect(match.status).toEqual({ $in: ['failed', 'timedOut', 'interrupted'] })
  })

  it('happy path — buckets by errorType, sorts by count desc', async () => {
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorType: 'selector-not-found', errorMessage: 'css selector timed out' },
      { testName: 't2', status: 'failed', errorType: 'selector-not-found', errorMessage: 'element not visible' },
      { testName: 't3', status: 'failed', errorType: 'assertion-failure', errorMessage: 'expected 200 received 500' },
    ])

    const result = await getFailureSummary(baseArgs)
    expect(result.totalFailures).toBe(3)
    expect(result.byCategory).toHaveLength(2)
    // Sorted desc by count.
    expect(result.byCategory[0]).toMatchObject({
      errorType: 'selector-not-found',
      count: 2,
      truncated: false,
    })
    expect(result.byCategory[0]?.tests).toHaveLength(2)
    expect(result.byCategory[1]).toMatchObject({
      errorType: 'assertion-failure',
      count: 1,
      truncated: false,
    })
  })

  it('missing errorType buckets under "uncategorized"', async () => {
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorMessage: 'something exploded' },
      { testName: 't2', status: 'timedOut' }, // no errorMessage either
    ])

    const result = await getFailureSummary(baseArgs)
    expect(result.byCategory).toHaveLength(1)
    expect(result.byCategory[0]).toMatchObject({
      errorType: 'uncategorized',
      count: 2,
      truncated: false,
    })
  })

  it('test list capped at FAILURE_SUMMARY_TESTS_PER_CATEGORY with truncated: true', async () => {
    const cap = FAILURE_SUMMARY_TESTS_PER_CATEGORY
    const rows = Array.from({ length: cap + 5 }, (_, i) => ({
      testName: `t${i}`,
      status: 'failed' as const,
      errorType: 'timeout',
      errorMessage: `msg ${i}`,
    }))
    testExecAggregateSpy.mockResolvedValueOnce(rows)

    const result = await getFailureSummary(baseArgs)
    expect(result.totalFailures).toBe(cap + 5)
    expect(result.byCategory[0]?.count).toBe(cap + 5)
    expect(result.byCategory[0]?.tests).toHaveLength(cap)
    expect(result.byCategory[0]?.truncated).toBe(true)
  })

  it('errorMessage truncated to FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS with suffix', async () => {
    const longMsg = 'x'.repeat(FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS + 100)
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorType: 'timeout', errorMessage: longMsg },
    ])

    const result = await getFailureSummary(baseArgs)
    const message = result.byCategory[0]?.tests[0]?.errorMessage as string
    expect(message.length).toBe(FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS + '... [truncated]'.length)
    expect(message.endsWith('... [truncated]')).toBe(true)
  })

  it('errorMessage exactly at the boundary is NOT truncated', async () => {
    const exactMsg = 'y'.repeat(FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS)
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorType: 'timeout', errorMessage: exactMsg },
    ])

    const result = await getFailureSummary(baseArgs)
    expect(result.byCategory[0]?.tests[0]?.errorMessage).toBe(exactMsg)
  })

  it('missing errorMessage shows as empty string', async () => {
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorType: 'unknown' },
    ])
    const result = await getFailureSummary(baseArgs)
    expect(result.byCategory[0]?.tests[0]?.errorMessage).toBe('')
  })

  it('workspace scoping — workspaceId in $match prevents cross-tenant', async () => {
    await getFailureSummary({ workspaceId: 'ws-tenant-X', runId: 'run-1' })
    const pipeline = testExecAggregateSpy.mock.calls[0]?.[0] as Array<{ $match?: Record<string, unknown> }>
    expect(pipeline[0]?.$match?.workspaceId).toBe('ws-tenant-X')
  })

  it('ties on count broken deterministically by errorType alphabetical', async () => {
    testExecAggregateSpy.mockResolvedValueOnce([
      { testName: 't1', status: 'failed', errorType: 'timeout' },
      { testName: 't2', status: 'failed', errorType: 'network-error' },
      { testName: 't3', status: 'failed', errorType: 'assertion-failure' },
    ])
    const result = await getFailureSummary(baseArgs)
    expect(result.byCategory.map(c => c.errorType)).toEqual([
      'assertion-failure',
      'network-error',
      'timeout',
    ])
  })

  // ── runType context ───────────────────────────────────────────────

  it('echoes the run\'s runType on the response (replay)', async () => {
    runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'replay' })
    const result = await getFailureSummary(baseArgs)
    expect(result.runType).toBe('replay')
  })

  it('echoes the run\'s runType on the response (discovery)', async () => {
    runSummaryFindOneLeanSpy.mockResolvedValueOnce({ runType: 'discovery' })
    const result = await getFailureSummary(baseArgs)
    expect(result.runType).toBe('discovery')
  })

  it('falls back to TestExecution.runType when the summary doc is missing (discovery)', async () => {
    // A run that crashed mid-execution — onEnd never fired so no
    // summary doc landed, but per-test writes did. Every newer
    // TestExecution carries runType, so we can recover the right
    // value instead of mislabeling as 'replay'.
    runSummaryFindOneLeanSpy.mockResolvedValueOnce(null)
    testExecFindOneLeanSpy.mockResolvedValueOnce({ runType: 'discovery' })
    const result = await getFailureSummary(baseArgs)
    expect(result.runType).toBe('discovery')
  })

  it('falls back to runType="replay" when both summary and executions are missing', async () => {
    // Very-early crash — no summary AND no per-test writes. The
    // response is empty so the label is largely cosmetic; we match
    // the dashboard's default filter so the (empty) panel is at least
    // consistent.
    runSummaryFindOneLeanSpy.mockResolvedValueOnce(null)
    testExecFindOneLeanSpy.mockResolvedValueOnce(null)
    const result = await getFailureSummary(baseArgs)
    expect(result.runType).toBe('replay')
  })
})
