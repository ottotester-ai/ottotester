/**
 * Tests for the comparison engine.
 *
 * Mocks the two `runRepository` finders (bucket run resolution) and
 * `TestExecution.aggregate` (the row pull). Tests feed run sets +
 * execution rows and assert:
 *   - the six-class diff (regressions / fixes / stablePass / stableFail
 *     / added / removed)
 *   - last-run-wins status per testScriptId within a bucket
 *   - `flakeObserved` when a test both passes and fails in a bucket
 *   - the per-class row cap with an exact `counts`
 *   - the empty-bucket typed error
 *   - the row-pull `$match` (replay-only, non-null testScriptId,
 *     no fixtures)
 *   - the suite filter threading through to the finders
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const aggregateSpy = vi.fn<(pipeline: unknown[], opts?: unknown) => Promise<unknown[]>>()
const releaseFinderSpy = vi.fn<(opts: unknown) => Promise<unknown>>()
const dateFinderSpy = vi.fn<(opts: unknown) => Promise<unknown>>()

vi.mock('@server/db/models/TestExecution.js', () => ({
  TestExecution: {
    aggregate: (pipeline: unknown[], opts?: unknown) => aggregateSpy(pipeline, opts),
  },
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findRunsByReleaseTag: (opts: unknown) => releaseFinderSpy(opts),
  findRunsByDateWindow: (opts: unknown) => dateFinderSpy(opts),
}))

const {
  getComparison,
  ComparisonEmptyBucketError,
  COMPARISON_RUN_CAP,
  MAX_COMPARISON_ROWS_PER_CLASS,
} = await import('@server/application/testReporting/index.js')

// ── Fixtures ────────────────────────────────────────────────────────

const BASE = { workspaceId: 'ws-1', variantId: 'var-1' } as const

interface MockRun { runId: string; startedAt: Date }
interface MockBucket { runs: MockRun[]; capped: boolean }

/** Build a bucket run set. `runIds` are newest-first; `startedAt` is
 * strictly decreasing so the run ordering is unambiguous. */
function bucket(runIds: string[], capped = false): MockBucket {
  const base = Date.UTC(2026, 0, 1)
  return {
    runs: runIds.map((runId, i) => ({
      runId,
      startedAt: new Date(base + (runIds.length - i) * 3_600_000),
    })),
    capped,
  }
}

type MockStatus = 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted'
interface MockRow {
  runId: string
  testScriptId: string
  testName: string
  status: MockStatus
}

function execRow(
  runId: string,
  testScriptId: string,
  status: MockStatus,
  testName?: string,
): MockRow {
  return { runId, testScriptId, testName: testName ?? `name-${testScriptId}`, status }
}

/** Route the release finder by the `release` value it's called with. */
function mockReleaseBuckets(map: Record<string, MockBucket>): void {
  releaseFinderSpy.mockImplementation((opts: unknown) => {
    const release = (opts as { release: string }).release
    return Promise.resolve(map[release] ?? bucket([]))
  })
}

beforeEach(() => {
  aggregateSpy.mockReset()
  releaseFinderSpy.mockReset()
  dateFinderSpy.mockReset()
  aggregateSpy.mockResolvedValue([])
})

// ── Tests ───────────────────────────────────────────────────────────

describe('getComparison', () => {
  it('classifies tests into the six diff classes (release axis)', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-reg', 'passed'), // regression: pass → fail
      execRow('rB', 's-reg', 'failed'),
      execRow('rA', 's-fix', 'failed'), // fix: fail → pass
      execRow('rB', 's-fix', 'passed'),
      execRow('rA', 's-sp', 'passed'), // stablePass
      execRow('rB', 's-sp', 'passed'),
      execRow('rA', 's-sf', 'timedOut'), // stableFail
      execRow('rB', 's-sf', 'failed'),
      execRow('rA', 's-rem', 'passed'), // removed: A only
      execRow('rB', 's-add', 'failed'), // added: B only
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.counts).toEqual({
      regressions: 1,
      fixes: 1,
      stablePass: 1,
      stableFail: 1,
      added: 1,
      removed: 1,
    })
    expect(res.rows.regressions[0]).toMatchObject({
      testScriptId: 's-reg',
      aStatus: 'passed',
      bStatus: 'failed',
    })
    expect(res.rows.added[0]?.aStatus).toBeNull()
    expect(res.rows.removed[0]?.bStatus).toBeNull()
    expect(res.axis).toBe('release')
    expect(res.a.release).toBe('v1')
    expect(res.b.release).toBe('v2')
  })

  it('takes the newest run per bucket (last-run-wins)', async () => {
    // Bucket B has two runs; rB1 is newest (index 0).
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB1', 'rB2']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB2', 's-1', 'passed'), // older run — passing
      execRow('rB1', 's-1', 'failed'), // newest run — failing → wins
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.counts.regressions).toBe(1)
    expect(res.rows.regressions[0]?.bStatus).toBe('failed')
  })

  it('flags flakeObserved when a test both passes and fails in a bucket', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB1', 'rB2']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB1', 's-1', 'passed'), // newest B — passes (wins)
      execRow('rB2', 's-1', 'failed'), // older B — fails → flake
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    // last-run-wins B = passed → stablePass, but flakeB is set.
    expect(res.counts.stablePass).toBe(1)
    expect(res.rows.stablePass[0]?.flakeB).toBe(true)
    expect(res.rows.stablePass[0]?.flakeA).toBe(false)
  })

  it('treats skipped as not-failing (skip in A, fail in B → regression)', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'skipped'),
      execRow('rB', 's-1', 'failed'),
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.counts.regressions).toBe(1)
  })

  it('displays the latest (bucket B) testName for a renamed test', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed', 'old name'),
      execRow('rB', 's-1', 'passed', 'new name'),
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.rows.stablePass[0]?.testName).toBe('new name')
  })

  it('throws ComparisonEmptyBucketError (bucket a) when A has no runs', async () => {
    mockReleaseBuckets({ v2: bucket(['rB']) }) // v1 → empty

    await expect(
      getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' }),
    ).rejects.toMatchObject({ code: 'COMPARISON_EMPTY_BUCKET', bucket: 'a' })
  })

  it('throws ComparisonEmptyBucketError (bucket b) when B has no runs', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']) }) // v2 → empty

    await expect(
      getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' }),
    ).rejects.toBeInstanceOf(ComparisonEmptyBucketError)
  })

  it('surfaces capped + limit in bucket metadata', async () => {
    mockReleaseBuckets({ v1: bucket(['rA'], true), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB', 's-1', 'passed'),
    ])

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.a.capped).toBe(true)
    expect(res.a.limit).toBe(COMPARISON_RUN_CAP)
    expect(res.b.capped).toBe(false)
    expect(res.a.runCount).toBe(1)
    expect(res.a.testCount).toBe(1)
  })

  it('caps rows per class but reports the exact count', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    const rows: MockRow[] = []
    const total = MAX_COMPARISON_ROWS_PER_CLASS + 25
    for (let i = 0; i < total; i++) {
      const id = `s-${String(i).padStart(4, '0')}`
      rows.push(execRow('rA', id, 'passed'))
      rows.push(execRow('rB', id, 'passed'))
    }
    aggregateSpy.mockResolvedValue(rows)

    const res = await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    expect(res.counts.stablePass).toBe(total)
    expect(res.rows.stablePass).toHaveLength(MAX_COMPARISON_ROWS_PER_CLASS)
  })

  it('filters the row pull to replay runs, string testScriptId, no fixtures', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB', 's-1', 'passed'),
    ])

    await getComparison({ ...BASE, axis: 'release', a: 'v1', b: 'v2' })

    const pipeline = aggregateSpy.mock.calls[0]?.[0] as Array<{ $match: Record<string, unknown> }>
    const match = pipeline[0]?.$match as Record<string, unknown>
    expect(match.workspaceId).toBe('ws-1')
    expect(match.variantId).toBe('var-1')
    expect(match.runType).toBe('replay')
    expect(match.testScriptId).toEqual({ $type: 'string' })
    // Release against release, so each test's first data row only.
    expect(match.dataRowIndex).toEqual({ $exists: false })
    expect((match.runId as { $in: string[] }).$in).toEqual(
      expect.arrayContaining(['rA', 'rB']),
    )
  })

  it('passes the suite filter through to the run finders', async () => {
    mockReleaseBuckets({ v1: bucket(['rA']), v2: bucket(['rB']) })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB', 's-1', 'passed'),
    ])

    const res = await getComparison({
      ...BASE,
      axis: 'release',
      a: 'v1',
      b: 'v2',
      suiteId: 'suite-9',
    })

    expect(res.suiteId).toBe('suite-9')
    expect(releaseFinderSpy).toHaveBeenCalledWith(
      expect.objectContaining({ suiteId: 'suite-9', cap: COMPARISON_RUN_CAP }),
    )
  })

  it('uses the date finder and echoes the window for the date axis', async () => {
    dateFinderSpy.mockImplementation((opts: unknown) => {
      const from = (opts as { from: Date }).from
      const isA = from.getTime() === Date.UTC(2026, 0, 1)
      return Promise.resolve(isA ? bucket(['rA']) : bucket(['rB']))
    })
    aggregateSpy.mockResolvedValue([
      execRow('rA', 's-1', 'passed'),
      execRow('rB', 's-1', 'failed'),
    ])

    const res = await getComparison({
      ...BASE,
      axis: 'date',
      a: { from: new Date(Date.UTC(2026, 0, 1)), to: new Date(Date.UTC(2026, 0, 31)) },
      b: { from: new Date(Date.UTC(2026, 1, 1)), to: new Date(Date.UTC(2026, 1, 28)) },
    })

    expect(dateFinderSpy).toHaveBeenCalledTimes(2)
    expect(res.counts.regressions).toBe(1)
    expect(res.a.windowFrom).toBe(new Date(Date.UTC(2026, 0, 1)).toISOString())
    expect(res.a.release).toBeUndefined()
    expect(res.suiteId).toBeNull()
  })
})
