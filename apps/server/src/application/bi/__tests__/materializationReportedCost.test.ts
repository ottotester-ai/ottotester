/**
 * A seller-reported cost surviving the whole way to `RunMetrics`.
 *
 * This is the path the issue review flagged as most likely to regress,
 * and for good reason: it is the one the original defect lived on.
 * Billing reads `RunMetrics.totalCostCents`, and `materializeRunMetrics`
 * rebuilds every agent-and-model total from the rate card. So a real
 * charge could be recorded correctly at one end, ignored at the other,
 * and every unit test in between would still pass.
 *
 * Two deliberate choices about what is real here.
 *
 * A REAL `TokenTracker`, mirroring `materializationAgentRows.test.ts`.
 * A mocked tracker cannot drop a field the real one sets, and fields
 * quietly not being set is the entire failure mode.
 *
 * A REAL `computeRunCostCents`, unlike the sibling tests, which stub it.
 * Stubbing it here would mock away the exact join under test: whether
 * the reported figure reaches the pricing function and comes back
 * untouched rather than recomputed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

/** A rate card that would price this model at a very different number,
 * so a recomputed cost is instantly distinguishable from a reported one. */
const pricingRows = [
  {
    namePattern: 'openrouter:anthropic/claude-haiku-4-5',
    provider: null,
    inputCentsPer1M: 100,
    outputCentsPer1M: 500,
  },
]

vi.mock('@server/infrastructure/bi/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@server/infrastructure/bi/index.js')
  return {
    ...actual,
    getMetricsRepository: () => ({
      writeRunMetrics,
      listModelPricing: async () => pricingRows,
    }),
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

const MODEL = 'openrouter:anthropic/claude-haiku-4-5'

const base = {
  workspaceId: 'ws-1',
  orgId: 'org-1',
  startedAt: new Date(0),
  completedAt: new Date(1_000),
  log: () => {},
}

/** One call's already-normalized usage, as the LLM gate hands it to the
 * sink. A million tokens each way, so the rate card would say 600¢. */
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
    totalCostCents: number
    byModel: Record<string, { costCents: number; costSource?: string }>
  }
}

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe('a reported cost reaching RunMetrics', () => {
  it('is written verbatim, not recomputed from the rate card', async () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'planner', model: MODEL })

    const written = await materialize(tracker)
    // The rate card says 600¢ for these tokens. The seller said 137¢.
    expect(written.totalCostCents).toBe(137)
    expect(written.byModel[MODEL]!.costCents).toBe(137)
    expect(written.byModel[MODEL]!.costSource).toBe('reported')
  })

  it('falls back to the rate card, and says so, when nobody reported', async () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(), { agent: 'planner', model: MODEL })

    const written = await materialize(tracker)
    expect(written.totalCostCents).toBe(600)
    expect(written.byModel[MODEL]!.costSource).toBe('estimated')
  })

  it('falls back wholesale when only some calls reported', async () => {
    // A partial sum understates. Half a real number is worse than an
    // honest estimate, so the whole tuple goes to the rate card.
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage(137), { agent: 'planner', model: MODEL })
    tracker.recordCall(2, usage(), { agent: 'planner', model: MODEL })

    const written = await materialize(tracker)
    expect(written.byModel[MODEL]!.costSource).toBe('estimated')
    expect(written.totalCostCents).not.toBe(137)
  })

  it('sums several reported calls before rounding once', async () => {
    // Each call is well under a cent. Rounding per call would record
    // three zeroes; rounding once per tuple records 2¢.
    const tracker = new TokenTracker()
    for (let i = 0; i < 3; i++) tracker.recordCall(i, usage(0.6), { agent: 'planner', model: MODEL })

    expect((await materialize(tracker)).totalCostCents).toBe(2)
  })
})
