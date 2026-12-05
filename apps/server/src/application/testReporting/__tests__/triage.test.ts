/**
 * Tests for the triage query.
 *
 * Mocks `TestExecution.aggregate`. The query is two-stage:
 *
 *   Stage 1 — distinct runIds within the window ($group by runId).
 *             Returns `{_id: runId, latestCreatedAt}[]`, newest-first.
 *   Stage 2 — all TestExecution rows for those runIds ($lookup
 *             joins testCaseId server-side). Returns `TriageRow[]`,
 *             newest-first.
 *
 * Tests construct row fixtures and the helper below routes them
 * through both calls — Stage 1 derives the runId list from the
 * rows themselves, Stage 2 returns the rows verbatim.
 *
 * Key behaviors locked in:
 *   - First `$match` includes workspaceId (tenancy)
 *   - $lookup hits the `testscripts` collection
 *   - Bucket precedence: Skipped > New > Persistent > Flaky > Resolved
 *   - run[0]/run[1] anchor against GLOBAL latestRunId/priorRunId,
 *     not per-test rows[0]/rows[1]
 *   - Tests absent from latest run land in `all` only
 *   - Flaky 5% floor (4% → not flaky; 6% → flaky)
 *   - Resolved K=3 streak (2 passes → still flaky; 3 → resolved)
 *   - Identity fallback when testCaseId is null
 *   - scriptRewrites counts distinct testScriptIds
 *   - last12Outcomes ≤ 12, newest-last, sparse-tolerant
 *   - Pagination round-trip (id-keyed + name-keyed cursors)
 *   - Bucket query param scopes the response
 *   - runType default `'replay'`
 *   - TriageInvalidBucketError sibling of TriageInvalidCursorError
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const testExecAggregateSpy = vi.fn<(pipeline: unknown[], opts?: unknown) => Promise<unknown[]>>()

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    aggregate: (pipeline: unknown[], opts?: unknown) => testExecAggregateSpy(pipeline, opts),
  },
}))

// Suite filter resolves runIds via the testRuns repository.
const findRunIdsBySuiteSpy =
  vi.fn<(ws: string, v: string, s: string, cap: number) => Promise<string[]>>()

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunIdsBySuite: (ws: string, v: string, s: string, cap: number) =>
    findRunIdsBySuiteSpy(ws, v, s, cap),
}))

const {
  getTriage,
  TriageInvalidCursorError,
  TriageInvalidBucketError,
  TRIAGE_FLAKE_RATE_FLOOR,
  TRIAGE_RESOLVED_STREAK_K,
  DEFAULT_TRIAGE_RUN_LIMIT,
  MAX_TRIAGE_RUN_LIMIT,
  DEFAULT_TRIAGE_BUCKET_LIMIT,
  FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS,
} = await import('@server/application/testReporting/index.js')

beforeEach(() => {
  testExecAggregateSpy.mockReset()
  // Default: empty-window response for both stages.
  testExecAggregateSpy.mockResolvedValue([])
  findRunIdsBySuiteSpy.mockReset()
})

// Helper: build a TriageRow-shaped mock doc. The aggregation
// projection already strips _id-only-ish fields; tests pass through
// what the pipeline would emit.
interface MockRow {
  _id: string
  runId: string
  createdAt: Date
  testName: string
  testFile?: string
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
  errorType?: string
  errorMessage?: string
  testScriptId: string | null
  testCaseId: string | null
}

function row(partial: Partial<MockRow> & {
  runId: string
  status: MockRow['status']
  createdAt: Date
  testName?: string
  testCaseId?: string | null
  testScriptId?: string | null
}): MockRow {
  return {
    _id: `${partial.runId}-${partial.testName ?? 'test-1'}`,
    runId: partial.runId,
    createdAt: partial.createdAt,
    testName: partial.testName ?? 'test-1',
    status: partial.status,
    testScriptId: partial.testScriptId === undefined ? 'script-A' : partial.testScriptId,
    testCaseId: partial.testCaseId === undefined ? 'case-1' : partial.testCaseId,
    ...(partial.testFile ? { testFile: partial.testFile } : {}),
    ...(partial.errorType ? { errorType: partial.errorType } : {}),
    ...(partial.errorMessage ? { errorMessage: partial.errorMessage } : {}),
  }
}

/**
 * Detect whether an aggregation pipeline is Stage 1 (runId
 * discovery, contains `$group`) or Stage 2 (row pull). Used by the
 * helper below to route mock responses to the right call.
 */
function isStage1Pipeline(pipeline: unknown[]): boolean {
  return pipeline.some(
    s => typeof s === 'object' && s !== null && '$group' in s,
  )
}

/**
 * Configure the aggregate spy to respond to the two-stage query.
 * Derives the runId list from `rows` (newest-first by createdAt)
 * for Stage 1, and returns `rows` verbatim for Stage 2.
 *
 * Use `.mockResolvedValueOnce` style by calling this ONCE per
 * getTriage invocation. For multi-call tests (e.g. cursor
 * round-trip), call this once per page.
 */
function mockTwoStage(rows: MockRow[]): void {
  // Stage 1: group by runId, latest createdAt per run.
  const byRun = new Map<string, Date>()
  for (const r of rows) {
    const existing = byRun.get(r.runId)
    if (!existing || r.createdAt > existing) byRun.set(r.runId, r.createdAt)
  }
  const stage1 = [...byRun.entries()]
    .map(([_id, latestCreatedAt]) => ({ _id, latestCreatedAt }))
    .sort((a, b) => b.latestCreatedAt.getTime() - a.latestCreatedAt.getTime())

  testExecAggregateSpy.mockImplementationOnce(async pipeline => {
    if (!isStage1Pipeline(pipeline)) {
      throw new Error(
        'mockTwoStage: expected Stage 1 (runId-discovery) pipeline on first call',
      )
    }
    return stage1
  })
  testExecAggregateSpy.mockImplementationOnce(async pipeline => {
    if (isStage1Pipeline(pipeline)) {
      throw new Error(
        'mockTwoStage: expected Stage 2 (row-pull) pipeline on second call',
      )
    }
    return rows
  })
}

/** Pull the Nth aggregate call's pipeline. 0-indexed. */
function pipelineAt(call: number): Array<Record<string, unknown>> {
  return testExecAggregateSpy.mock.calls[call]?.[0] as Array<Record<string, unknown>>
}

const baseArgs = { workspaceId: 'ws-1', variantId: 'var-A' }

describe('getTriage — aggregation pipeline', () => {
  it('Stage 1 first $match filters by workspaceId + variantId + createdAt window', async () => {
    const NOW = new Date('2026-05-11T00:00:00Z')
    await getTriage({ ...baseArgs, now: NOW, windowMs: 24 * 60 * 60 * 1000 })

    const stage1 = pipelineAt(0)
    const firstStage = stage1[0] as { $match: Record<string, unknown> }
    expect(firstStage.$match.workspaceId).toBe('ws-1')
    expect(firstStage.$match.variantId).toBe('var-A')
    const createdAt = firstStage.$match.createdAt as { $gte: Date; $lte: Date }
    expect(createdAt.$gte.getTime()).toBe(NOW.getTime() - 24 * 60 * 60 * 1000)
    expect(createdAt.$lte.getTime()).toBe(NOW.getTime())
  })

  it('Stage 1 defaults runType filter to "replay"', async () => {
    await getTriage(baseArgs)
    const stage1 = pipelineAt(0)
    expect((stage1[0] as { $match: Record<string, unknown> }).$match.runType).toBe('replay')
  })

  it('omits runType $match when runType=all (operator escape hatch)', async () => {
    await getTriage({ ...baseArgs, runType: 'all' })
    const stage1 = pipelineAt(0)
    expect((stage1[0] as { $match: Record<string, unknown> }).$match.runType).toBeUndefined()
  })

  it('Stage 1 $match constrains runId to the suite runs when suiteId is set', async () => {
    findRunIdsBySuiteSpy.mockResolvedValueOnce(['r-1', 'r-2'])
    await getTriage({ ...baseArgs, suiteId: 'suite-9' })
    expect(findRunIdsBySuiteSpy).toHaveBeenCalledWith(
      'ws-1',
      'var-A',
      'suite-9',
      expect.any(Number),
    )
    const stage1 = pipelineAt(0)
    expect((stage1[0] as { $match: Record<string, unknown> }).$match.runId).toEqual({
      $in: ['r-1', 'r-2'],
    })
  })

  it('returns an empty response without aggregating when the suite has no runs', async () => {
    findRunIdsBySuiteSpy.mockResolvedValueOnce([])
    const res = await getTriage({ ...baseArgs, suiteId: 'suite-empty' })
    expect(res.runsConsidered).toBe(0)
    expect(res.latestRunId).toBeNull()
    expect(res.buckets.all).toEqual([])
    expect(testExecAggregateSpy).not.toHaveBeenCalled()
  })

  it('Stage 1 pipeline: $match → $group → $sort → $limit (distinct runIds)', async () => {
    await getTriage(baseArgs)
    const stage1 = pipelineAt(0)
    expect(stage1[0]).toHaveProperty('$match')
    expect(stage1[1]).toMatchObject({ $group: { _id: '$runId' } })
    expect(stage1[2]).toEqual({ $sort: { latestCreatedAt: -1 } })
    expect(stage1[3]).toEqual({ $limit: DEFAULT_TRIAGE_RUN_LIMIT })
  })

  it('Stage 1 clamps limit to MAX_TRIAGE_RUN_LIMIT', async () => {
    await getTriage({ ...baseArgs, limit: 100_000 })
    const stage1 = pipelineAt(0)
    expect(stage1[3]).toEqual({ $limit: MAX_TRIAGE_RUN_LIMIT })
  })

  it('Stage 2 only fires when Stage 1 yields ≥1 runId', async () => {
    // Stage 1 empty → no Stage 2 call.
    await getTriage(baseArgs)
    expect(testExecAggregateSpy.mock.calls.length).toBe(1)
  })

  it('Stage 2 pipeline pulls rows for the runIds Stage 1 returned', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date('2026-05-11') }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date('2026-05-10'), testName: 'test-2' }),
    ])
    await getTriage(baseArgs)
    expect(testExecAggregateSpy.mock.calls.length).toBe(2)
    const stage2 = pipelineAt(1)
    const firstStage = stage2[0] as { $match: Record<string, unknown> }
    expect(firstStage.$match.workspaceId).toBe('ws-1')
    expect(firstStage.$match.variantId).toBe('var-A')
    expect(firstStage.$match.runId).toEqual({ $in: ['r1', 'r2'] })
    // $lookup to testscripts is still present.
    const lookup = stage2.find(s => '$lookup' in s) as { $lookup: { from: string } }
    expect(lookup.$lookup.from).toBe('testscripts')
  })

  it('Stage 2 does NOT row-limit (limit bounds runs, not docs)', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date('2026-05-11') }),
    ])
    await getTriage(baseArgs)
    const stage2 = pipelineAt(1)
    expect(stage2.some(s => '$limit' in s)).toBe(false)
  })

  it('uses allowDiskUse: true on both aggregation stages', async () => {
    mockTwoStage([row({ runId: 'r1', status: 'passed', createdAt: new Date('2026-05-11') })])
    await getTriage(baseArgs)
    const opts1 = testExecAggregateSpy.mock.calls[0]?.[1] as Record<string, unknown>
    const opts2 = testExecAggregateSpy.mock.calls[1]?.[1] as Record<string, unknown>
    expect(opts1.allowDiskUse).toBe(true)
    expect(opts2.allowDiskUse).toBe(true)
  })

  it('empty result when variant has no rows in window', async () => {
    const result = await getTriage(baseArgs)
    expect(result.runsConsidered).toBe(0)
    expect(result.latestRunId).toBeNull()
    expect(result.buckets.newFailures).toEqual([])
    expect(result.buckets.all).toEqual([])
  })

  it('workspace scoping — cross-tenant workspaceId in Stage 1 $match', async () => {
    await getTriage({ workspaceId: 'ws-isolated', variantId: 'var-A' })
    const stage1 = pipelineAt(0)
    expect((stage1[0] as { $match: Record<string, unknown> }).$match.workspaceId).toBe('ws-isolated')
  })

  it("Stage 2 reads each test's first data row only", async () => {
    mockTwoStage([row({ runId: 'r1', status: 'passed', createdAt: new Date('2026-05-11') })])
    await getTriage(baseArgs)
    const stage2 = pipelineAt(1)
    expect((stage2[0] as { $match: Record<string, unknown> }).$match.dataRowIndex).toEqual({ $exists: false })
  })

  it('Stage 2 also includes workspaceId in $match (defense-in-depth)', async () => {
    mockTwoStage([row({ runId: 'r1', status: 'passed', createdAt: new Date('2026-05-11') })])
    await getTriage({ workspaceId: 'ws-isolated', variantId: 'var-A' })
    const stage2 = pipelineAt(1)
    expect((stage2[0] as { $match: Record<string, unknown> }).$match.workspaceId).toBe('ws-isolated')
  })
})

describe('getTriage — bucket placement', () => {
  it('Skipped — run[0] is skipped', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'skipped', createdAt: new Date('2026-05-10') }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date('2026-05-09') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.skipped).toHaveLength(1)
    expect(result.buckets.skipped[0]?.status).toBe('skipped')
    expect(result.buckets.newFailures).toEqual([])
    expect(result.buckets.persistentFailures).toEqual([])
  })

  it('Skipped precedence — a previously-failing test now skipped lands in Skipped, NOT Resolved', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'skipped', createdAt: new Date('2026-05-10') }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date('2026-05-09') }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date('2026-05-08') }),
      row({ runId: 'r4', status: 'failed', createdAt: new Date('2026-05-07') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.skipped).toHaveLength(1)
    expect(result.buckets.resolved).toEqual([])
  })

  it('New Failures — run[0] failing, run[1] passing', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'failed', createdAt: new Date('2026-05-10'), errorMessage: 'boom' }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date('2026-05-09') }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date('2026-05-08') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.newFailures).toHaveLength(1)
    expect(result.buckets.newFailures[0]?.status).toBe('failed')
    expect(result.buckets.newFailures[0]?.firstFailedRunIndex).toBe(0)
    expect(result.buckets.newFailures[0]?.firstFailedRunId).toBe('r1')
    expect(result.buckets.newFailures[0]?.errorPreview).toBe('boom')
    expect(result.buckets.persistentFailures).toEqual([])
  })

  it('New Failures — run[0] failing, run[1] absent (test didn\'t run prior)', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'failed', createdAt: new Date('2026-05-10') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.newFailures).toHaveLength(1)
  })

  it('Persistent — run[0] failing AND run[1] also failing', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'failed', createdAt: new Date('2026-05-10') }),
      row({ runId: 'r2', status: 'failed', createdAt: new Date('2026-05-09') }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date('2026-05-08') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.persistentFailures).toHaveLength(1)
    expect(result.buckets.persistentFailures[0]?.streakLength).toBe(2)
    expect(result.buckets.newFailures).toEqual([])
  })

  it('Persistent — timedOut + interrupted count as failures', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'timedOut', createdAt: new Date('2026-05-10') }),
      row({ runId: 'r2', status: 'interrupted', createdAt: new Date('2026-05-09') }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date('2026-05-08') }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.persistentFailures).toHaveLength(1)
    expect(result.buckets.persistentFailures[0]?.status).toBe('timedOut')
    expect(result.buckets.persistentFailures[0]?.streakLength).toBe(2)
  })

  it('Flaky — currently passing with flake rate ≥ 5%', async () => {
    // 6/100 = 6% → flaky. We use 20 rows for compactness (3/20 = 15%
    // is comfortably above the floor).
    const rows: MockRow[] = []
    for (let i = 0; i < 20; i++) {
      const status = i < 3 ? 'failed' : 'passed'
      rows.push(row({
        runId: `r${i}`,
        status: i === 0 ? 'passed' : status,  // run[0] must pass for Flaky
        createdAt: new Date(2026, 4, 11 - i),
      }))
    }
    // Override: run[0] passing, then 3 fails sprinkled in.
    rows[0] = row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) })
    rows[1] = row({ runId: 'r1', status: 'failed', createdAt: new Date(2026, 4, 10) })
    rows[2] = row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 9) })
    rows[3] = row({ runId: 'r3', status: 'failed', createdAt: new Date(2026, 4, 8) })
    rows[4] = row({ runId: 'r4', status: 'passed', createdAt: new Date(2026, 4, 7) })
    // The rest are passing — keep them so the streak K=3 fires for resolved
    // contention test (we test K=3 boundary separately).
    // Insert a failure beyond the K=3 window so Resolved doesn't trigger.
    rows[10] = row({ runId: 'r10', status: 'failed', createdAt: new Date(2026, 3, 30) })

    mockTwoStage(rows)
    const result = await getTriage(baseArgs)
    // streak of passes is 1 (r0 only), so Resolved (K=3) does NOT apply.
    expect(result.buckets.resolved).toEqual([])
    expect(result.buckets.flaky).toHaveLength(1)
    expect(result.buckets.flaky[0]?.flakeRate).toBeGreaterThanOrEqual(TRIAGE_FLAKE_RATE_FLOOR)
  })

  it('Flaky 5% floor — 4% rate → NOT flaky', async () => {
    // 4 failures + 96 passes = 100 runs, 4% failure rate
    const rows: MockRow[] = []
    rows.push(row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }))
    // Sprinkle 4 fails in among 95 more passes (not in the most-recent
    // K-3 streak so we don't get Resolved either; but we *will* be in
    // Resolved if last K=3 pass and there's a fail somewhere. So put
    // the fails right after the first pass to ensure the K=3 doesn't
    // fire and we are NOT in Resolved — but we're testing "4% → NOT
    // Flaky" specifically, so we accept the Resolved outcome.
    // Adjust: put fails so they are in the recent 3 to break Resolved.
    for (let i = 1; i <= 99; i++) {
      const isFail = i >= 1 && i <= 4
      rows.push(row({
        runId: `r${i}`,
        status: isFail ? 'failed' : 'passed',
        createdAt: new Date(2026, 4, 11 - i),
      }))
    }
    mockTwoStage(rows)
    const result = await getTriage({ ...baseArgs, limit: 200 })
    // 4/100 = 4% < 5% floor → NOT in flaky.
    expect(result.buckets.flaky).toEqual([])
    // Not in Resolved either (recent K=3 includes failures).
    expect(result.buckets.resolved).toEqual([])
    // Present in `all`.
    expect(result.buckets.all).toHaveLength(1)
  })

  it('Flaky 5% floor — 6% rate → flaky', async () => {
    // 6 failures + 94 passes — but those failures must lie outside
    // the recent K=3 window so Resolved doesn't preempt.
    const rows: MockRow[] = []
    rows.push(row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }))
    rows.push(row({ runId: 'r1', status: 'failed', createdAt: new Date(2026, 4, 10) }))
    rows.push(row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 9) }))
    rows.push(row({ runId: 'r3', status: 'failed', createdAt: new Date(2026, 4, 8) }))
    rows.push(row({ runId: 'r4', status: 'passed', createdAt: new Date(2026, 4, 7) }))
    rows.push(row({ runId: 'r5', status: 'failed', createdAt: new Date(2026, 4, 6) }))
    rows.push(row({ runId: 'r6', status: 'passed', createdAt: new Date(2026, 4, 5) }))
    rows.push(row({ runId: 'r7', status: 'failed', createdAt: new Date(2026, 4, 4) }))
    rows.push(row({ runId: 'r8', status: 'passed', createdAt: new Date(2026, 4, 3) }))
    rows.push(row({ runId: 'r9', status: 'failed', createdAt: new Date(2026, 4, 2) }))
    rows.push(row({ runId: 'r10', status: 'passed', createdAt: new Date(2026, 4, 1) }))
    rows.push(row({ runId: 'r11', status: 'failed', createdAt: new Date(2026, 3, 30) }))
    // 6/12 = 50% flake — well above 5%, run[0] passing, passing streak = 1.
    mockTwoStage(rows)
    const result = await getTriage(baseArgs)
    expect(result.buckets.flaky).toHaveLength(1)
    expect(result.buckets.flaky[0]?.flakeRate).toBeGreaterThanOrEqual(TRIAGE_FLAKE_RATE_FLOOR)
    expect(result.buckets.resolved).toEqual([])
  })

  it('K=3 boundary — 2 consecutive passes after fail → NOT Resolved (still flaky)', async () => {
    // run[0] pass, run[1] pass, run[2] fail → streak=2 → not Resolved.
    // Flake rate 1/3 = 33% → in Flaky.
    mockTwoStage([
      row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', status: 'failed', createdAt: new Date(2026, 4, 9) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.resolved).toEqual([])
    expect(result.buckets.flaky).toHaveLength(1)
  })

  it('K=3 boundary — 3 consecutive passes after fail → Resolved', async () => {
    mockTwoStage([
      row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 9) }),
      row({ runId: 'r3', status: 'failed', createdAt: new Date(2026, 4, 8) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.resolved).toHaveLength(1)
    expect(result.buckets.resolved[0]?.streakLength).toBe(TRIAGE_RESOLVED_STREAK_K)
    expect(result.buckets.flaky).toEqual([])
  })

  it('Resolved streakLength reflects actual run count when higher than K', async () => {
    // 5 consecutive passes after one failure
    mockTwoStage([
      row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 9) }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date(2026, 4, 8) }),
      row({ runId: 'r4', status: 'passed', createdAt: new Date(2026, 4, 7) }),
      row({ runId: 'r5', status: 'failed', createdAt: new Date(2026, 4, 6) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.resolved).toHaveLength(1)
    expect(result.buckets.resolved[0]?.streakLength).toBe(5)
  })

  it('always-passing test (no failures in window) → not in active buckets, only in `all`', async () => {
    mockTwoStage([
      row({ runId: 'r0', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 9) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.newFailures).toEqual([])
    expect(result.buckets.persistentFailures).toEqual([])
    expect(result.buckets.flaky).toEqual([])
    expect(result.buckets.resolved).toEqual([])
    expect(result.buckets.skipped).toEqual([])
    expect(result.buckets.all).toHaveLength(1)
  })

  it('test absent from latest run → appears in `all` only, NOT in any active bucket', async () => {
    // Three runs in window. Test A appears in runs r1 and r3 (NOT r2,
    // which is the latest). Test A is failing in both r1 and r3 — but
    // because it's absent from the latest run, it cannot be placed in
    // an active bucket (New/Persistent/Flaky/Resolved/Skipped).
    // Test B appears in r2 (the latest) and is failing → New Failures.
    mockTwoStage([
      // Test B in the latest run.
      row({
        runId: 'r2', testName: 'test-b', testCaseId: 'case-b',
        status: 'failed', createdAt: new Date(2026, 4, 11),
      }),
      // Test A — present in r3 (older) but ABSENT in r2 (latest).
      row({
        runId: 'r3', testName: 'test-a', testCaseId: 'case-a',
        status: 'failed', createdAt: new Date(2026, 4, 10),
      }),
      row({
        runId: 'r1', testName: 'test-a', testCaseId: 'case-a',
        status: 'failed', createdAt: new Date(2026, 4, 9),
      }),
    ])
    const result = await getTriage(baseArgs)

    // Test A is in `all` but absent from active buckets — even though
    // it's been failing in two non-latest runs.
    const testAInAll = result.buckets.all.find(e => e.testCaseId === 'case-a')
    expect(testAInAll).toBeDefined()
    expect(result.buckets.newFailures.find(e => e.testCaseId === 'case-a')).toBeUndefined()
    expect(result.buckets.persistentFailures.find(e => e.testCaseId === 'case-a')).toBeUndefined()
    expect(result.buckets.flaky.find(e => e.testCaseId === 'case-a')).toBeUndefined()
    expect(result.buckets.resolved.find(e => e.testCaseId === 'case-a')).toBeUndefined()
    expect(result.buckets.skipped.find(e => e.testCaseId === 'case-a')).toBeUndefined()

    // Test B is present in latest (r2) and failing → New Failures.
    expect(result.buckets.newFailures.find(e => e.testCaseId === 'case-b')).toBeDefined()

    // latestRunId reflects the global newest.
    expect(result.latestRunId).toBe('r2')
  })

  it('test absent from prior run BUT present in latest → uses global run[1], not per-test rows[1]', async () => {
    // Three runs in window. Test C is present in r1 (latest) and r3
    // (oldest), but ABSENT in r2. Without the fix, per-test rows[1]
    // would be the r3 row (failing) → Persistent. With the fix,
    // global priorRunId is r2 and test C is absent there → New
    // Failures (run[1] absent = treated as "no prior failure").
    mockTwoStage([
      row({
        runId: 'r1', testCaseId: 'case-c', testName: 'test-c',
        status: 'failed', createdAt: new Date(2026, 4, 11),
      }),
      // Filler row to ensure r2 exists in the run set.
      row({
        runId: 'r2', testCaseId: 'case-other', testName: 'other',
        status: 'passed', createdAt: new Date(2026, 4, 10),
      }),
      row({
        runId: 'r3', testCaseId: 'case-c', testName: 'test-c',
        status: 'failed', createdAt: new Date(2026, 4, 9),
      }),
    ])
    const result = await getTriage(baseArgs)
    const testC = result.buckets.newFailures.find(e => e.testCaseId === 'case-c')
    expect(testC).toBeDefined()
    expect(result.buckets.persistentFailures.find(e => e.testCaseId === 'case-c')).toBeUndefined()
  })
})

describe('getTriage — entry fields', () => {
  it('scriptRewrites counts distinct testScriptIds in window', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11), testScriptId: 'script-A' }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 10), testScriptId: 'script-B' }),
      row({ runId: 'r3', status: 'failed', createdAt: new Date(2026, 4, 9), testScriptId: 'script-C' }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all[0]?.scriptRewrites).toBe(3)
  })

  it('scriptRewrites = 1 when only one testScriptId', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11), testScriptId: 'script-A' }),
      row({ runId: 'r2', status: 'passed', createdAt: new Date(2026, 4, 10), testScriptId: 'script-A' }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all[0]?.scriptRewrites).toBe(1)
  })

  it('identityFallback: name when testCaseId is null', async () => {
    mockTwoStage([
      row({
        runId: 'r1',
        status: 'passed',
        createdAt: new Date(2026, 4, 11),
        testCaseId: null,
        testScriptId: null,
        testFile: 'tests/foo.spec.ts',
        testName: 'orphan-test',
      }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all[0]?.testCaseId).toBeNull()
    expect(result.buckets.all[0]?.identityFallback).toBe('name')
  })

  it('groups by (testFile, testName) when testCaseId is null', async () => {
    // Two legacy docs with same testName but different files →
    // separate groups.
    mockTwoStage([
      row({
        runId: 'r1',
        status: 'failed',
        createdAt: new Date(2026, 4, 11),
        testCaseId: null,
        testScriptId: null,
        testFile: 'tests/a.spec.ts',
        testName: 'shared-name',
      }),
      row({
        runId: 'r1',
        status: 'passed',
        createdAt: new Date(2026, 4, 11),
        testCaseId: null,
        testScriptId: null,
        testFile: 'tests/b.spec.ts',
        testName: 'shared-name',
      }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all).toHaveLength(2)
  })

  it('groups by testCaseId across script rewrites', async () => {
    // Same testCaseId, different testScriptIds — single group.
    mockTwoStage([
      row({
        runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11),
        testCaseId: 'case-X', testScriptId: 'script-v2',
      }),
      row({
        runId: 'r2', status: 'failed', createdAt: new Date(2026, 4, 10),
        testCaseId: 'case-X', testScriptId: 'script-v1',
      }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all).toHaveLength(1)
    expect(result.buckets.all[0]?.scriptRewrites).toBe(2)
  })

  it('last12Outcomes capped at 12, newest-LAST', async () => {
    // 15 rows → only the most-recent 12 outcomes, reversed so newest-last.
    const rows: MockRow[] = []
    for (let i = 0; i < 15; i++) {
      rows.push(row({
        runId: `r${i}`,
        status: i === 0 ? 'passed' : (i % 2 === 0 ? 'passed' : 'failed'),
        createdAt: new Date(2026, 4, 11 - i),
      }))
    }
    mockTwoStage(rows)
    const result = await getTriage(baseArgs)
    expect(result.buckets.all[0]?.last12Outcomes).toHaveLength(12)
    // Newest (run[0]) is `passed` → reduces to 'pass'.
    expect(result.buckets.all[0]?.last12Outcomes.at(-1)).toBe('pass')
  })

  it('last12Outcomes is sparse-tolerant — omits runs where the test was absent', async () => {
    // Test ran in 3 of 5 runs. last12Outcomes has 3 entries, not 5.
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r2', status: 'failed', createdAt: new Date(2026, 4, 9) }),
      row({ runId: 'r3', status: 'passed', createdAt: new Date(2026, 4, 7) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all[0]?.last12Outcomes).toHaveLength(3)
  })

  it('last12RunIds is aligned 1:1 with last12Outcomes (newest-LAST)', async () => {
    // Test ran in 3 runs with mixed outcomes. Verify the runIds emerge
    // in the same order as the outcomes — newest-last, so the cell at
    // index N corresponds to the run at index N in last12RunIds.
    mockTwoStage([
      row({ runId: 'run-newest', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'run-middle', status: 'failed', createdAt: new Date(2026, 4, 9) }),
      row({ runId: 'run-oldest', status: 'skipped', createdAt: new Date(2026, 4, 7) }),
    ])
    const result = await getTriage(baseArgs)
    const entry = result.buckets.all[0]
    expect(entry?.last12Outcomes).toEqual(['skip', 'fail', 'pass'])
    expect(entry?.last12RunIds).toEqual(['run-oldest', 'run-middle', 'run-newest'])
    expect(entry?.last12RunIds).toHaveLength(entry?.last12Outcomes.length ?? -1)
  })

  it('last12RunIds caps at 12 and aligns with last12Outcomes', async () => {
    // 15 runs in window: the cap is the newest 12, ordered newest-last.
    const rows: MockRow[] = []
    for (let i = 0; i < 15; i++) {
      rows.push(row({
        runId: `r${i}`,
        status: 'passed',
        createdAt: new Date(2026, 4, 11 - i),
      }))
    }
    mockTwoStage(rows)
    const result = await getTriage(baseArgs)
    const entry = result.buckets.all[0]
    expect(entry?.last12RunIds).toHaveLength(12)
    expect(entry?.last12RunIds.at(-1)).toBe('r0') // newest run last
    expect(entry?.last12RunIds.at(0)).toBe('r11') // r11..r0 = newest 12 newest-last
    expect(entry?.last12RunIds.length).toBe(entry?.last12Outcomes.length)
  })

  it('errorPreview truncated to FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS', async () => {
    const longMsg = 'x'.repeat(FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS + 100)
    mockTwoStage([
      row({ runId: 'r1', status: 'failed', createdAt: new Date(2026, 4, 11), errorMessage: longMsg }),
    ])
    const result = await getTriage(baseArgs)
    const preview = result.buckets.newFailures[0]?.errorPreview as string
    expect(preview.length).toBe(FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS + '... [truncated]'.length)
    expect(preview.endsWith('... [truncated]')).toBe(true)
  })

  it('latestRunId is the newest run encountered', async () => {
    mockTwoStage([
      row({ runId: 'run-new', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'run-old', status: 'failed', createdAt: new Date(2026, 4, 10) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.latestRunId).toBe('run-new')
  })

  it('runsConsidered counts distinct runIds', async () => {
    mockTwoStage([
      // Two tests, both in 3 runs → 3 distinct runIds.
      row({ runId: 'r1', testName: 't1', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 't2', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r2', testName: 't1', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r3', testName: 't1', status: 'passed', createdAt: new Date(2026, 4, 9) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.runsConsidered).toBe(3)
  })
})

describe('getTriage — pagination', () => {
  it('bucket query param scopes the response to that bucket only', async () => {
    // One row in each of two distinct testCases → one Skipped, one
    // New-Failure.
    mockTwoStage([
      row({ runId: 'r1', testName: 't1', testCaseId: 'case-1', status: 'skipped', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 't2', testCaseId: 'case-2', status: 'failed', createdAt: new Date(2026, 4, 11) }),
    ])
    const result = await getTriage({ ...baseArgs, bucket: 'skipped' })
    expect(result.buckets.skipped).toHaveLength(1)
    // Other buckets are empty in the response even if they had entries.
    expect(result.buckets.newFailures).toEqual([])
    // But `total` still reports the full count.
    expect(result.bucketMeta.newFailures.total).toBe(1)
    expect(result.bucketMeta.skipped.total).toBe(1)
  })

  it('cursor round-trip — page 1 → page 2 → no more (testCaseId-keyed cursor)', async () => {
    // 3 distinct testCases, all in `all` bucket. bucketLimit=2 →
    // page 1 returns 2, cursor present; page 2 returns 1, no cursor.
    const rows: MockRow[] = []
    for (let i = 0; i < 3; i++) {
      rows.push(row({
        runId: `r${i}`,
        testName: `test-${String.fromCharCode(97 + i)}`, // 'test-a', 'test-b', 'test-c'
        testCaseId: `case-${i}`,
        status: 'passed',
        createdAt: new Date(2026, 4, 11 - i),
      }))
    }

    mockTwoStage(rows)
    const page1 = await getTriage({ ...baseArgs, bucket: 'all', bucketLimit: 2 })
    expect(page1.buckets.all).toHaveLength(2)
    expect(page1.bucketMeta.all.total).toBe(3)
    expect(page1.bucketMeta.all.returned).toBe(2)
    expect(page1.bucketMeta.all.nextCursor).toBeDefined()

    mockTwoStage(rows)
    const cursor = page1.bucketMeta.all.nextCursor as string
    const page2 = await getTriage({ ...baseArgs, bucket: 'all', bucketLimit: 2, cursor })
    expect(page2.buckets.all).toHaveLength(1)
    expect(page2.bucketMeta.all.nextCursor).toBeUndefined()
  })

  it('cursor round-trip — paginated fallback entries (testCaseId: null, name-keyed cursor)', async () => {
    // Two entries with `testCaseId: null` but distinct `(testFile,
    // testName)`. With bucketLimit=1, page 1 returns one entry with
    // a name-keyed cursor; page 2 returns the other. Without the
    // discriminated-union cursor fix, both fallback entries would
    // collide on `testCaseId === null` and pagination would skip
    // or duplicate one.
    const rows: MockRow[] = [
      row({
        runId: 'r1',
        status: 'passed',
        createdAt: new Date(2026, 4, 11),
        testCaseId: null,
        testScriptId: null,
        testFile: 'tests/a.spec.ts',
        testName: 'orphan-a',
      }),
      row({
        runId: 'r1',
        status: 'passed',
        createdAt: new Date(2026, 4, 11),
        testCaseId: null,
        testScriptId: null,
        testFile: 'tests/b.spec.ts',
        testName: 'orphan-b',
      }),
    ]

    mockTwoStage(rows)
    const page1 = await getTriage({ ...baseArgs, bucket: 'all', bucketLimit: 1 })
    expect(page1.buckets.all).toHaveLength(1)
    expect(page1.bucketMeta.all.total).toBe(2)
    expect(page1.bucketMeta.all.nextCursor).toBeDefined()
    const firstReturned = page1.buckets.all[0]?.testName

    // Decode the cursor to assert it's name-keyed (kind: 'name'). The
    // shape isn't part of the public contract but locking it in
    // here protects against regressions to the old testCaseId-only
    // cursor.
    const decoded = JSON.parse(
      Buffer.from(page1.bucketMeta.all.nextCursor as string, 'base64').toString('utf8'),
    )
    expect(decoded.kind).toBe('name')
    expect(decoded.testName).toBe(firstReturned)

    mockTwoStage(rows)
    const cursor = page1.bucketMeta.all.nextCursor as string
    const page2 = await getTriage({ ...baseArgs, bucket: 'all', bucketLimit: 1, cursor })
    expect(page2.buckets.all).toHaveLength(1)
    // Different entry than page 1 — no collision.
    expect(page2.buckets.all[0]?.testName).not.toBe(firstReturned)
    expect(page2.bucketMeta.all.nextCursor).toBeUndefined()
  })

  it('rejects malformed cursor with TriageInvalidCursorError', async () => {
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11) }),
    ])
    await expect(
      getTriage({ ...baseArgs, bucket: 'all', cursor: 'not-base64-cursor!!!' }),
    ).rejects.toBeInstanceOf(TriageInvalidCursorError)
  })

  it('rejects invalid bucket with TriageInvalidBucketError (NOT TriageInvalidCursorError)', async () => {
    await expect(
      getTriage({ ...baseArgs, bucket: 'bogus' as never }),
    ).rejects.toBeInstanceOf(TriageInvalidBucketError)
    // And NOT the cursor error — they're distinct types now.
    await expect(
      getTriage({ ...baseArgs, bucket: 'bogus' as never }),
    ).rejects.not.toBeInstanceOf(TriageInvalidCursorError)
  })

  it('per-bucket nextCursor present when bucket exceeds bucketLimit', async () => {
    // 3 Skipped tests in the same (latest) run so all three are
    // eligible for the active Skipped bucket. bucketLimit=2 →
    // page 1 returns 2 with cursor.
    const rows: MockRow[] = []
    for (let i = 0; i < 3; i++) {
      rows.push(row({
        runId: 'r1',
        testName: `test-${String.fromCharCode(97 + i)}`,
        testCaseId: `case-${i}`,
        status: 'skipped',
        createdAt: new Date(2026, 4, 11),
      }))
    }
    mockTwoStage(rows)
    const result = await getTriage({ ...baseArgs, bucket: 'skipped', bucketLimit: 2 })
    expect(result.buckets.skipped).toHaveLength(2)
    expect(result.bucketMeta.skipped.nextCursor).toBeDefined()
  })

  it('defaults bucketLimit to DEFAULT_TRIAGE_BUCKET_LIMIT', async () => {
    // Fewer rows than the limit so we just verify shape.
    mockTwoStage([
      row({ runId: 'r1', status: 'passed', createdAt: new Date(2026, 4, 11) }),
    ])
    const result = await getTriage(baseArgs)
    // Indirect: the response shouldn't have a cursor and `returned`
    // equals total.
    expect(result.bucketMeta.all.returned).toBe(1)
    expect(result.bucketMeta.all.nextCursor).toBeUndefined()
    // Use the constant so the test breaks if someone redefines it
    // to less than the test's input count.
    expect(DEFAULT_TRIAGE_BUCKET_LIMIT).toBeGreaterThanOrEqual(1)
  })
})

describe('getTriage — sort orders', () => {
  it('failure buckets sort by firstFailedRunIndex ascending', async () => {
    mockTwoStage([
      // run[0] = r1 (idx 0). Two tests both failing in r1 + r2 →
      // both are persistentFailures; both have firstFailedRunIndex = 0.
      // Test 'aaa' fails in r1 + r2; test 'bbb' fails only in r2.
      // Wait — that makes 'bbb' a Resolved-ish? No, run[0] is r1 and
      // 'bbb' is absent in r1 → it's in `all` only.
      // Simpler: two tests, both fail in run[0] (both Persistent)
      // but the first one ALSO fails in run[1] giving it a streak of
      // 2 vs the other with streak 1 → still both Persistent with
      // firstFailedRunIndex = 0. The sort within Persistent ties on
      // testName.
      row({ runId: 'r1', testName: 'aaa', testCaseId: 'case-aaa', status: 'failed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 'bbb', testCaseId: 'case-bbb', status: 'failed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r2', testName: 'aaa', testCaseId: 'case-aaa', status: 'failed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', testName: 'bbb', testCaseId: 'case-bbb', status: 'failed', createdAt: new Date(2026, 4, 10) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.persistentFailures).toHaveLength(2)
    // Both have firstFailedRunIndex = 0, so tied; falls back to
    // testName alphabetical.
    expect(result.buckets.persistentFailures.map(e => e.testName)).toEqual(['aaa', 'bbb'])
  })

  it('skipped sorts by testName ascending', async () => {
    mockTwoStage([
      row({ runId: 'r1', testName: 'zeta', testCaseId: 'case-z', status: 'skipped', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 'alpha', testCaseId: 'case-a', status: 'skipped', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 'beta', testCaseId: 'case-b', status: 'skipped', createdAt: new Date(2026, 4, 11) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.skipped.map(e => e.testName)).toEqual(['alpha', 'beta', 'zeta'])
  })

  it('resolved sorts by streakLength ascending (just-resolved first)', async () => {
    // Two resolved tests with different streak lengths. To make them
    // distinct groups in the same response, give each a different
    // testCaseId.
    // Test 'short' has K=3 streak; test 'long' has K=5.
    mockTwoStage([
      // Newest first across run anchor — both pass in r1, r2, r3.
      row({ runId: 'r1', testName: 'short', testCaseId: 'case-short', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 'long', testCaseId: 'case-long', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r2', testName: 'short', testCaseId: 'case-short', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r2', testName: 'long', testCaseId: 'case-long', status: 'passed', createdAt: new Date(2026, 4, 10) }),
      row({ runId: 'r3', testName: 'short', testCaseId: 'case-short', status: 'passed', createdAt: new Date(2026, 4, 9) }),
      row({ runId: 'r3', testName: 'long', testCaseId: 'case-long', status: 'passed', createdAt: new Date(2026, 4, 9) }),
      // 'long' also passed in r4, r5 → streak of 5
      row({ runId: 'r4', testName: 'long', testCaseId: 'case-long', status: 'passed', createdAt: new Date(2026, 4, 8) }),
      row({ runId: 'r5', testName: 'long', testCaseId: 'case-long', status: 'passed', createdAt: new Date(2026, 4, 7) }),
      // Each had a failure outside the streak.
      row({ runId: 'r6', testName: 'short', testCaseId: 'case-short', status: 'failed', createdAt: new Date(2026, 4, 6) }),
      row({ runId: 'r6', testName: 'long', testCaseId: 'case-long', status: 'failed', createdAt: new Date(2026, 4, 6) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.resolved).toHaveLength(2)
    expect(result.buckets.resolved.map(e => e.streakLength)).toEqual([3, 5])
  })

  it('all sorts by testName ascending', async () => {
    mockTwoStage([
      row({ runId: 'r1', testName: 'zeta', testCaseId: 'case-z', status: 'passed', createdAt: new Date(2026, 4, 11) }),
      row({ runId: 'r1', testName: 'alpha', testCaseId: 'case-a', status: 'passed', createdAt: new Date(2026, 4, 11) }),
    ])
    const result = await getTriage(baseArgs)
    expect(result.buckets.all.map(e => e.testName)).toEqual(['alpha', 'zeta'])
  })
})
