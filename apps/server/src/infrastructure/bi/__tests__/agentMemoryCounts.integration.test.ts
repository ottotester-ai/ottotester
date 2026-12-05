/**
 * The Agent Memory tab counts every row and run in its window.
 *
 * It used to read the 5,000 newest hint rows and the 500 newest runs, so a
 * busy window silently lost its older half. The counting now happens in
 * Mongo, which a mocked model cannot exercise, so these tests write real
 * rows and read them back through the repositories and the dashboard
 * service.
 *
 * Also checks that the database rule for "which notes were injected"
 * agrees with `injectedHintIds`, the same rule in code.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { probeBiMongo } from '@server/db/__tests__/_biMongo.js'

// Hint bodies live in the main database, which this test doesn't open.
vi.mock('@server/domain/hints/retrieval/fetchHints.js', async () => {
  const actual = await vi.importActual<typeof import('@server/domain/hints/retrieval/fetchHints.js')>(
    '@server/domain/hints/retrieval/fetchHints.js',
  )
  return { ...actual, hydrateHintsById: async () => [] }
})

/** Per-file database, outside `PROTECTED_DATABASES`, like its siblings. */
const TEST_DB = 'ottotester-agent-memory-counts-integration'
const TEST_BI_URI = `mongodb://localhost:27018/${TEST_DB}`

const { disconnectBiDB } = await import('@server/db/biConnection.js')
const { getHintRetrievalModel } = await import('@server/db/biModels/HintRetrieval.js')
const { getRunMetricsModel } = await import('@server/db/biModels/RunMetrics.js')
const { getHintRetrievalRepository, getMetricsRepository, injectedHintIds } = await import(
  '@server/infrastructure/bi/index.js'
)
const { getAgentMemoryCharts } = await import('@server/application/bi/dashboardService.js')

const mongoReachable = await probeBiMongo(TEST_BI_URI)

const WS = 'ws-agent-memory-counts'
const WS_RULE = 'ws-agent-memory-injected-rule'
const WS_SMALL = 'ws-agent-memory-small-window'
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.now()
const WINDOW_START = new Date(NOW - 90 * DAY)

afterAll(async () => {
  if (!mongoReachable) return
  await getHintRetrievalModel().deleteMany({ workspaceId: { $in: [WS, WS_RULE, WS_SMALL] } })
  await getRunMetricsModel().deleteMany({ workspaceId: { $in: [WS, WS_SMALL] } })
  await disconnectBiDB()
})

function hintRow(i: number, ws: string, runId: string, createdAt: Date, topkIds: string[], ragIds: string[] | undefined) {
  const row: Record<string, unknown> = {
    _id: `${ws}-row-${i}`,
    runId,
    workspaceId: ws,
    variantId: 'v1',
    testCaseId: null,
    testScriptId: null,
    agentPhase: 'generator',
    queryText: 'q',
    topkIds,
    ragScores: [],
    overlap: 0,
    ragSkipped: false,
    ragFailed: false,
    createdAt,
  }
  if (ragIds !== undefined) row.ragIds = ragIds
  return row
}

describe.skipIf(!mongoReachable)('Agent Memory counts over a busy window', () => {
  // 600 runs: run-0..99 are the oldest and saw only H-OLD (TQI 80, all
  // passing); run-100..599 are newer and saw the other notes (TQI 60,
  // 3 of 5 passing). 6,000 hint rows: the oldest 1,000 inject only H-OLD,
  // ten per old run; the newest 5,000 inject one of 40 other notes.
  beforeAll(async () => {
    // A run that stopped early may have left rows behind.
    await getHintRetrievalModel().deleteMany({ workspaceId: WS })
    await getRunMetricsModel().deleteMany({ workspaceId: WS })
    const runs = Array.from({ length: 600 }, (_, n) => {
      const old = n < 100
      return {
        _id: `run-${n}`,
        runId: `run-${n}`,
        workspaceId: WS,
        completedAt: new Date(WINDOW_START.getTime() + DAY + n * 60_000 * 60),
        testCaseCount: 5,
        testsPassed: old ? 5 : 3,
        tqi: { mean: old ? 80 : 60 },
      }
    })
    await getRunMetricsModel().collection.insertMany(runs as never[])

    const rows = Array.from({ length: 6000 }, (_, i) => {
      if (i < 1000) {
        const runN = Math.floor(i / 10)
        return hintRow(i, WS, `run-${runN}`, new Date(WINDOW_START.getTime() + DAY + i * 60_000), ['H-OLD'], [])
      }
      const runN = 100 + (i % 500)
      return hintRow(i, WS, `run-${runN}`, new Date(WINDOW_START.getTime() + 40 * DAY + i * 60_000), [`H-NEW-${i % 40}`], [])
    })
    await getHintRetrievalModel().collection.insertMany(rows as never[])
  })

  it('counts a note shown only in the oldest 1,000 of 6,000 rows, with its full count', async () => {
    const summary = await getHintRetrievalRepository().summarizeShownHints(
      { workspaceId: WS, createdAfter: WINDOW_START },
      100,
    )
    expect(summary.rowCount).toBe(6000)
    expect(summary.runIds).toHaveLength(600)
    expect(summary.hints[0]).toEqual(expect.objectContaining({ hintId: 'H-OLD', shownCount: 1000 }))
    expect(summary.hints[0].runIds).toHaveLength(100)
    // Every other note was shown 125 times.
    expect(summary.hints.slice(1).every(h => h.shownCount === 125)).toBe(true)
    expect(summary.hints).toHaveLength(41)
  })

  it('reads every run in the window, past the old 500-run cap', async () => {
    const outcomes = await getMetricsRepository().findRunOutcomes({ workspaceId: WS, completedAfter: WINDOW_START })
    expect(outcomes).toHaveLength(600)
    expect(outcomes.find(o => o.runId === 'run-0')).toEqual({ runId: 'run-0', tqiMean: 80, testsPassed: 5, testCaseCount: 5 })
  })

  it('shows the old note in the top 30 with averages over every run', async () => {
    const out = await getAgentMemoryCharts({ workspaceId: WS, completedAfter: WINDOW_START })
    expect(out.retrievalCount).toBe(6000)
    expect(out.retrievalRunCount).toBe(600)

    const top30 = out.hints.slice(0, 30)
    const old = top30.find(h => h.hintId === 'H-OLD')!
    expect(old).toBeDefined()
    expect(old.shownCount).toBe(1000)
    expect(old.shownRunCount).toBe(100)
    // Shown in the 100 oldest runs; the baseline is the other 500.
    expect(old.meanTqiWhenShown).toBe(80)
    expect(old.meanTqiBaseline).toBe(60)
    expect(old.passRateWhenShown).toBeCloseTo(1)
    expect(old.passRateBaseline).toBeCloseTo(0.6)
  })
})

describe.skipIf(!mongoReachable)('the injected-note rule in the database', () => {
  it('agrees with injectedHintIds on every row shape', async () => {
    const at = new Date(NOW - DAY)
    const shapes: Array<{ topkIds: string[]; ragIds: string[] | undefined }> = [
      { topkIds: ['T1', 'T2'], ragIds: [] }, // top-k mode
      { topkIds: [], ragIds: ['R1', 'R2'] }, // RAG mode
      { topkIds: ['T1'], ragIds: ['R3'] }, // dual mode: only top-k was injected
      { topkIds: [], ragIds: [] }, // nothing injected
      { topkIds: [], ragIds: undefined }, // an older row with no ragIds field
      { topkIds: ['T2'], ragIds: undefined },
    ]
    const rows = shapes.map((s, i) => hintRow(i, WS_RULE, `rule-run-${i}`, at, s.topkIds, s.ragIds))
    await getHintRetrievalModel().deleteMany({ workspaceId: WS_RULE })
    await getHintRetrievalModel().collection.insertMany(rows as never[])

    // What the code rule counts for the same rows.
    const expected = new Map<string, number>()
    for (const s of shapes) {
      for (const id of injectedHintIds({ topkIds: s.topkIds, ragIds: s.ragIds ?? [] })) {
        expected.set(id, (expected.get(id) ?? 0) + 1)
      }
    }

    const summary = await getHintRetrievalRepository().summarizeShownHints({ workspaceId: WS_RULE }, 100)
    const counted = new Map(summary.hints.map(h => [h.hintId, h.shownCount]))
    expect(counted).toEqual(expected)
    // R3 sat on the RAG side of a dual-mode row, so it was never shown.
    expect(counted.has('R3')).toBe(false)
    expect(summary.rowCount).toBe(shapes.length)
  })
})

/**
 * A window under both old caps gives the same payload as before. Every
 * number below was worked out by hand from the rows, using the rules the
 * tab has always had: shown means injected, runs without hint rows count
 * in the baseline, and a run with no TQI or no tests is left out of that
 * average only.
 */
describe.skipIf(!mongoReachable)('Agent Memory over a small window', () => {
  const day = (n: number) => new Date(NOW - n * DAY)

  // A and B are replay runs; C and D are discovery runs.
  beforeAll(async () => {
    await getHintRetrievalModel().deleteMany({ workspaceId: WS_SMALL })
    await getRunMetricsModel().deleteMany({ workspaceId: WS_SMALL })

    const runs = [
      { runId: 's-A', runType: 'replay', tqi: { mean: 80 }, testsPassed: 5, testCaseCount: 5 },
      { runId: 's-B', runType: 'replay', testsPassed: 2, testCaseCount: 4 }, // no TQI
      { runId: 's-C', runType: 'discovery', tqi: { mean: 60 }, testsPassed: 0, testCaseCount: 0 }, // no tests
      { runId: 's-D', runType: 'discovery', tqi: { mean: 40 }, testsPassed: 1, testCaseCount: 2 }, // no hint rows
    ].map((r, i) => ({ _id: r.runId, workspaceId: WS_SMALL, completedAt: day(10 - i), ...r }))
    await getRunMetricsModel().collection.insertMany(runs as never[])

    const rows = [
      hintRow(1, WS_SMALL, 's-A', day(9), ['X', 'Y'], []),
      hintRow(2, WS_SMALL, 's-A', day(8), ['X'], []),
      hintRow(3, WS_SMALL, 's-B', day(7), [], ['Y']), // RAG mode: Y shown
      hintRow(4, WS_SMALL, 's-C', day(6), ['Z'], ['X']), // dual mode: only Z shown
      hintRow(5, WS_SMALL, 's-B', day(5), [], []), // nothing shown
    ]
    await getHintRetrievalModel().collection.insertMany(rows as never[])
  })

  it('counts only the matching runs\' hint rows when a run-only filter is set', async () => {
    // Run type lives on runs, not hint rows. With "replay" picked, only
    // A and B count, on both sides: C's row (Z) drops out, and the
    // baselines use replay runs only.
    const out = await getAgentMemoryCharts({ workspaceId: WS_SMALL, completedAfter: day(30), runType: 'replay' })

    expect(out.retrievalCount).toBe(4)
    expect(out.retrievalRunCount).toBe(2)
    expect(out.hints.map(h => h.hintId)).toEqual(['Y', 'X'])
    const x = out.hints.find(h => h.hintId === 'X')!
    // X: shown in A. The baseline is B alone, which has no TQI.
    expect(x).toEqual(expect.objectContaining({
      meanTqiWhenShown: 80, meanTqiBaseline: null,
      passRateWhenShown: 1, passRateBaseline: 0.5,
    }))
  })

  it('returns the known counts and averages, null metrics and baseline-only runs included', async () => {
    const out = await getAgentMemoryCharts({ workspaceId: WS_SMALL, completedAfter: day(30) })

    expect(out.retrievalCount).toBe(5)
    expect(out.retrievalRunCount).toBe(3)
    expect(out.baselineKind).toBe('heuristic')
    // X and Y are tied at 2; Y was shown more recently, so it comes first.
    expect(out.hints.map(h => h.hintId)).toEqual(['Y', 'X', 'Z'])

    const byId = new Map(out.hints.map(h => [h.hintId, h]))
    // Y: shown in A and B. B has no TQI. Baseline is C and D; C has no tests.
    expect(byId.get('Y')).toEqual(expect.objectContaining({
      shownCount: 2, shownRunCount: 2,
      meanTqiWhenShown: 80, meanTqiBaseline: 50,
      passRateWhenShown: 0.75, passRateBaseline: 0.5,
    }))
    // X: shown twice, both in A. Baseline is B, C and D.
    expect(byId.get('X')).toEqual(expect.objectContaining({
      shownCount: 2, shownRunCount: 1,
      meanTqiWhenShown: 80, meanTqiBaseline: 50,
      passRateWhenShown: 1, passRateBaseline: 0.5,
    }))
    // Z: shown only in C, which ran no tests. Baseline is A, B and D.
    const z = byId.get('Z')!
    expect(z).toEqual(expect.objectContaining({
      shownCount: 1, shownRunCount: 1,
      meanTqiWhenShown: 60, meanTqiBaseline: 60,
      passRateWhenShown: null,
    }))
    expect(z.passRateBaseline).toBeCloseTo(2 / 3)
  })
})
