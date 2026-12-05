/**
 * An agent's cost provenance, folded from its tuples.
 *
 * `byAgent.costSource` can only be computed at materialization. The
 * per-(agent, model) tuples collapse to agent totals immediately after,
 * and `byAgent.modelSpec` keeps only the model that produced the most
 * completion tokens, so once the fold is done the answer is gone. A test
 * one layer up could not tell a correct fold from a missing one.
 *
 * A REAL `TokenTracker` and a REAL `computeRunCostCents`, matching
 * `materializationReportedCost.test.ts`. A mocked tracker cannot drop a
 * field the real one sets, and a stubbed pricing function would mock away
 * the exact decision under test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

/** A rate card that prices the estimated model and says nothing about the
 * billed one, so the two are distinguishable in the output. */
const pricingRows = [
  {
    namePattern: 'openai:gpt-5.4-mini',
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 500,
  },
]

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/infrastructure/bi/index.js')
  return {
    ...actual,
    getMetricsRepository: () => ({ writeRunMetrics, listModelPricing: async () => pricingRows }),
  }
})

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: { findOne: () => ({ lean: () => ({ exec: async () => null }) }) },
}))
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: { findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }) },
}))
vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({ summary: { testCount: 0, tqi: 0, perDimension: {} } }),
}))

const { materializeRunMetrics } = await import('../materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

const BILLED = 'openrouter:anthropic/claude-haiku-4-5'
const ESTIMATED = 'openai:gpt-5.4-mini'

const base = {
  workspaceId: 'ws-1',
  orgId: 'org-1',
  startedAt: new Date(0),
  completedAt: new Date(1_000),
  log: () => {},
}

/** One call's normalized usage. Passing `reportedCostCents` is what makes
 * the seller the source; omitting it forces the rate card. */
const usage = (reportedCostCents?: number) => ({
  promptTokens: 1_000_000,
  completionTokens: 1_000_000,
  totalTokens: 2_000_000,
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  ...(reportedCostCents !== undefined ? { reportedCostCents } : {}),
})

async function materialize(tracker: InstanceType<typeof TokenTracker>) {
  await materializeRunMetrics({ ...base, runId: 'run-1', tokenTracker: tracker })
  return writeRunMetrics.mock.calls[0]![0] as {
    byAgent: Record<string, { costCents: number; costSource?: string }>
    byModel: Record<string, { costSource?: string }>
  }
}

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe("an agent's cost provenance", () => {
  it('is reported when every model it used was billed', async () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'planner', model: BILLED })

    expect((await materialize(tracker)).byAgent.planner!.costSource).toBe('reported')
  })

  it('is estimated when nobody billed', async () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(), { agent: 'planner', model: ESTIMATED })

    expect((await materialize(tracker)).byAgent.planner!.costSource).toBe('estimated')
  })

  it('is mixed when one model billed and another did not', async () => {
    // The case the three-state exists for, and the one the drill-down
    // shows. Collapsing this to `estimated` would understate an agent
    // whose spend was mostly a real charge.
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'generator', model: BILLED })
    tracker.recordCall(2, usage(), { agent: 'generator', model: ESTIMATED })

    expect((await materialize(tracker)).byAgent.generator!.costSource).toBe('mixed')
  })

  it('stays mixed however many further tuples agree with one side', async () => {
    // Once mixed, mixed. A third billed call must not tip a genuinely
    // mixed agent back to `reported`.
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'generator', model: BILLED })
    tracker.recordCall(2, usage(), { agent: 'generator', model: ESTIMATED })
    tracker.recordCall(3, usage(50), { agent: 'generator', model: BILLED })

    expect((await materialize(tracker)).byAgent.generator!.costSource).toBe('mixed')
  })

  it('answers per agent, not per run', async () => {
    // Two agents in one run can differ, and a run-level answer would hide
    // that from the table that shows them side by side.
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'planner', model: BILLED })
    tracker.recordCall(2, usage(), { agent: 'generator', model: ESTIMATED })

    const written = await materialize(tracker)
    expect(written.byAgent.planner!.costSource).toBe('reported')
    expect(written.byAgent.generator!.costSource).toBe('estimated')
  })

  it('leaves the model row at two states', async () => {
    // `mixed` is an agent-level answer only. A model row describes one
    // model, which was either billed or worked out.
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'generator', model: BILLED })
    tracker.recordCall(2, usage(), { agent: 'generator', model: ESTIMATED })

    const written = await materialize(tracker)
    expect(written.byModel[BILLED]!.costSource).toBe('reported')
    expect(written.byModel[ESTIMATED]!.costSource).toBe('estimated')
  })
})
