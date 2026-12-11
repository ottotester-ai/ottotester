/**
 * Dashboard-service unit tests.
 *
 * Each chart payload builder is a pure function over a
 * `MetricsRepository` slice (plus, for the drill-down, the
 * scoresService — covered separately in `scoresService.test.ts`).
 * Tests inject a stub repo via `getMetricsRepository`'s factory
 * substitution and assert the shape + invariants the frontend will
 * depend on:
 *
 *   - tool-calls-by-agent rows sum to the per-run totals
 *   - cost-by-agent rows preserve chronological ordering
 *   - tokens-by-model buckets by UTC day
 *   - drill-down returns null for cross-workspace access (defense in
 *     depth on top of the route middleware)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { IRunMetrics, RunMetricsAgentRow } from '@server/db/biModels/RunMetrics.js'
import type { MetricsRepository } from '@server/infrastructure/bi/index.js'

// Mock the metrics repository at module-load time so the service's
// `getMetricsRepository()` import resolves to our stub. Hoisted so
// the service module's top-level imports see the mock immediately.
const { repoMock } = vi.hoisted(() => ({
  repoMock: {
    findRunMetrics: vi.fn(),
    findRunOutcomes: vi.fn(),
    distinctModelSpecs: vi.fn(),
    distinctRunIdsForModel: vi.fn().mockResolvedValue([]),
    findRunMetricsByRunId: vi.fn(),
    writeRunMetrics: vi.fn(),
    addRunMetricsLateCharge: vi.fn(),
    upsertModelPricing: vi.fn(),
    // Not exercised by the dashboard service
    // tests but required for the mock to satisfy MetricsRepository.
    refreshModelPricingFromUpstream: vi.fn(),
    // OpenRouter source migration. Not exercised here.
    restampLegacyCatalogProvenance: vi.fn(),
    ensureModelPricingDiscovered: vi.fn(),
    purgeExcludedOriginModelPricing: vi.fn(),
    getModelPricing: vi.fn(),
    listModelPricing: vi.fn(),
    // Retirement surface — unused by the dashboard, present so the bag
    // still satisfies the repository interface.
    listLiveModelPricing: vi.fn(),
    listRetiredModelPricing: vi.fn(),
    applyModelPricingRetirement: vi.fn(),
    recordModelPricingSightings: vi.fn(),
    recordModelPricingChecked: vi.fn(),
    recordModelPricingListed: vi.fn(),
    writeModelPricingCommunityDetails: vi.fn(),
    recordSupplierListing: vi.fn(),
    listSupplierListings: vi.fn(),
    backfillSupplierListingsFromDates: vi.fn(),
    countModelPricing: vi.fn(),
    // Wave (pricing-coverage) — not exercised here; the dedicated
    // pricingCoverage tests cover it.
    aggregateInUseModels: vi.fn(),
    // Wave 3 Track F — admin pricing surface. Not exercised by the
    // dashboard service tests but required for MetricsRepository
    // satisfaction.
    updateModelPricingById: vi.fn(),
    setModelPricingCapabilityOverride: vi.fn(),
    // Pending-swing review surface. Not exercised here.
    setModelPricingPendingSwing: vi.fn(),
    approveModelPricingPendingSwing: vi.fn(),
    rejectModelPricingPendingSwing: vi.fn(),
    writeRunScore: vi.fn(),
    writeRunScores: vi.fn(),
    findRunScoresByRunId: vi.fn(),
    findRunScores: vi.fn(),
    // Planner-stage audit surface. Not exercised by the
    // dashboard service tests but required for MetricsRepository
    // satisfaction; the consumer of these is the PQI dashboard.
    writeRunPlanScore: vi.fn(),
    findRunPlanScoreByRunId: vi.fn(),
    findRunPlanScores: vi.fn(async () => []),
    // Healer-stage audit surface. Not exercised by the
    // dashboard service tests but required for MetricsRepository
    // satisfaction; the consumer of these is the HQI dashboard.
    writeRunHealScore: vi.fn(),
    writeCandidateScores: vi.fn(),
    findCandidateScores: vi.fn().mockResolvedValue([]),
    aggregateCandidatePassStats: vi.fn().mockResolvedValue([]),
    findRunHealScoresByRunId: vi.fn(async () => []),
    findRunHealScores: vi.fn(async () => []),
    findReviewsForTests: vi.fn(async () => new Map()),
    // AgentExecution surface. Not exercised by the dashboard
    // service tests but required for MetricsRepository satisfaction.
    writeAgentExecution: vi.fn(),
    findAgentExecutionsByRunId: vi.fn(),
    findAgentExecutionsByRunIds: vi.fn(async () => []),
  } as MetricsRepository,
}))

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<typeof import('@server/infrastructure/bi/index.js')>(
    '@server/infrastructure/bi/index.js',
  )
  return {
    ...actual,
    getMetricsRepository: () => repoMock,
  }
})

// Mock the scoresService import path used by the drill-down.
// The drill-down reads `generatedCount` off the operational TestRun, not
// the BI rollup. These tests mock the metrics repo, not Mongo, so the
// lookup has to be stubbed or it hangs waiting for a connection that
// never comes.
// `runDoc.fields` is what the run doc holds; a test can change it.
const runDoc = vi.hoisted(() => ({ fields: { generatedCount: 3 } as Record<string, unknown>, selected: '' }))
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: () => ({
      select: (fields: string) => {
        runDoc.selected = fields
        return { lean: async () => runDoc.fields }
      },
    }),
  },
}))

// Trace links come from the tracing tool's adapter; here the link
// builder is a stand-in that echoes what it was asked for.
const traceLinkForMock = vi.hoisted(() =>
  vi.fn(async (traceId?: string | null, tool?: string | null) =>
    traceId ? { label: tool ?? 'on-now', url: `https://trace.test/${tool ?? 'on-now'}/${traceId}` } : null,
  ),
)
vi.mock('@server/infrastructure/observability/index.js', () => ({ traceLinkFor: traceLinkForMock }))

vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: vi.fn(async () => ({
    runId: 'test',
    scores: [],
    summary: { tqi: 0, perDimension: {}, testCount: 0 },
  })),
}))

import {
  getToolCallsByAgent,
  getCostByAgent,
  getTokensByModel,
  getRunDrillDown,
  getModelComparisonCharts,
  getQualityCharts,
  getPlanQualityCharts,
  getHealQualityCharts,
  getEfficiencyCharts,
  getDistinctModelsForPicker,
  getRecentRunsWithTraceLinks,
  resolveModelScopeRunIds,
  decodeRunType,
  RUN_AGENTS,
  type ModelComparisonAgent,
} from '../dashboardService.js'
import type { IRunScore } from '@server/db/biModels/RunScore.js'
import type { IRunPlanScore } from '@server/db/biModels/RunPlanScore.js'
import type { IRunHealScore } from '@server/db/biModels/RunHealScore.js'
import type { IAgentExecution } from '@server/db/biModels/AgentExecution.js'
import { MIXED_OBJECTIVE_SAMPLES, MIXED_PLAN_REVIEWS } from './mixedPlanReviews.js'

/** Minimal runMetrics stub. Structural cast keeps test data terse;
 * the dashboard service only reads a subset of fields. */
function runMetricsStub(partial: Partial<IRunMetrics> & { runId: string; completedAt: Date }): IRunMetrics {
  return {
    _id: partial.runId,
    workspaceId: 'ws-test',
    startedAt: new Date(0),
    pipelineWallMs: 0,
    playwrightRuntimeMs: 0,
    testCaseCount: 0,
    testScriptCount: 0,
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
    testsErrored: 0,
    byCategory: {},
    byAgent: {},
    byTool: {},
    byModel: {},
    totalCostCents: 0,
    totalTokens: 0,
    schemaVersion: 1,
    createdAt: new Date(0),
    ...partial,
  } as unknown as IRunMetrics
}

beforeEach(() => {
  vi.clearAllMocks()
  // Model-comparison reads default to empty so each test starts clean
  // and stubs only the collections it exercises.
  repoMock.findRunScores = vi.fn(async () => [])
  repoMock.findRunPlanScores = vi.fn(async () => [])
  repoMock.findRunHealScores = vi.fn(async () => [])
  repoMock.findRunMetrics = vi.fn(async () => [])
  repoMock.findAgentExecutionsByRunIds = vi.fn(async () => [])
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('getToolCallsByAgent', () => {
  it('aggregates tool counts across runs grouped by (agent, tool)', async () => {
    const runs = [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-01'),
        byAgent: {
          planner: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0,
            tools: { browser_click: { callCount: 5 }, browser_snapshot: { callCount: 3 } },
          },
        },
      }),
      runMetricsStub({
        runId: 'r2', completedAt: new Date('2026-05-02'),
        byAgent: {
          planner: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0,
            tools: { browser_click: { callCount: 2 } },
          },
          generator: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0,
            tools: { browser_navigate: { callCount: 4 } },
          },
        },
      }),
    ]
    repoMock.findRunMetrics = vi.fn(async () => runs)

    const payload = await getToolCallsByAgent({ workspaceId: 'ws-test' })
    expect(payload.runCount).toBe(2)
    // (planner, browser_click) sums to 7 across the two runs.
    const plannerClick = payload.rows.find(r => r.agent === 'planner' && r.tool === 'browser_click')
    expect(plannerClick?.count).toBe(7)
    const plannerSnap = payload.rows.find(r => r.agent === 'planner' && r.tool === 'browser_snapshot')
    expect(plannerSnap?.count).toBe(3)
    const genNav = payload.rows.find(r => r.agent === 'generator' && r.tool === 'browser_navigate')
    expect(genNav?.count).toBe(4)
  })

  it('emits empty rows array when no runs match the filter', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [])
    const payload = await getToolCallsByAgent({ workspaceId: 'ws-test' })
    expect(payload).toEqual({ runCount: 0, rows: [] })
  })

  it('returns rows sorted by (agent, tool) for stable legend order', async () => {
    const runs = [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-01'),
        byAgent: {
          // Insert keys in non-sorted order to verify the sort
          // happens in the service, not just by Object.keys luck.
          zebra: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0,
            tools: { tool_z: { callCount: 1 }, tool_a: { callCount: 1 } },
          },
          alpha: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0,
            tools: { tool_a: { callCount: 1 } },
          },
        },
      }),
    ]
    repoMock.findRunMetrics = vi.fn(async () => runs)
    const payload = await getToolCallsByAgent({ workspaceId: 'ws-test' })
    expect(payload.rows.map(r => `${r.agent}.${r.tool}`)).toEqual([
      'alpha.tool_a',
      'zebra.tool_a',
      'zebra.tool_z',
    ])
  })
})

describe('getCostByAgent', () => {
  it('emits per-run rows sorted oldest-first with non-zero costs only', async () => {
    const runs = [
      runMetricsStub({
        runId: 'newer', completedAt: new Date('2026-05-02'),
        byAgent: {
          planner: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 50, durationMs: 0, tools: {},
          },
          // Generator contributed 0¢ — must be excluded.
          generator: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0, durationMs: 0, tools: {},
          },
        },
      }),
      runMetricsStub({
        runId: 'older', completedAt: new Date('2026-05-01'),
        byAgent: {
          planner: {
            iters: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 30, durationMs: 0, tools: {},
          },
        },
      }),
    ]
    repoMock.findRunMetrics = vi.fn(async () => runs)
    const payload = await getCostByAgent({ workspaceId: 'ws-test' })
    expect(payload.runs.map(r => r.runId)).toEqual(['older', 'newer'])
    expect(payload.runs[0].byAgent).toEqual({ planner: 30 })
    expect(payload.runs[1].byAgent).toEqual({ planner: 50 })
  })
})

describe('getTokensByModel', () => {
  it('buckets tokens by UTC day per model', async () => {
    const runs = [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-01T03:00:00Z'),
        byModel: {
          'openrouter:anthropic/claude-haiku-4.5': {
            promptTokens: 1000, completionTokens: 200, totalTokens: 1200,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0,
          },
        },
      }),
      runMetricsStub({
        runId: 'r2', completedAt: new Date('2026-05-01T15:00:00Z'),
        byModel: {
          'openrouter:anthropic/claude-haiku-4.5': {
            promptTokens: 500, completionTokens: 100, totalTokens: 600,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0,
          },
        },
      }),
      runMetricsStub({
        runId: 'r3', completedAt: new Date('2026-05-02T08:00:00Z'),
        byModel: {
          'openrouter:anthropic/claude-haiku-4.5': {
            promptTokens: 700, completionTokens: 150, totalTokens: 850,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0,
          },
        },
      }),
    ]
    repoMock.findRunMetrics = vi.fn(async () => runs)
    const payload = await getTokensByModel({ workspaceId: 'ws-test' })
    expect(payload.series).toHaveLength(1)
    const series = payload.series[0]
    expect(series.modelSpec).toBe('openrouter:anthropic/claude-haiku-4.5')
    // 2026-05-01 has two runs (1200 + 600 = 1800); 2026-05-02 has one (850).
    expect(series.points).toEqual([
      { date: '2026-05-01', tokens: 1800 },
      { date: '2026-05-02', tokens: 850 },
    ])
  })

  it('sorts series by total tokens descending', async () => {
    const runs = [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-01'),
        byModel: {
          'minor-model': {
            promptTokens: 100, completionTokens: 0, totalTokens: 100,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0,
          },
          'major-model': {
            promptTokens: 1000, completionTokens: 0, totalTokens: 1000,
            cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 0,
          },
        },
      }),
    ]
    repoMock.findRunMetrics = vi.fn(async () => runs)
    const payload = await getTokensByModel({ workspaceId: 'ws-test' })
    expect(payload.series.map(s => s.modelSpec)).toEqual(['major-model', 'minor-model'])
  })
})

describe('getRecentRunsWithTraceLinks', () => {
  it('lists the newest runs in the run picker\'s shape, each linked by its saved tool', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({
        runId: 'run-new', completedAt: new Date('2026-11-14T12:00:00Z'), runType: 'discovery',
        testsPassed: 7, phoenixTraceId: 'trace-new', traceTool: 'langfuse',
      }),
      runMetricsStub({ runId: 'run-older', completedAt: new Date('2026-11-13T12:00:00Z'), phoenixTraceId: 'trace-older' }),
      runMetricsStub({ runId: 'run-untraced', completedAt: new Date('2026-11-12T12:00:00Z'), runType: 'replay' }),
    ])
    const rows = await getRecentRunsWithTraceLinks(50)
    expect(repoMock.findRunMetrics).toHaveBeenCalledWith({ limit: 50 })
    expect(rows).toEqual([
      {
        runId: 'run-new', completedAt: '2026-11-14T12:00:00.000Z', runType: 'discovery',
        testsPassed: 7, testsFailed: 0, testsSkipped: 0,
        hasTrace: true,
        traceLink: { label: 'langfuse', url: 'https://trace.test/langfuse/trace-new' },
      },
      // An older run saved no tool, so the link builder gets none and
      // uses the tool that is on now.
      {
        runId: 'run-older', completedAt: '2026-11-13T12:00:00.000Z', runType: null,
        testsPassed: 0, testsFailed: 0, testsSkipped: 0,
        hasTrace: true,
        traceLink: { label: 'on-now', url: 'https://trace.test/on-now/trace-older' },
      },
      {
        runId: 'run-untraced', completedAt: '2026-11-12T12:00:00.000Z', runType: 'replay',
        testsPassed: 0, testsFailed: 0, testsSkipped: 0,
        hasTrace: false,
        traceLink: null,
      },
    ])
    expect(traceLinkForMock).toHaveBeenCalledWith('trace-new', 'langfuse')
    expect(traceLinkForMock).toHaveBeenCalledWith('trace-older', undefined)
  })
})

describe('getRunDrillDown', () => {
  it('returns null when no runMetrics exists for the runId', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () => null)
    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'unknown-run')
    expect(payload).toBeNull()
  })

  it('returns null when the runMetrics belongs to a different workspace (defense in depth)', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({
        runId: 'cross-tenant',
        completedAt: new Date('2026-05-01'),
        workspaceId: 'ws-other',
      }),
    )
    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'cross-tenant')
    expect(payload).toBeNull()
  })

  it('leaves the per-call rows on the server', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({
        runId: 'r-calls',
        completedAt: new Date('2026-05-01'),
        workspaceId: 'ws-test',
        calls: [{ agent: 'healer', at: new Date('2026-05-01'), callId: 'c1', counts: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 } }],
      }),
    )
    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'r-calls')
    expect(payload?.runMetrics).not.toHaveProperty('calls')
  })

  it('returns how many tests the plan saved and how many of them were written, read off the run', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({ runId: 'r1', completedAt: new Date('2026-05-01'), workspaceId: 'ws-test' }),
    )
    runDoc.fields = { generatedCount: 3, testsPlanned: 4, testsWritten: 1 }
    try {
      const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'r1')
      expect(payload).toMatchObject({ testsPlanned: 4, testsWritten: 1 })
      expect(runDoc.selected.split(' ')).toEqual(expect.arrayContaining(['testsPlanned', 'testsWritten']))

      // A run that didn't plan, or from before the counts were saved.
      runDoc.fields = { generatedCount: 3 }
      expect(await getRunDrillDown({ workspaceId: 'ws-test' }, 'r1')).toMatchObject({ testsPlanned: null, testsWritten: null })
    } finally {
      runDoc.fields = { generatedCount: 3 }
    }
  })

  it('returns the rollup and scores, and no trace link: links live on the Observability page', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({
        runId: 'r1',
        completedAt: new Date('2026-05-01'),
        workspaceId: 'ws-test',
        phoenixTraceId: 'abc123',
        traceTool: 'phoenix',
      }),
    )
    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'r1')
    expect(payload).not.toBeNull()
    expect(payload!.runMetrics.runId).toBe('r1')
    expect(payload!.scoreSummary.testCount).toBe(0)
    expect(payload).not.toHaveProperty('phoenixTraceUrl')
    expect(traceLinkForMock).not.toHaveBeenCalled()
  })

  it('includes PQI/HQI radars + per-agent models when those stages ran', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({ runId: 'r2', completedAt: new Date('2026-05-01'), workspaceId: 'ws-test' }),
    )
    // Partial fixtures cast to the model types — the radar builders only
    // read the dimension fields, so omitting _id / evidence / flags /
    // schemaVersion etc. is fine for these unit assertions.
    repoMock.findRunPlanScoreByRunId = vi.fn(async () => ({
      runId: 'r2', workspaceId: 'ws-test',
      objectiveCompletion: 4, pqi: 80,
      tests: [
        { testName: 't1', oracleQuality: 3, stepExecutability: 2, evidence: { representativeStep: '', strongestExpect: '' } },
        { testName: 't2', oracleQuality: 4, stepExecutability: 4, evidence: { representativeStep: '', strongestExpect: '' } },
      ],
    } as unknown as IRunPlanScore))
    repoMock.findRunHealScoresByRunId = vi.fn(async () => ([
      { runId: 'r2', testName: 't1', intentPreservation: 4, repairCorrectness: 3, oraclePreservation: 3, patchMinimality: 4, hqi: 70 },
      { runId: 'r2', testName: 't2', intentPreservation: 2, repairCorrectness: 3, oraclePreservation: 3, patchMinimality: 2, hqi: 60 },
    ] as unknown as IRunHealScore[]))
    repoMock.findAgentExecutionsByRunId = vi.fn(async () => ([
      { runId: 'r2', agent: 'planner', agentModel: 'anthropic:claude-opus-4-8' },
      { runId: 'r2', agent: 'generator', agentModel: 'openai:gpt-5.4-mini' },
      // Auditor fires once per stage but shares a model — collapses to one.
      { runId: 'r2', agent: 'auditor', stage: 'planner', agentModel: 'anthropic:claude-haiku-4.5' },
      { runId: 'r2', agent: 'auditor', stage: 'generator', agentModel: 'anthropic:claude-haiku-4.5' },
    ] as unknown as IAgentExecution[]))

    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'r2')
    // PQI: an older plan's objective score passes through; oracle/step are per-test means.
    expect(payload!.planRadar).toEqual({
      objectiveCompletion: 4, oracleQuality: 3.5, stepExecutability: 3, pqi: 80,
    })
    // HQI: per-dimension means across heals (4 fixed dimensions).
    expect(payload!.healRadar).toEqual({
      intentPreservation: 3, repairCorrectness: 3, oraclePreservation: 3, patchMinimality: 3,
      hqi: 65, healCount: 2,
    })
    expect(payload!.agentModels).toEqual({
      planner: 'anthropic:claude-opus-4-8',
      generator: 'openai:gpt-5.4-mini',
      auditor: 'anthropic:claude-haiku-4.5',
    })
  })

  it('averages each test\'s own objective score in the PQI radar of a newer plan', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({ runId: 'v5-three', completedAt: new Date('2026-05-01'), workspaceId: 'ws-test' }),
    )
    repoMock.findRunHealScoresByRunId = vi.fn(async () => [])
    repoMock.findAgentExecutionsByRunId = vi.fn(async () => [])
    const radarOf = async (runId: string) => {
      repoMock.findRunPlanScoreByRunId = vi.fn(async () => MIXED_PLAN_REVIEWS.find(p => p.runId === runId)!)
      return (await getRunDrillDown({ workspaceId: 'ws-test' }, runId))!.planRadar!.objectiveCompletion
    }
    // Tests scored 4, 0 and 3.
    expect(await radarOf('v5-three')).toBeCloseTo(7 / 3)
    expect(await radarOf('v5-one')).toBe(2)
    expect(await radarOf('v4')).toBe(3)
    expect(await radarOf('v5-empty')).toBe(0)
    expect(await radarOf('v4-empty')).toBe(1)
  })

  it('returns null PQI/HQI radars + empty agentModels when those stages did not run', async () => {
    repoMock.findRunMetricsByRunId = vi.fn(async () =>
      runMetricsStub({ runId: 'r3', completedAt: new Date('2026-05-01'), workspaceId: 'ws-test' }),
    )
    repoMock.findRunPlanScoreByRunId = vi.fn(async () => null)
    repoMock.findRunHealScoresByRunId = vi.fn(async () => [])
    repoMock.findAgentExecutionsByRunId = vi.fn(async () => [])
    const payload = await getRunDrillDown({ workspaceId: 'ws-test' }, 'r3')
    expect(payload!.planRadar).toBeNull()
    expect(payload!.healRadar).toBeNull()
    expect(payload!.agentModels).toEqual({})
  })
})

// ── Model comparison (cross-agent) ──────────────────────────────

function runScoreStub(partial: Partial<IRunScore> & { runId: string; testName: string; tqi: number }): IRunScore {
  return {
    _id: `${partial.runId}::${partial.testName}`,
    workspaceId: 'ws-test',
    evidence: {
      actionPerformed: '', strongestAssertion: '', behaviorEvidence: '',
      flakeEvidence: '', locatorEvidence: '', maintainabilityEvidence: '',
    },
    behaviorCorrectness: 3,
    assertionQuality: 3,
    flakeResistance: 3,
    locatorStrategy: 3,
    maintainability: 3,
    antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false },
    schemaVersion: 2,
    createdAt: new Date('2026-05-10T00:00:00Z'),
    ...partial,
  } as unknown as IRunScore
}

/** Stub `repoMock.findRunScores` with a fixed row set. */
function stubFindRunScores(rows: IRunScore[]): void {
  repoMock.findRunScores = vi.fn(async () => rows)
}

function runPlanScoreStub(
  partial: Partial<IRunPlanScore> & { runId: string; pqi: number },
): IRunPlanScore {
  return {
    _id: partial.runId,
    workspaceId: 'ws-test',
    evidence: { requestSummary: '', objectiveEvidence: '' },
    objectiveCompletion: 3,
    tests: [],
    flags: {
      testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0,
      duplicateTestNames: 0, missingFixtureForRole: 0,
    },
    schemaVersion: 1,
    createdAt: new Date('2026-05-15T00:00:00Z'),
    ...partial,
  } as unknown as IRunPlanScore
}

function runHealScoreStub(
  partial: Partial<IRunHealScore> & { runId: string; testName: string; hqi: number },
): IRunHealScore {
  return {
    _id: `${partial.runId}::${partial.testName}`,
    workspaceId: 'ws-test',
    evidence: {
      failureContext: '', repairEvidence: '', intentEvidence: '',
      oracleEvidence: '', patchEvidence: '',
    },
    intentPreservation: 3, repairCorrectness: 3, oraclePreservation: 3,
    patchMinimality: 3,
    deltaFlags: {
      introducedEmptyAssertion: false, introducedUrlRegexOr: false,
      introducedSilentSkipGuard: false, testRemovedOrSkipped: false,
      assertionCountDelta: 0, healedTestPassed: true,
    },
    schemaVersion: 1,
    createdAt: new Date('2026-05-15T00:00:00Z'),
    ...partial,
  } as unknown as IRunHealScore
}

function agentExecutionStub(
  partial: Partial<IAgentExecution> & { runId: string; agent: string; agentModel: string },
): IAgentExecution {
  return {
    _id: `${partial.runId}::${partial.agent}`,
    workspaceId: 'ws-test',
    runType: 'discovery',
    isResume: false,
    temperature: null,
    promptName: 'x', promptVersion: 1, promptVersionId: null,
    maxIterations: null, iterationsConsumed: null,
    startedAt: new Date(0), endedAt: new Date(0),
    schemaVersion: 1,
    createdAt: new Date(0),
    ...partial,
  } as unknown as IAgentExecution
}

/** Minimal `RunMetrics.byAgent` row — zero everything, override per test. */
function agentRow(partial: Partial<RunMetricsAgentRow>): RunMetricsAgentRow {
  return {
    iters: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cacheWriteTokens: 0, cacheReadTokens: 0, costCents: 0, durationMs: 0, tools: {},
    ...partial,
  }
}

describe('getModelComparisonCharts', () => {
  it('generator: builds a leaderboard row per model with quality and cost/efficiency', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, generatedByModel: 'm-A' }),
      runScoreStub({ runId: 'r1', testName: 't2', tqi: 70, generatedByModel: 'm-A' }),
      runScoreStub({ runId: 'r2', testName: 't1', tqi: 60, generatedByModel: 'm-B' }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-10'), testCaseCount: 2,
        byAgent: { generator: agentRow({ costCents: 40, totalTokens: 1000, durationMs: 5000, iters: 3 }) },
      }),
      runMetricsStub({
        runId: 'r2', completedAt: new Date('2026-05-10'), testCaseCount: 2,
        byAgent: { generator: agentRow({ costCents: 80, totalTokens: 2000, durationMs: 9000, iters: 5 }) },
      }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.agent).toBe('generator')
    expect(payload.scoreCount).toBe(3)
    expect(payload.unattributedScoreCount).toBe(0)
    expect(payload.leaderboard).toHaveLength(2)

    const a = payload.leaderboard.find(r => r.model === 'm-A')!
    expect(a.scoreCount).toBe(2)
    expect(a.runCount).toBe(1)
    expect(a.meanQuality).toBe(75)
    expect(a.costCentsPerTest).toBe(20) // 40¢ / 2 tests
    expect(a.tokensPerRun).toBe(1000)
    expect(a.durationMsPerRun).toBe(5000)
    expect(a.itersPerRun).toBe(3)
    expect(a.qualityPerDollar).toBeCloseTo(75 / (20 / 100), 5) // 375

    const b = payload.leaderboard.find(r => r.model === 'm-B')!
    expect(b.meanQuality).toBe(60)
    expect(b.costCentsPerTest).toBe(40) // 80¢ / 2

    // Sorted by qualityPerDollar desc — m-A (375) beats m-B (150).
    expect(payload.leaderboard[0].model).toBe('m-A')
  })

  it('generator: attributes a score with no generatedByModel via its AgentExecution row', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 90 }), // no generatedByModel
    ])
    repoMock.findAgentExecutionsByRunIds = vi.fn(async () => [
      agentExecutionStub({ runId: 'r1', agent: 'generator', agentModel: 'm-exec' }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.unattributedScoreCount).toBe(0)
    expect(payload.leaderboard).toHaveLength(1)
    expect(payload.leaderboard[0].model).toBe('m-exec')
  })

  it('generator: counts scores with no resolvable model in unattributedScoreCount', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 50 }), // no model, no AgentExecution
      runScoreStub({ runId: 'r2', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.scoreCount).toBe(2)
    expect(payload.unattributedScoreCount).toBe(1)
    expect(payload.leaderboard).toHaveLength(1)
    expect(payload.leaderboard[0].model).toBe('m-A')
  })

  // Cost is reported PER TEST, and the only denominator used to be
  // `testCaseCount`, which counts tests that RAN. A generate-only run never
  // starts Playwright, so its cost was discarded entirely and the chart
  // reported "no model has both a quality score and a cost" while quality
  // displayed beside it. Scripts generated is the right denominator for a
  // generation-cost figure; executions remain the fallback for rows
  // materialized before the change.
  describe('cost denominator', () => {
    it('reports cost for a generate-only run, which produced no executions at all', async () => {
      stubFindRunScores([
        runScoreStub({ runId: 'r1', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
      ])
      repoMock.findRunMetrics = vi.fn(async () => [
        runMetricsStub({
          runId: 'r1', completedAt: new Date('2026-05-10'),
          testCaseCount: 0, testScriptCount: 3,
          byAgent: { generator: agentRow({ costCents: 30 }) },
        }),
      ])

      const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
      const a = payload.leaderboard.find(r => r.model === 'm-A')!
      expect(a.costCentsPerTest).toBe(10) // 30¢ / 3 scripts, not discarded
      expect(a.qualityPerDollar).toBeCloseTo(60 / (10 / 100), 5)
    })

    it('prefers scripts generated over executions when a run has both', async () => {
      stubFindRunScores([
        runScoreStub({ runId: 'r1', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
      ])
      repoMock.findRunMetrics = vi.fn(async () => [
        runMetricsStub({
          runId: 'r1', completedAt: new Date('2026-05-10'),
          testCaseCount: 2, testScriptCount: 4,
          byAgent: { generator: agentRow({ costCents: 40 }) },
        }),
      ])

      const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
      expect(payload.leaderboard[0].costCentsPerTest).toBe(10) // 40¢ / 4, not / 2
    })

    it('falls back to executions for a row materialized before the script count existed', async () => {
      stubFindRunScores([
        runScoreStub({ runId: 'r1', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
      ])
      repoMock.findRunMetrics = vi.fn(async () => [
        runMetricsStub({
          runId: 'r1', completedAt: new Date('2026-05-10'),
          testCaseCount: 2, testScriptCount: 0,
          byAgent: { generator: agentRow({ costCents: 40 }) },
        }),
      ])

      const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
      expect(payload.leaderboard[0].costCentsPerTest).toBe(20) // 40¢ / 2 executions
    })

    it('contributes no cost sample when a run neither generated nor executed anything', async () => {
      stubFindRunScores([
        runScoreStub({ runId: 'r1', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
      ])
      repoMock.findRunMetrics = vi.fn(async () => [
        runMetricsStub({
          runId: 'r1', completedAt: new Date('2026-05-10'),
          testCaseCount: 0, testScriptCount: 0,
          byAgent: { generator: agentRow({ costCents: 40 }) },
        }),
      ])

      const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
      const a = payload.leaderboard.find(r => r.model === 'm-A')!
      // Quality still reported; cost absent rather than a divide-by-zero.
      expect(a.meanQuality).toBe(60)
      expect(a.costCentsPerTest).toBeNull()
      expect(a.qualityPerDollar).toBeNull()
    })

    it('plots a generate-only run on the cost trend instead of skipping it', async () => {
      stubFindRunScores([
        runScoreStub({ runId: 'r1', testName: 't1', tqi: 60, generatedByModel: 'm-A' }),
      ])
      repoMock.findRunMetrics = vi.fn(async () => [
        runMetricsStub({
          runId: 'r1', completedAt: new Date('2026-05-10'),
          testCaseCount: 0, testScriptCount: 3,
          byAgent: { generator: agentRow({ costCents: 30 }) },
        }),
      ])

      const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
      const trend = payload.costTrends.find(t => t.model === 'm-A')
      expect(trend).toBeDefined()
      expect(trend!.points[0].value).toBe(10)
    })
  })

  it('generator: emits the agent dimension set as box-plot distributions', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, behaviorCorrectness: 4, generatedByModel: 'm-A' }),
      runScoreStub({ runId: 'r1', testName: 't2', tqi: 60, behaviorCorrectness: 2, generatedByModel: 'm-A' }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.dimensions).toEqual([
      'tqi', 'behaviorCorrectness', 'assertionQuality',
      'flakeResistance', 'locatorStrategy', 'maintainability',
    ])
    expect(payload.distributions).toHaveLength(6) // 6 dimensions × 1 model
    const tqi = payload.distributions.find(d => d.dimension === 'tqi')!
    expect(tqi.model).toBe('m-A')
    expect(tqi.count).toBe(2)
    expect(tqi.min).toBe(60)
    expect(tqi.max).toBe(80)
    const bc = payload.distributions.find(d => d.dimension === 'behaviorCorrectness')!
    expect(bc.min).toBe(2)
    expect(bc.max).toBe(4)
  })

  it('generator: builds per-model quality and cost trends bucketed by UTC day', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, generatedByModel: 'm-A', createdAt: new Date('2026-05-10T08:00:00Z') }),
      runScoreStub({ runId: 'r1', testName: 't2', tqi: 60, generatedByModel: 'm-A', createdAt: new Date('2026-05-10T20:00:00Z') }),
      runScoreStub({ runId: 'r2', testName: 't1', tqi: 90, generatedByModel: 'm-A', createdAt: new Date('2026-05-11T08:00:00Z') }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({ runId: 'r1', completedAt: new Date('2026-05-10T12:00:00Z'), testCaseCount: 2,
        byAgent: { generator: agentRow({ costCents: 40 }) } }),
      runMetricsStub({ runId: 'r2', completedAt: new Date('2026-05-11T12:00:00Z'), testCaseCount: 2,
        byAgent: { generator: agentRow({ costCents: 60 }) } }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.qualityTrends).toHaveLength(1)
    expect(payload.qualityTrends[0].model).toBe('m-A')
    expect(payload.qualityTrends[0].points).toEqual([
      { date: '2026-05-10', value: 70 }, // (80 + 60) / 2
      { date: '2026-05-11', value: 90 },
    ])
    expect(payload.costTrends).toHaveLength(1)
    expect(payload.costTrends[0].points).toEqual([
      { date: '2026-05-10', value: 20 }, // 40¢ / 2 tests
      { date: '2026-05-11', value: 30 }, // 60¢ / 2 tests
    ])
  })

  it('leaves cost metrics null when a model\'s runs have no RunMetrics row', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, generatedByModel: 'm-A' }),
    ])
    // findRunMetrics defaults to [] — no cost data for r1.

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    const a = payload.leaderboard[0]
    expect(a.meanQuality).toBe(80)
    expect(a.costCentsPerTest).toBeNull()
    expect(a.tokensPerRun).toBeNull()
    expect(a.durationMsPerRun).toBeNull()
    expect(a.itersPerRun).toBeNull()
    expect(a.qualityPerDollar).toBeNull()
  })

  it('guards against NaN when a byAgent row is missing numeric fields', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, generatedByModel: 'm-A' }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-10'), testCaseCount: 2,
        // Legacy / partial byAgent row — `byAgent` is a Mongoose Mixed
        // map, so an old doc can lack numeric fields.
        byAgent: { generator: { iters: 2 } as unknown as RunMetricsAgentRow },
      }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    const a = payload.leaderboard[0]
    expect(a.itersPerRun).toBe(2) // the one present field still counts
    // Missing fields resolve to null, never NaN.
    expect(a.costCentsPerTest).toBeNull()
    expect(a.tokensPerRun).toBeNull()
    expect(a.durationMsPerRun).toBeNull()
    expect(a.qualityPerDollar).toBeNull()
    expect(payload.costTrends).toEqual([])
  })

  // Zero cost is a legitimate signal (free tier / full cache hit) — it
  // contributes a real 0 to the average; qualityPerDollar still nulls
  // out because the divisor would be zero.
  it('reports costCentsPerTest 0 but qualityPerDollar null when the agent run was free', async () => {
    stubFindRunScores([
      runScoreStub({ runId: 'r1', testName: 't1', tqi: 80, generatedByModel: 'm-A' }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({ runId: 'r1', completedAt: new Date('2026-05-10'), testCaseCount: 1,
        byAgent: { generator: agentRow({ costCents: 0 }) } }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'generator')
    expect(payload.leaderboard[0].costCentsPerTest).toBe(0)
    expect(payload.leaderboard[0].qualityPerDollar).toBeNull()
  })

  it('planner: scores from RunPlanScore, model resolved via AgentExecution, PQI composite', async () => {
    repoMock.findRunPlanScores = vi.fn(async () => [
      runPlanScoreStub({
        runId: 'r1', pqi: 88, objectiveCompletion: 4,
        tests: [{
          testName: 't1',
          evidence: { representativeStep: '', strongestExpect: '' },
          oracleQuality: 3, stepExecutability: 4,
        }],
      }),
    ])
    repoMock.findAgentExecutionsByRunIds = vi.fn(async () => [
      agentExecutionStub({ runId: 'r1', agent: 'planner', agentModel: 'm-plan' }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({ runId: 'r1', completedAt: new Date('2026-05-15'), testCaseCount: 1,
        byAgent: { planner: agentRow({ costCents: 12, totalTokens: 800 }) } }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'planner')
    expect(payload.agent).toBe('planner')
    expect(payload.dimensions[0]).toBe('pqi')
    expect(payload.leaderboard).toHaveLength(1)
    expect(payload.leaderboard[0].model).toBe('m-plan')
    expect(payload.leaderboard[0].meanQuality).toBe(88)
    expect(payload.leaderboard[0].costCentsPerTest).toBe(12) // 12¢ / 1 test
    // The three test-grain dimensions flatten into the distribution.
    expect(payload.distributions.find(d => d.dimension === 'pqi')?.count).toBe(1)
    expect(payload.distributions.find(d => d.dimension === 'oracleQuality')?.count).toBe(1)
  })

  it('planner: samples the objective score once per test on newer plans and once per plan on older ones', async () => {
    repoMock.findRunPlanScores = vi.fn(async () => MIXED_PLAN_REVIEWS)
    repoMock.findAgentExecutionsByRunIds = vi.fn(async () =>
      MIXED_PLAN_REVIEWS.map(p => agentExecutionStub({ runId: p.runId, agent: 'planner', agentModel: 'm-plan' })),
    )
    repoMock.findRunMetrics = vi.fn(async () => [])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'planner')
    const objective = payload.distributions.find(d => d.dimension === 'objectiveCompletion')
    expect(objective?.count).toBe(MIXED_OBJECTIVE_SAMPLES.length)
    expect(objective?.min).toBe(0)
    expect(objective?.max).toBe(4)
    // One PQI per plan; checks once per test (1 + 3 + 2).
    expect(payload.distributions.find(d => d.dimension === 'pqi')?.count).toBe(5)
    expect(payload.distributions.find(d => d.dimension === 'oracleQuality')?.count).toBe(6)
  })

  it('planner: a plan with no AgentExecution row is unattributed (RunPlanScore carries no model)', async () => {
    repoMock.findRunPlanScores = vi.fn(async () => [
      runPlanScoreStub({ runId: 'r1', pqi: 70 }),
    ])
    // No AgentExecution → the planner has no model source at all.

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'planner')
    expect(payload.scoreCount).toBe(1)
    expect(payload.unattributedScoreCount).toBe(1)
    expect(payload.leaderboard).toEqual([])
  })

  it('healer: scores from RunHealScore attributed by healedByModel, HQI composite', async () => {
    repoMock.findRunHealScores = vi.fn(async () => [
      runHealScoreStub({ runId: 'r1', testName: 't1', hqi: 75, healedByModel: 'm-heal' }),
      runHealScoreStub({ runId: 'r1', testName: 't2', hqi: 85, healedByModel: 'm-heal' }),
    ])
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({ runId: 'r1', completedAt: new Date('2026-05-15'), testCaseCount: 2,
        byAgent: { healer: agentRow({ costCents: 30, totalTokens: 500 }) } }),
    ])

    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' }, 'healer')
    expect(payload.agent).toBe('healer')
    expect(payload.dimensions[0]).toBe('hqi')
    expect(payload.leaderboard).toHaveLength(1)
    const h = payload.leaderboard[0]
    expect(h.model).toBe('m-heal')
    expect(h.meanQuality).toBe(80) // (75 + 85) / 2
    expect(h.costCentsPerTest).toBe(15) // 30¢ / 2 tests
    expect(h.tokensPerRun).toBe(500)
  })

  it('defaults to the generator agent and returns an empty payload with no scores', async () => {
    const payload = await getModelComparisonCharts({ workspaceId: 'ws-test' })
    expect(payload.agent).toBe('generator')
    expect(payload.scoreCount).toBe(0)
    expect(payload.unattributedScoreCount).toBe(0)
    expect(payload.leaderboard).toEqual([])
    expect(payload.distributions).toEqual([])
    expect(payload.qualityTrends).toEqual([])
    expect(payload.costTrends).toEqual([])
  })

  it('throws on an unknown agent rather than returning a half-built payload', async () => {
    // The route validates `?agent=`; this guards the service layer
    // against a future caller violating the typed contract.
    await expect(
      getModelComparisonCharts({ workspaceId: 'ws-test' }, 'bogus' as unknown as ModelComparisonAgent),
    ).rejects.toThrow(/unknown agent/)
  })
})

describe('getPlanQualityCharts', () => {
  function planScoreStub(args: {
    runId: string
    pqi: number
    objectiveCompletion: number
    tests?: Array<{ oracleQuality: number; stepExecutability: number }>
    flags?: Partial<{ testWithNoExpects: number; outcomeStepMissingExpect: number; weakExpect: number; duplicateTestNames: number; missingFixtureForRole: number }>
    createdAt?: Date
  }) {
    return {
      _id: `id-${args.runId}`,
      runId: args.runId,
      workspaceId: 'ws-test',
      evidence: { requestSummary: '', objectiveEvidence: '' },
      pqi: args.pqi,
      objectiveCompletion: args.objectiveCompletion,
      tests: (args.tests ?? []).map((t, i) => ({
        testName: `t${i}`,
        evidence: { representativeStep: '', strongestExpect: '' },
        oracleQuality: t.oracleQuality,
        stepExecutability: t.stepExecutability,
      })),
      flags: {
        testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0,
        duplicateTestNames: 0, missingFixtureForRole: 0,
        ...args.flags,
      },
      schemaVersion: 1,
      createdAt: args.createdAt ?? new Date('2026-05-19T00:00:00Z'),
    } as any
  }

  beforeEach(() => {
    ;(repoMock.findRunPlanScores as any).mockReset()
    ;(repoMock.findRunPlanScores as any).mockResolvedValue([])
  })

  it('returns empty payload + null radar when no plan scores exist', async () => {
    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })
    expect(out.pqiTrend).toEqual([])
    expect(out.radar).toBeNull()
    expect(out.distribution.every(b => b.count === 0)).toBe(true)
    expect(out.flagRate).toEqual([])
    expect(out.totalPlans).toBe(0)
  })

  it('averages objectiveCompletion over all rows in the window', async () => {
    ;(repoMock.findRunPlanScores as any).mockResolvedValue([
      planScoreStub({ runId: 'r1', pqi: 80, objectiveCompletion: 3 }),
      planScoreStub({ runId: 'r2', pqi: 70, objectiveCompletion: 3 }),
      planScoreStub({ runId: 'r3', pqi: 60, objectiveCompletion: 2 }),
    ])

    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })

    expect(out.radar).not.toBeNull()
    // objectiveCompletion averaged over ALL 3: (3+3+2)/3 = 2.67
    expect(out.radar!.objectiveCompletion).toBe(2.67)
    expect(out.totalPlans).toBe(3)
  })

  it('averages the objective score one sample per test on newer plans and one per plan on older ones', async () => {
    ;(repoMock.findRunPlanScores as any).mockResolvedValue(MIXED_PLAN_REVIEWS)
    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })
    // (2 + 4 + 0 + 3 + 3 + 1) / 6 = 2.17. The empty newer plan adds nothing.
    const mean = MIXED_OBJECTIVE_SAMPLES.reduce((a, b) => a + b, 0) / MIXED_OBJECTIVE_SAMPLES.length
    expect(out.radar!.objectiveCompletion).toBe(Math.round(mean * 100) / 100)
    expect(out.radar!.objectiveCompletion).toBe(2.17)
    expect(out.totalPlans).toBe(5)
  })

  it('aggregates per-test dims across all tests across all rows', async () => {
    ;(repoMock.findRunPlanScores as any).mockResolvedValue([
      planScoreStub({
        runId: 'r1', pqi: 80, objectiveCompletion: 3,
        tests: [{ oracleQuality: 4, stepExecutability: 3 }, { oracleQuality: 4, stepExecutability: 3 }],
      }),
      planScoreStub({
        runId: 'r2', pqi: 60, objectiveCompletion: 2,
        tests: [{ oracleQuality: 2, stepExecutability: 1 }],
      }),
    ])

    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })
    // oracleQuality averaged over 3 tests: (4+4+2)/3 = 3.33
    expect(out.radar!.oracleQuality).toBe(3.33)
    // stepExecutability: (3+3+1)/3 = 2.33
    expect(out.radar!.stepExecutability).toBe(2.33)
  })

  it('buckets pqi distribution into 10-point bins; 100 collapses into top bucket', async () => {
    ;(repoMock.findRunPlanScores as any).mockResolvedValue([
      planScoreStub({ runId: 'r1', pqi: 5, objectiveCompletion: 1 }),
      planScoreStub({ runId: 'r2', pqi: 50, objectiveCompletion: 2 }),
      planScoreStub({ runId: 'r3', pqi: 100, objectiveCompletion: 4 }),
    ])

    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })
    expect(out.distribution[0].count).toBe(1) // bucket 0 → pqi 5
    expect(out.distribution[5].count).toBe(1) // bucket 50 → pqi 50
    expect(out.distribution[9].count).toBe(1) // bucket 90 → pqi 100 collapses
  })

  it('sums flag counts per UTC day', async () => {
    ;(repoMock.findRunPlanScores as any).mockResolvedValue([
      planScoreStub({
        runId: 'r1', pqi: 70, objectiveCompletion: 3,
        flags: { weakExpect: 2, duplicateTestNames: 1 },
        createdAt: new Date('2026-05-18T12:00:00Z'),
      }),
      planScoreStub({
        runId: 'r2', pqi: 60, objectiveCompletion: 2,
        flags: { weakExpect: 1 },
        createdAt: new Date('2026-05-18T14:00:00Z'),
      }),
      planScoreStub({
        runId: 'r3', pqi: 80, objectiveCompletion: 3,
        flags: { missingFixtureForRole: 1 },
        createdAt: new Date('2026-05-19T10:00:00Z'),
      }),
    ])

    const out = await getPlanQualityCharts({ workspaceId: 'ws-test' })
    expect(out.flagRate).toHaveLength(2)
    expect(out.flagRate[0]).toMatchObject({ date: '2026-05-18', weakExpect: 3, duplicateTestNames: 1, totalPlans: 2 })
    expect(out.flagRate[1]).toMatchObject({ date: '2026-05-19', missingFixtureForRole: 1, totalPlans: 1 })
  })
})

describe('getHealQualityCharts', () => {
  function healScoreStub(args: {
    runId: string
    testName?: string
    hqi: number
    intentPreservation?: number
    repairCorrectness?: number
    oraclePreservation?: number
    patchMinimality?: number
    deltaFlags?: Partial<{
      introducedEmptyAssertion: boolean
      introducedUrlRegexOr: boolean
      introducedSilentSkipGuard: boolean
      introducedWholePageVisible: boolean
      introducedYesNoCheck: boolean
      testRemovedOrSkipped: boolean
      assertionCountDelta: number
      healedTestPassed: boolean
    }>
    createdAt?: Date
  }) {
    return {
      _id: `id-${args.runId}-${args.testName ?? 't0'}`,
      runId: args.runId,
      testName: args.testName ?? 't0',
      workspaceId: 'ws-test',
      evidence: {
        failureContext: '', repairEvidence: '', intentEvidence: '',
        oracleEvidence: '', patchEvidence: '',
      },
      intentPreservation: args.intentPreservation ?? 3,
      repairCorrectness: args.repairCorrectness ?? 3,
      oraclePreservation: args.oraclePreservation ?? 3,
      patchMinimality: args.patchMinimality ?? 3,
      hqi: args.hqi,
      deltaFlags: {
        introducedEmptyAssertion: false,
        introducedUrlRegexOr: false,
        introducedSilentSkipGuard: false,
        introducedWholePageVisible: false,
        testRemovedOrSkipped: false,
        assertionCountDelta: 0,
        healedTestPassed: true,
        ...args.deltaFlags,
      },
      schemaVersion: 1,
      createdAt: args.createdAt ?? new Date('2026-05-19T00:00:00Z'),
    } as any
  }

  beforeEach(() => {
    ;(repoMock.findRunHealScores as any).mockReset()
    ;(repoMock.findRunHealScores as any).mockResolvedValue([])
  })

  it('counts heals that added a yes-or-no check per day', async () => {
    ;(repoMock.findRunHealScores as any).mockResolvedValue([
      healScoreStub({ runId: 'r1', testName: 'a', hqi: 60, deltaFlags: { introducedYesNoCheck: true } }),
      healScoreStub({ runId: 'r1', testName: 'b', hqi: 60 }),
    ])
    const [day] = (await getHealQualityCharts({ workspaceId: 'ws-test' })).flagRate
    expect(day).toMatchObject({ introducedYesNoCheck: 1, totalHeals: 2 })
  })

  it('returns empty payload + null radar when no heal scores exist', async () => {
    const out = await getHealQualityCharts({ workspaceId: 'ws-test' })
    expect(out.hqiTrend).toEqual([])
    expect(out.radar).toBeNull()
    expect(out.distribution.every(b => b.count === 0)).toBe(true)
    expect(out.flagRate).toEqual([])
    expect(out.totalHeals).toBe(0)
  })

  it('averages every dimension over all rows in the window (4 fixed dimensions)', async () => {
    ;(repoMock.findRunHealScores as any).mockResolvedValue([
      healScoreStub({ runId: 'r1', hqi: 80, intentPreservation: 4, repairCorrectness: 4 }),
      healScoreStub({ runId: 'r2', hqi: 70, intentPreservation: 3, repairCorrectness: 3 }),
      healScoreStub({ runId: 'r3', hqi: 60, intentPreservation: 2, repairCorrectness: 2 }),
    ])

    const out = await getHealQualityCharts({ workspaceId: 'ws-test' })

    expect(out.radar).not.toBeNull()
    // intentPreservation averaged over ALL 3: (4+3+2)/3 = 3
    expect(out.radar!.intentPreservation).toBe(3)
    // repairCorrectness averaged over ALL 3: (4+3+2)/3 = 3
    expect(out.radar!.repairCorrectness).toBe(3)
    expect(out.totalHeals).toBe(3)
  })

  it('sorts hqiTrend oldest-first by audit createdAt', async () => {
    ;(repoMock.findRunHealScores as any).mockResolvedValue([
      healScoreStub({ runId: 'r3', hqi: 60, createdAt: new Date('2026-05-20T00:00:00Z') }),
      healScoreStub({ runId: 'r1', hqi: 80, createdAt: new Date('2026-05-18T00:00:00Z') }),
      healScoreStub({ runId: 'r2', hqi: 70, createdAt: new Date('2026-05-19T00:00:00Z') }),
    ])

    const out = await getHealQualityCharts({ workspaceId: 'ws-test' })
    expect(out.hqiTrend.map(p => p.runId)).toEqual(['r1', 'r2', 'r3'])
  })

  it('buckets hqi distribution into 10-point bins; 100 collapses into top bucket', async () => {
    ;(repoMock.findRunHealScores as any).mockResolvedValue([
      healScoreStub({ runId: 'r1', hqi: 5 }),
      healScoreStub({ runId: 'r2', hqi: 50 }),
      healScoreStub({ runId: 'r3', hqi: 100 }),
    ])

    const out = await getHealQualityCharts({ workspaceId: 'ws-test' })
    expect(out.distribution[0].count).toBe(1) // bucket 0 → hqi 5
    expect(out.distribution[5].count).toBe(1) // bucket 50 → hqi 50
    expect(out.distribution[9].count).toBe(1) // bucket 90 → hqi 100 collapses
  })

  it('sums delta-flag counts per UTC day; derives healedTestReRunFailed from !healedTestPassed', async () => {
    ;(repoMock.findRunHealScores as any).mockResolvedValue([
      healScoreStub({
        runId: 'r1', hqi: 70,
        deltaFlags: { introducedEmptyAssertion: true, healedTestPassed: false },
        createdAt: new Date('2026-05-18T12:00:00Z'),
      }),
      healScoreStub({
        runId: 'r2', hqi: 60,
        deltaFlags: { introducedUrlRegexOr: true, testRemovedOrSkipped: true, healedTestPassed: true },
        createdAt: new Date('2026-05-18T14:00:00Z'),
      }),
      healScoreStub({
        runId: 'r3', hqi: 80,
        deltaFlags: { introducedSilentSkipGuard: true, introducedWholePageVisible: true, healedTestPassed: false },
        createdAt: new Date('2026-05-19T10:00:00Z'),
      }),
    ])

    const out = await getHealQualityCharts({ workspaceId: 'ws-test' })
    expect(out.flagRate).toHaveLength(2)
    expect(out.flagRate[0]).toMatchObject({
      date: '2026-05-18',
      introducedEmptyAssertion: 1,
      introducedUrlRegexOr: 1,
      testRemovedOrSkipped: 1,
      healedTestReRunFailed: 1,
      totalHeals: 2,
    })
    expect(out.flagRate[1]).toMatchObject({
      date: '2026-05-19',
      introducedSilentSkipGuard: 1,
      introducedWholePageVisible: 1,
      healedTestReRunFailed: 1,
      totalHeals: 1,
    })
  })
})

describe('run/agent/model filter helpers', () => {
  it('decodeRunType maps the single URL value to { runType, isResume }', () => {
    expect(decodeRunType('discovery')).toEqual({ runType: 'discovery', isResume: false })
    expect(decodeRunType('discovery_resume')).toEqual({ runType: 'discovery', isResume: true })
    expect(decodeRunType('replay')).toEqual({ runType: 'replay' })
    expect(decodeRunType('garbage')).toEqual({})
  })

  it('RUN_AGENTS is the in-run agents incl. the dedup judge (no scanner/proposer)', () => {
    // 'dedupJudge' is here so the dedup judge's LLM spend attributes to
    // a distinct agent row rather than merging into the planner.
    expect([...RUN_AGENTS]).toEqual(['planner', 'generator', 'healer', 'extractor', 'auditor', 'dedupJudge'])
  })

  it('getDistinctModelsForPicker passes the scope but never a modelSpec (no self-trap)', async () => {
    ;(repoMock.distinctModelSpecs as ReturnType<typeof vi.fn>).mockResolvedValue(['anthropic:claude', 'gpt-5.4-mini'])
    const out = await getDistinctModelsForPicker({
      applicationId: 'app-1', runType: 'replay', agent: 'generator',
    })
    expect(out).toEqual(['anthropic:claude', 'gpt-5.4-mini'])
    const arg = (repoMock.distinctModelSpecs as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(arg.applicationId).toBe('app-1')
    expect(arg.runType).toBe('replay')
    expect(arg.agent).toBe('generator')
    expect('modelSpec' in arg).toBe(false)
  })
})

describe('row-level Model filter on quality charts', () => {
  const mkScore = (runId: string, tqi: number) => ({
    runId, tqi,
    behaviorCorrectness: 3, assertionQuality: 3, flakeResistance: 3,
    locatorStrategy: 3, maintainability: 3,
    antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false },
    createdAt: new Date('2026-05-19T12:00:00Z'),
  })
  const mkPlan = (runId: string) => ({
    runId, pqi: 70, objectiveCompletion: 4, tests: [],
    flags: {
      testWithNoExpects: 0, outcomeStepMissingExpect: 0, weakExpect: 0,
      duplicateTestNames: 0, missingFixtureForRole: 0,
    },
    createdAt: new Date('2026-05-19T12:00:00Z'),
  })

  it('resolveModelScopeRunIds: undefined without a model, queries the repo with one', async () => {
    expect(await resolveModelScopeRunIds({})).toBeUndefined()
    repoMock.distinctRunIdsForModel = vi.fn(async () => ['run-9'])
    expect(await resolveModelScopeRunIds({ modelSpec: 'm1' })).toEqual(['run-9'])
    expect(repoMock.distinctRunIdsForModel).toHaveBeenCalledWith(
      expect.objectContaining({ modelSpec: 'm1' }),
    )
  })

  it('getQualityCharts pushes the generator model to the DB and rebuilds the TQI trend from the filtered scores', async () => {
    // Run-level mean is deliberately stale (50); the model-filtered scores
    // mean 80, and the trend must reflect the FILTERED population.
    repoMock.findRunMetrics = vi.fn(async () => [
      { runId: 'run-1', completedAt: new Date('2026-05-19T12:00:00Z'), tqi: { mean: 50 } } as never,
    ])
    const findRunScores = vi.fn(async () => [mkScore('run-1', 90), mkScore('run-1', 70)] as never)
    repoMock.findRunScores = findRunScores
    const charts = await getQualityCharts({ modelSpec: 'm1' })
    expect(findRunScores).toHaveBeenCalledWith(expect.objectContaining({ generatedByModel: 'm1' }))
    expect(charts.tqiTrend).toEqual([expect.objectContaining({ runId: 'run-1', tqi: 80 })])
  })

  it('getQualityCharts counts whole-page visible checks per day beside the other flags', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [] as never)
    const flagged = { ...mkScore('run-1', 40), antiPatterns: { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: true } }
    repoMock.findRunScores = vi.fn(async () => [flagged, mkScore('run-1', 70)] as never)
    const charts = await getQualityCharts({})
    expect(charts.antiPatternRate).toEqual([
      { date: '2026-05-19', emptyAssertion: 0, urlRegexOr: 0, silentSkipGuard: 0, wholePageVisible: 1, cantFail: 0, caughtCheck: 0, signInPageCheck: 0, yesNoCheck: 0, totalTests: 2 },
    ])
  })

  it('getQualityCharts counts the three newer flags per day', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [] as never)
    const flags = { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false }
    repoMock.findRunScores = vi.fn(async () => [
      { ...mkScore('run-1', 40), antiPatterns: { ...flags, cantFail: true, caughtCheck: true, signInPageCheck: false } },
      { ...mkScore('run-1', 40), antiPatterns: { ...flags, cantFail: false, caughtCheck: false, signInPageCheck: true } },
    ] as never)
    const [day] = (await getQualityCharts({})).antiPatternRate
    expect(day).toMatchObject({ cantFail: 1, caughtCheck: 1, signInPageCheck: 1, totalTests: 2 })
  })

  it('getQualityCharts counts yes-or-no checks per day', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [] as never)
    const flags = { emptyAssertion: false, urlRegexOr: false, silentSkipGuard: false, wholePageVisible: false, cantFail: false, caughtCheck: false, signInPageCheck: false }
    repoMock.findRunScores = vi.fn(async () => [
      { ...mkScore('run-1', 40), antiPatterns: { ...flags, yesNoCheck: true } },
      { ...mkScore('run-1', 40), antiPatterns: { ...flags, yesNoCheck: false } },
    ] as never)
    const [day] = (await getQualityCharts({})).antiPatternRate
    expect(day).toMatchObject({ yesNoCheck: 1, totalTests: 2 })
  })

  it('getHealQualityCharts pushes the healer model to the DB', async () => {
    const findRunHealScores = vi.fn(async () => [] as never)
    repoMock.findRunHealScores = findRunHealScores
    await getHealQualityCharts({ modelSpec: 'm1' })
    expect(findRunHealScores).toHaveBeenCalledWith(expect.objectContaining({ healedByModel: 'm1' }))
  })

  it('getPlanQualityCharts pre-narrows by runIds and keeps only the runs whose PLANNER used the model', async () => {
    repoMock.distinctRunIdsForModel = vi.fn(async () => ['run-1', 'run-2'])
    const findRunPlanScores = vi.fn(async () => [mkPlan('run-1'), mkPlan('run-2')] as never)
    repoMock.findRunPlanScores = findRunPlanScores
    repoMock.findAgentExecutionsByRunIds = vi.fn(async () =>
      [{ runId: 'run-1', agent: 'planner', agentModel: 'm1' }] as never,
    )
    const charts = await getPlanQualityCharts({ modelSpec: 'm1' })
    expect(findRunPlanScores).toHaveBeenCalledWith(
      expect.objectContaining({ runIds: ['run-1', 'run-2'] }),
    )
    // run-2 has no planner exec for m1 (Unknown) → dropped; only run-1 remains.
    expect(charts.pqiTrend.map(p => p.runId)).toEqual(['run-1'])
  })
})

// Regression guard. Pass rate and cost-per-test ask different
// questions, and only cost changed denominators. Pass rate is
// "of the tests that RAN, how many passed" — it must keep dividing by
// `testCaseCount` (executions) and must NOT adopt the cost denominator.
// Without this, a later change routing pass rate through the shared
// helper would silently divide passes by scripts generated.
describe('getEfficiencyCharts — pass rate is unaffected by the cost denominator', () => {
  it('divides passes by tests executed, not by scripts generated', async () => {
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-10'),
        testCaseCount: 4, testsPassed: 3,
        // Deliberately different from testCaseCount: if pass rate ever
        // adopted this it would read 0.375 instead of 0.75.
        testScriptCount: 8,
        totalCostCents: 40,
      }),
    ])

    const charts = await getEfficiencyCharts({ workspaceId: 'ws-test' })
    expect(charts.passRateVsCost).toHaveLength(1)
    expect(charts.passRateVsCost[0].passRate).toBe(0.75)
    expect(charts.passRateVsCost[0].testCount).toBe(4)
  })

  it('omits a run that executed nothing, even though it generated scripts', async () => {
    // A generate-only run has no pass rate to report — it ran no tests.
    // It DOES now report cost on the model leaderboard; these are
    // separate surfaces and this one correctly stays empty.
    repoMock.findRunMetrics = vi.fn(async () => [
      runMetricsStub({
        runId: 'r1', completedAt: new Date('2026-05-10'),
        testCaseCount: 0, testsPassed: 0, testScriptCount: 3, totalCostCents: 30,
      }),
    ])

    const charts = await getEfficiencyCharts({ workspaceId: 'ws-test' })
    expect(charts.passRateVsCost).toHaveLength(0)
  })
})
