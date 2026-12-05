/**
 * `getAgentMemoryCharts` unit tests.
 *
 * The aggregator joins three reads: the hint-row summary (counted in the
 * database by `summarizeShownHints`), the run outcomes for the window,
 * and the hydrated hints. Tests stub each read so the math is exercised
 * in isolation:
 *
 *   - meanTqiWhenShown / meanTqiBaseline partition the run universe
 *     by whether the hint was shown.
 *   - Runs with no hint rows still count in the baseline.
 *   - baselineKind reflects whether a baseline universe existed.
 *   - The empty case short-circuits cleanly.
 *   - Both reads cover the whole window: no row or run cap is passed.
 *
 * What counts as "shown" (injected only) and the counting itself happen
 * in Mongo, so they are covered by the real-database test beside the
 * hint retrieval repository.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { IHint } from '@server/db/models/Hint.js'
import type { RunOutcome, ShownHintsSummary } from '@server/infrastructure/bi/index.js'

const { metricsRepoMock, retrievalRepoMock, hydrateMock } = vi.hoisted(() => ({
  metricsRepoMock: {
    findRunMetrics: vi.fn(),
    findRunOutcomes: vi.fn(),
  },
  retrievalRepoMock: {
    record: vi.fn(),
    findForRun: vi.fn(),
    findForFilter: vi.fn(),
    summarizeShownHints: vi.fn(),
  },
  hydrateMock: vi.fn(),
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => metricsRepoMock,
    getHintRetrievalRepository: () => retrievalRepoMock,
  }
})

vi.mock('@server/domain/hints/retrieval/fetchHints.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/fetchHints.js')>(
    '@server/domain/hints/retrieval/fetchHints.js',
  )
  return {
    ...actual,
    hydrateHintsById: hydrateMock,
  }
})

import { getAgentMemoryCharts } from '../dashboardService.js'

function run(runId: string, tqiMean: number | null, testsPassed: number, testCaseCount: number): RunOutcome {
  return { runId, tqiMean, testsPassed, testCaseCount }
}

/** A summary whose row count and run list follow from the notes given,
 * plus any `extraRuns` that had hint rows but injected none of them. */
function summary(
  hints: Array<{ hintId: string; shownCount: number; runIds: string[] }>,
  extra: { rowCount?: number; extraRuns?: string[] } = {},
): ShownHintsSummary {
  const runIds = [...new Set([...hints.flatMap(h => h.runIds), ...(extra.extraRuns ?? [])])]
  const rowCount = extra.rowCount ?? Math.max(1, hints.reduce((n, h) => n + h.shownCount, 0))
  return { rowCount, runIds, hints }
}

function hintStub(id: string): IHint {
  return {
    _id: id,
    category: 'selector',
    element: 'button',
    pattern: `pattern for ${id}`,
  } as unknown as IHint
}

beforeEach(() => {
  metricsRepoMock.findRunMetrics.mockReset()
  metricsRepoMock.findRunOutcomes.mockReset()
  retrievalRepoMock.summarizeShownHints.mockReset()
  hydrateMock.mockReset()
})

describe('getAgentMemoryCharts', () => {
  it('returns empty payload when no retrieval rows in window', async () => {
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce({ rowCount: 0, runIds: [], hints: [] })
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([])
    hydrateMock.mockResolvedValueOnce([])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    expect(out.retrievalCount).toBe(0)
    expect(out.retrievalRunCount).toBe(0)
    expect(out.hints).toEqual([])
    expect(out.baselineKind).toBe('none')
  })

  it('reports the row and run counts from the whole-window summary', async () => {
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(
      summary([{ hintId: 'X', shownCount: 4, runIds: ['run-A'] }], { rowCount: 6000, extraRuns: ['run-B', 'run-C'] }),
    )
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([run('run-A', 80, 5, 5)])
    hydrateMock.mockResolvedValueOnce([hintStub('X')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    expect(out.retrievalCount).toBe(6000)
    expect(out.retrievalRunCount).toBe(3)
  })

  it('computes meanTqiWhenShown vs heuristic baseline', async () => {
    // Hint X shown in runs A and B (TQI 80, 70), absent in C (TQI 50).
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(summary([
      { hintId: 'X', shownCount: 2, runIds: ['run-A', 'run-B'] },
      { hintId: 'Y', shownCount: 2, runIds: ['run-B', 'run-C'] },
    ]))
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([
      run('run-A', 80, 5, 5),
      run('run-B', 70, 4, 5),
      run('run-C', 50, 2, 5),
    ])
    hydrateMock.mockResolvedValueOnce([hintStub('X'), hintStub('Y')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    const x = out.hints.find(h => h.hintId === 'X')!
    expect(x.shownCount).toBe(2)
    expect(x.shownRunCount).toBe(2)
    expect(x.meanTqiWhenShown).toBe(75) // (80+70)/2
    expect(x.meanTqiBaseline).toBe(50) // just run-C
    expect(x.passRateWhenShown).toBeCloseTo(0.9) // (1.0 + 0.8) / 2
    expect(x.passRateBaseline).toBeCloseTo(0.4) // run-C pass rate
    expect(out.baselineKind).toBe('heuristic')
  })

  it('counts runs with no hint rows in the baseline', async () => {
    // Run-D never retrieved hints, so it has no hint rows at all. It is
    // still a comparable run in the workspace, so it belongs in X's
    // baseline next to run-C.
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(
      summary([{ hintId: 'X', shownCount: 1, runIds: ['run-A'] }], { extraRuns: ['run-C'] }),
    )
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([
      run('run-A', 90, 5, 5),
      run('run-C', 60, 3, 5),
      run('run-D', 40, 1, 5),
    ])
    hydrateMock.mockResolvedValueOnce([hintStub('X')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    const x = out.hints.find(h => h.hintId === 'X')!
    expect(x.meanTqiBaseline).toBe(50) // (60 + 40) / 2
    expect(x.passRateBaseline).toBeCloseTo(0.4) // (0.6 + 0.2) / 2
  })

  it('returns null TQI/pass when no runs have the metric', async () => {
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(
      summary([{ hintId: 'X', shownCount: 1, runIds: ['run-A'] }]),
    )
    // tqi null, no tests → both metrics null
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([run('run-A', null, 0, 0)])
    hydrateMock.mockResolvedValueOnce([hintStub('X')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    const x = out.hints.find(h => h.hintId === 'X')!
    expect(x.meanTqiWhenShown).toBeNull()
    expect(x.meanTqiBaseline).toBeNull()
    expect(x.passRateWhenShown).toBeNull()
    expect(x.passRateBaseline).toBeNull()
  })

  it('keeps the order the repository counted, most shown first', async () => {
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(summary([
      { hintId: 'B', shownCount: 3, runIds: ['r1', 'r2', 'r3'] },
      { hintId: 'A', shownCount: 1, runIds: ['r1'] },
      { hintId: 'C', shownCount: 1, runIds: ['r2'] },
    ]))
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([
      run('r1', 70, 1, 1),
      run('r2', 70, 1, 1),
      run('r3', 70, 1, 1),
    ])
    hydrateMock.mockResolvedValueOnce([hintStub('A'), hintStub('B'), hintStub('C')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws' })

    expect(out.hints.map(h => h.hintId)).toEqual(['B', 'A', 'C'])
  })

  it('reads the whole window: the top-100 cap goes to the counting, with no row or run cap', async () => {
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce({ rowCount: 0, runIds: [], hints: [] })
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([])
    hydrateMock.mockResolvedValueOnce([])

    await getAgentMemoryCharts({ workspaceId: 'ws', testCaseId: 'tc-42' })

    const [hintFilter, top] = retrievalRepoMock.summarizeShownHints.mock.calls[0]
    expect(hintFilter).toEqual(expect.objectContaining({ workspaceId: 'ws', testCaseId: 'tc-42' }))
    expect(hintFilter.limit).toBeUndefined()
    // No run-only filter, so the hint rows are not narrowed by run.
    expect(hintFilter.runIds).toBeUndefined()
    expect(top).toBe(100)
    // The run side is narrowed through the hint rows, not by test case,
    // and is never capped.
    const runFilter = metricsRepoMock.findRunOutcomes.mock.calls[0][0]
    expect(runFilter).toEqual(expect.objectContaining({ workspaceId: 'ws' }))
    expect(runFilter.runIds).toBeUndefined()
    expect(runFilter.limit).toBeUndefined()
    expect(metricsRepoMock.findRunMetrics).not.toHaveBeenCalled()
  })

  it('narrows the hint rows to the matching runs when a run-only filter is set', async () => {
    // Agent, model, run type and resume live on runs, not hint rows, so
    // the runs are read first and the hint counts use only those runs.
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([run('run-A', 80, 5, 5), run('run-B', 60, 3, 5)])
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(
      summary([{ hintId: 'X', shownCount: 1, runIds: ['run-A'] }], { extraRuns: ['run-B'] }),
    )
    hydrateMock.mockResolvedValueOnce([hintStub('X')])

    await getAgentMemoryCharts({ workspaceId: 'ws', agent: 'healer' })

    expect(metricsRepoMock.findRunOutcomes.mock.calls[0][0]).toEqual(expect.objectContaining({ agent: 'healer' }))
    const [hintFilter] = retrievalRepoMock.summarizeShownHints.mock.calls[0]
    expect(hintFilter.runIds).toEqual(['run-A', 'run-B'])
  })

  it('with testCaseId set, restricts baseline universe to runs that exercised that test case', async () => {
    // Hint X shown in run-A (TQI 80). Run-B in same window also
    // exercised the test case (per its retrieval row) but didn't
    // see X — TQI 60. Run-C exists in runMetrics for the same
    // workspace/variant but never ran this test case (no retrieval
    // rows for it) — its TQI 20 must NOT pollute the baseline when
    // the user filters to testCaseId=tc-X.
    retrievalRepoMock.summarizeShownHints.mockResolvedValueOnce(summary([
      { hintId: 'X', shownCount: 1, runIds: ['run-A'] },
      { hintId: 'Y', shownCount: 1, runIds: ['run-B'] },
    ]))
    metricsRepoMock.findRunOutcomes.mockResolvedValueOnce([
      run('run-A', 80, 5, 5),
      run('run-B', 60, 3, 5),
      run('run-C', 20, 1, 5),
    ])
    hydrateMock.mockResolvedValueOnce([hintStub('X'), hintStub('Y')])

    const out = await getAgentMemoryCharts({ workspaceId: 'ws', testCaseId: 'tc-X' })

    const x = out.hints.find(h => h.hintId === 'X')!
    expect(x.meanTqiWhenShown).toBe(80) // run-A only
    expect(x.meanTqiBaseline).toBe(60) // run-B only — run-C excluded
    expect(out.baselineKind).toBe('heuristic')
  })
})
