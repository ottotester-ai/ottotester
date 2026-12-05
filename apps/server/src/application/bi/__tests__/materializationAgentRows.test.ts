/**
 * What the per-agent rollup says about each agent.
 *
 * The run drill-down renders `byAgent` more or less verbatim, so the
 * three things it used to state without having measured are all decided
 * here:
 *
 *   - `durationMs` — recorded for two agents out of five, so the table
 *     showed the generator at 460s beside three agents at `0.0s`, and a
 *     zero reads as *instant*, not *not measured*.
 *   - `modelSpec` — the tuples know which model each agent used, and the
 *     collapse to agent totals threw it away, so the model column fell
 *     back to agent-execution rows and showed a dash for anything
 *     without one.
 *   - the `unknown` row — embedding spend arrived with no agent and the
 *     tracker's `agent || 'unknown'` fallback named it.
 *
 * Mocks mirror `materializationTestScriptCount.test.ts` — same three
 * out-of-process deps, driven by a REAL `TokenTracker`. Real, because a
 * mocked tracker can't drop a field the real one sets, and the whole
 * defect was fields quietly not being set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    writeRunMetrics,
    listModelPricing: async () => [],
  }),
}))

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({ lean: () => ({ exec: async () => null }) }),
  },
}))

vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }),
  },
}))

vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({
    summary: { testCount: 0, tqi: 0, perDimension: {} },
  }),
}))

const { materializeRunMetrics } = await import('../materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')
const { EMBEDDING_AGENT } = await import('@server/infrastructure/embed/index.js')

const base = {
  workspaceId: 'ws-1',
  orgId: 'org-1',
  startedAt: new Date(0),
  completedAt: new Date(1_000),
  log: () => {},
}

/** One completed LLM call's worth of usage, in the tracker's raw intake
 * shape. Only the completion count varies across these tests — it is
 * what picks an agent's representative model. */
const usage = (completion: number) => ({
  prompt_tokens: 100,
  completion_tokens: completion,
  total_tokens: 100 + completion,
})

type AgentRows = Record<string, { durationMs: number; modelSpec?: string; completionTokens: number }>

async function materializeWith(tracker: InstanceType<typeof TokenTracker>): Promise<AgentRows> {
  await materializeRunMetrics({ ...base, runId: 'run-1', tokenTracker: tracker })
  return writeRunMetrics.mock.calls[0]![0].byAgent as AgentRows
}

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe('per-agent durations', () => {
  it('records the duration an agent reported', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'healer', model: 'openai:gpt-5' })
    tracker.recordAgentDuration('healer', 4_200)

    expect((await materializeWith(tracker)).healer!.durationMs).toBe(4_200)
  })

  it('leaves an agent that reported none at zero, which the table renders as a dash', async () => {
    // The honest state for an older run and for an agent with tool
    // calls but no span. It must NOT be dressed up as a real number.
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'auditor', model: 'openai:gpt-5' })

    expect((await materializeWith(tracker)).auditor!.durationMs).toBe(0)
  })

  it('gives an agent that never ran no row at all, rather than a row of zeros', async () => {
    // A row of zeros would say the healer ran and did nothing; no row
    // says it never ran. The drill-down's heal card reads exactly this
    // to tell those two apart.
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'planner', model: 'openai:gpt-5' })

    expect((await materializeWith(tracker)).healer).toBeUndefined()
  })
})

describe('the representative model per agent', () => {
  it('keeps the model an agent used', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'planner', model: 'openai:gpt-5' })

    expect((await materializeWith(tracker)).planner!.modelSpec).toBe('openai:gpt-5')
  })

  it('picks the one that produced the most output when an agent used two', async () => {
    // An agent can legitimately switch models mid-run (a retry on a
    // fallback, an org override). One representative is more useful in a
    // dense table than a list; the rule is fixed so it is not reinvented.
    const tracker = new TokenTracker()
    tracker.record(1, usage(10), { agent: 'generator', model: 'openai:gpt-5' })
    tracker.record(2, usage(900), { agent: 'generator', model: 'anthropic:claude-opus-5' })

    expect((await materializeWith(tracker)).generator!.modelSpec).toBe('anthropic:claude-opus-5')
  })

  it('leaves it absent for an agent whose calls carried no model', async () => {
    // Absent, not a guess. The column renders a dash, which is true.
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'planner' })

    expect((await materializeWith(tracker)).planner!.modelSpec).toBeUndefined()
  })
})

describe('embedding spend', () => {
  it('lands under its own name, timed, with no "unknown" row anywhere', async () => {
    // Driven through the real sink — the same path the embed chokepoint
    // uses — so this fails if the agent or the duration stops being
    // passed, not merely if the tracker's plumbing changes.
    const tracker = new TokenTracker()
    tracker.record(1, usage(50), { agent: 'planner', model: 'openai:gpt-5' })
    tracker.asUsageSink().record({
      agent: EMBEDDING_AGENT,
      modelSpec: 'text-embedding-3-small',
      durationMs: 120,
      usage: {
        promptTokens: 5, completionTokens: 0, totalTokens: 5,
        inputTokens: 5, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      },
    })

    const byAgent = await materializeWith(tracker)
    expect(Object.keys(byAgent)).not.toContain('unknown')
    expect(byAgent[EMBEDDING_AGENT]!.durationMs).toBe(120)
    expect(byAgent[EMBEDDING_AGENT]!.modelSpec).toBe('text-embedding-3-small')
  })

  it('is still counted in the run total — naming it must not move the money', async () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({
      agent: EMBEDDING_AGENT,
      modelSpec: 'text-embedding-3-small',
      durationMs: 120,
      usage: {
        promptTokens: 5, completionTokens: 0, totalTokens: 5,
        inputTokens: 5, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      },
    })

    await materializeRunMetrics({ ...base, runId: 'run-1', tokenTracker: tracker })
    expect(writeRunMetrics.mock.calls[0]![0].totalTokens).toBe(5)
  })
})

/**
 * Thinking tokens reach the stored rollup.
 *
 * The log line answers one truncation while an operator is watching. The
 * rollup is what makes a run answerable afterwards, and the materializer
 * is the last hop where the value can be quietly dropped: it rebuilds
 * every row field by field from the tracker's calls.
 *
 * Driven by a REAL `TokenTracker`, for the reason this file's header
 * already gives — a mocked tracker cannot fail to set a field.
 */
describe('thinking tokens in the stored rollup', () => {
  /** Usage carrying a thinking count, in the tracker's raw intake shape. */
  const thinkingUsage = (completion: number, reasoning: number) => ({
    prompt_tokens: 100,
    completion_tokens: completion,
    total_tokens: 100 + completion,
    completion_tokens_details: { reasoning_tokens: reasoning },
  })

  async function rollups(tracker: InstanceType<typeof TokenTracker>) {
    await materializeRunMetrics({ ...base, runId: 'run-1', tokenTracker: tracker })
    const call = writeRunMetrics.mock.calls[0]![0]
    return {
      byAgent: call.byAgent as Record<string, { reasoningTokens?: number; completionTokens: number }>,
      byModel: call.byModel as Record<string, { reasoningTokens?: number; completionTokens: number }>,
    }
  }

  it('carries the count onto the agent row', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, thinkingUsage(900, 700), { agent: 'generator', model: 'openrouter:thinker' })

    expect((await rollups(tracker)).byAgent.generator!.reasoningTokens).toBe(700)
  })

  it('carries the count onto the model row', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, thinkingUsage(900, 700), { agent: 'generator', model: 'openrouter:thinker' })

    expect((await rollups(tracker)).byModel['openrouter:thinker']!.reasoningTokens).toBe(700)
  })

  it('sums across an agent’s calls', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, thinkingUsage(900, 700), { agent: 'generator', model: 'openrouter:thinker' })
    tracker.record(2, thinkingUsage(400, 120), { agent: 'generator', model: 'openrouter:thinker' })

    expect((await rollups(tracker)).byAgent.generator!.reasoningTokens).toBe(820)
  })

  it('keeps agents apart rather than pooling their thinking', async () => {
    const tracker = new TokenTracker()
    tracker.record(1, thinkingUsage(900, 700), { agent: 'generator', model: 'openrouter:thinker' })
    tracker.record(2, thinkingUsage(300, 0), { agent: 'auditor', model: 'openrouter:plain' })

    const { byAgent } = await rollups(tracker)
    expect(byAgent.generator!.reasoningTokens).toBe(700)
    expect(byAgent.auditor!.reasoningTokens).toBe(0)
  })

  it('does not add thinking on top of the completion count', async () => {
    // Thinking is billed within completion. Adding it again here would
    // make a stored run disagree with the invoice.
    const tracker = new TokenTracker()
    tracker.record(1, thinkingUsage(900, 700), { agent: 'generator', model: 'openrouter:thinker' })

    expect((await rollups(tracker)).byAgent.generator!.completionTokens).toBe(900)
  })
})
