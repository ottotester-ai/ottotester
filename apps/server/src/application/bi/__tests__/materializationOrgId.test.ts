/**
 * Tests that `materializeRunMetrics` denormalizes `orgId` onto the
 * `RunMetrics` rollup it writes.
 *
 * The org-level billing reconciliation in later phases reads `orgId`
 * straight off `RunMetrics`; this test pins the write-time half of
 * that contract — the orchestrator passes `orgId` in
 * `MaterializationInputs`, and the materializer must thread it
 * through to `writeRunMetrics`.
 *
 * Mocks the three out-of-process deps (`getMetricsRepository`,
 * `RunExecutionSummary`, the auditor scores service) and drives a
 * real (empty) `TokenTracker` — the token aggregation isn't under
 * test here, only the identity field plumbing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    writeRunMetrics,
    listModelPricing: async () => [],
  }),
}))

// `RunExecutionSummary.findOne(...)` is used as a Mongoose query —
// `.findOne(...).lean(...).exec()` — so the mock returns a chainable
// query stub, not a bare Promise. `null` summary is fine: the
// materializer emits a rollup with zeroed test outcomes.
vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({
      lean: () => ({
        exec: async () => null,
      }),
    }),
  },
}))

// The materializer reads the run doc's `semanticDedup` counters.
// Mock the chainable findById→select→lean→exec to return null (no dedup
// activity) so this unit test (no live Mongo) doesn't buffer/hang.
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }),
  },
}))

// `fetchScoresForRun` feeds the optional TQI summary. An empty
// summary (`testCount: 0`) leaves `tqi` undefined — fine, TQI isn't
// under test here.
vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({
    summary: { testCount: 0, tqi: 0, perDimension: {} },
  }),
}))

const { materializeRunMetrics } = await import('../materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe('materializeRunMetrics — orgId', () => {
  it('threads orgId from MaterializationInputs into the written RunMetrics doc', async () => {
    await materializeRunMetrics({
      runId: 'run-1',
      workspaceId: 'ws-1',
      orgId: 'org-42',
      startedAt: new Date(0),
      completedAt: new Date(1_000),
      tokenTracker: new TokenTracker(),
      log: () => {},
    })

    expect(writeRunMetrics).toHaveBeenCalledTimes(1)
    const written = writeRunMetrics.mock.calls[0]![0]
    expect(written.orgId).toBe('org-42')
    // workspaceId still carried alongside — orgId is additive, not a swap.
    expect(written.workspaceId).toBe('ws-1')
  })

  it('stamps modelSpecs/runAgents from the byModel/byAgent keys, dropping unknown', async () => {
    const tt = new TokenTracker()
    const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
    tt.record(1, usage, { agent: 'planner', model: 'anthropic:claude-3-5-sonnet' })
    tt.record(1, usage, { agent: 'generator', model: 'gpt-5.4-mini' })
    tt.record(1, usage, {}) // no agent/model → byAgent['unknown'], must be dropped

    await materializeRunMetrics({
      runId: 'run-2',
      workspaceId: 'ws-1',
      orgId: 'org-1',
      startedAt: new Date(0),
      completedAt: new Date(1_000),
      tokenTracker: tt,
      log: () => {},
    })

    const written = writeRunMetrics.mock.calls[0]![0]
    expect([...(written.runAgents as string[])].sort()).toEqual(['generator', 'planner'])
    expect([...(written.modelSpecs as string[])].sort()).toEqual([
      'anthropic:claude-3-5-sonnet', 'gpt-5.4-mini',
    ])
  })
})
