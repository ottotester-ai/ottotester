/**
 * Unit tests for `TokenTracker.summarize()`.
 *
 * Pins the run-end cost rollup behavior the orchestrator + resultsReporter
 * read from:
 *   - Known-price models sum into a `totalCostCents` integer.
 *   - Unknown models warn + skip without crashing the run, and surface
 *     `costCents: 0` for that row.
 *   - The empty-tracker edge case returns `{ totalCostCents: 0,
 *     perModel: [] }` — never `NaN` or `undefined`.
 *   - The `record(...)` back-compat shim still accepts the legacy
 *     string-as-third-arg call shape.
 *
 * Pricing source: `summarize` takes pricing rows as an
 * argument (loaded by the orchestrator from `bi.modelPricing`). The
 * tests construct minimal row literals to exercise the lookup contract
 * without booting a Mongo connection.
 */
import { describe, it, expect, vi } from 'vitest'

import { TokenTracker } from '@server/application/agents/tokenTracker.js'
import { computeRunCostCents } from '@server/infrastructure/bi/pricing.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

/** Build a minimal `IModelPricing` row literal for tests. Same
 * shape as the converter emits + the Mongo `_id` / timestamps the
 * lookup ignores. */
function row(namePattern: string, inputCentsPer1M: number, outputCentsPer1M: number): IModelPricing {
  return {
    _id: 'test',
    namePattern,
    provider: null,
    inputCentsPer1M,
    outputCentsPer1M,
    effectiveFrom: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as IModelPricing
}

const TEST_PRICING_ROWS: IModelPricing[] = [
  row('anthropic:claude-haiku-4-5', 100, 500),
  row('anthropic:claude-sonnet-4-7', 300, 1500),
]

describe('TokenTracker.summarize', () => {
  it('sums cost across two agents with known prices', () => {
    const tracker = new TokenTracker()
    // Planner with Haiku: 100¢ per 1M input tokens, 500¢ per 1M output tokens.
    // 1M prompt tokens × $1/M = $1.00 = 100¢
    // 0.2M completion tokens × $5/M = $1.00 = 100¢
    // Total for planner: 200¢
    tracker.record(
      1,
      { prompt_tokens: 1_000_000, completion_tokens: 200_000, total_tokens: 1_200_000 },
      { agent: 'planner', model: 'anthropic:claude-haiku-4-5' },
    )
    // Generator with Sonnet: 300¢/M input, 1500¢/M output.
    // 0.5M prompt × $3/M = $1.50 = 150¢
    // 0.1M completion × $15/M = $1.50 = 150¢
    // Total for generator: 300¢
    tracker.record(
      2,
      { prompt_tokens: 500_000, completion_tokens: 100_000, total_tokens: 600_000 },
      { agent: 'generator', model: 'anthropic:claude-sonnet-4-7' },
    )

    const summary = tracker.summarize(TEST_PRICING_ROWS)
    expect(summary.totalCostCents).toBe(500)
    expect(summary.perModel).toHaveLength(2)

    const haiku = summary.perModel.find(r => r.model === 'claude-haiku-4-5')!
    expect(haiku.costCents).toBe(200)
    expect(haiku.price).not.toBeNull()
    expect(haiku.promptTokens).toBe(1_000_000)
    expect(haiku.completionTokens).toBe(200_000)

    const sonnet = summary.perModel.find(r => r.model === 'claude-sonnet-4-7')!
    expect(sonnet.costCents).toBe(300)
    expect(sonnet.promptTokens).toBe(500_000)
  })

  it('aggregates two records against the same model into one rollup row', () => {
    // Two iterations of the same agent should land on the same
    // `byModel` bucket so the `perModel` array doesn't duplicate.
    const tracker = new TokenTracker()
    tracker.record(
      1,
      { prompt_tokens: 100_000, completion_tokens: 10_000, total_tokens: 110_000 },
      { agent: 'planner', model: 'anthropic:claude-haiku-4-5' },
    )
    tracker.record(
      2,
      { prompt_tokens: 200_000, completion_tokens: 20_000, total_tokens: 220_000 },
      { agent: 'planner', model: 'anthropic:claude-haiku-4-5' },
    )
    const summary = tracker.summarize(TEST_PRICING_ROWS)
    expect(summary.perModel).toHaveLength(1)
    expect(summary.perModel[0].promptTokens).toBe(300_000)
    expect(summary.perModel[0].completionTokens).toBe(30_000)
    // 300_000 × 100¢/M = 30¢; 30_000 × 500¢/M = 15¢; total 45¢
    expect(summary.perModel[0].costCents).toBe(45)
    expect(summary.totalCostCents).toBe(45)
  })

  it('warns once and skips cost contribution for an unknown model', () => {
    const tracker = new TokenTracker()
    const logged: Array<{ level: string; msg: string }> = []
    const log = vi.fn((level: 'debug', msg: string) => {
      logged.push({ level, msg })
    })
    // Two calls against the same unknown model — warn must fire exactly
    // once (latch in TokenTracker.warnedPricing).
    tracker.record(
      1,
      { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 },
      { agent: 'planner', model: 'anthropic:claude-opus-99-future' },
    )
    tracker.record(
      2,
      { prompt_tokens: 500_000, completion_tokens: 50_000, total_tokens: 550_000 },
      { agent: 'planner', model: 'anthropic:claude-opus-99-future' },
    )
    const summary = tracker.summarize(TEST_PRICING_ROWS, log)
    expect(summary.totalCostCents).toBe(0)
    expect(summary.perModel).toHaveLength(1)
    expect(summary.perModel[0].costCents).toBe(0)
    expect(summary.perModel[0].price).toBeNull()
    // Tokens are still counted in the rollup row — they just don't
    // contribute to cost. Important for "where did my tokens go" debugging.
    expect(summary.perModel[0].promptTokens).toBe(1_500_000)
    expect(log).toHaveBeenCalledTimes(1)
    expect(logged[0].msg).toContain('no rate-card row for anthropic/claude-opus-99-future')
  })

  it("prices cached prompt tokens the way a run's analytics record does (ADR 0039)", () => {
    // One calculation prices every model call. This tracker used to charge
    // cached tokens at the full input rate, so a run that hit the cache had
    // two different totals.
    const spec = 'openrouter:anthropic/claude-sonnet-4.5'
    const rows = [row(spec, 300, 1500)]
    const tracker = new TokenTracker()
    tracker.record(
      1,
      {
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        total_tokens: 1_000_000,
        prompt_tokens_details: { cached_tokens: 800_000 },
      },
      { agent: 'planner', model: spec },
    )
    const summary = tracker.summarize(rows)
    const runRecord = computeRunCostCents(
      [{ modelSpec: spec, promptTokens: 1_000_000, completionTokens: 0, cacheReadTokens: 800_000, cacheWriteTokens: 0 }],
      rows,
    )
    expect(summary.totalCostCents).toBe(runRecord.totalCostCents)
    // 200k fresh tokens at 300¢ per million is 60¢, and 800k cached at a
    // tenth of that is 24¢. The old math charged all 1M at full rate: 300¢.
    expect(summary.totalCostCents).toBe(84)
  })

  it('warns once per unique unknown model, not once per call', () => {
    const tracker = new TokenTracker()
    const log = vi.fn()
    tracker.record(1, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      { model: 'anthropic:unknown-a' })
    tracker.record(2, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      { model: 'anthropic:unknown-b' })
    tracker.record(3, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      { model: 'anthropic:unknown-a' })
    tracker.summarize(TEST_PRICING_ROWS, log)
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('mixes known and unknown models — unknown skipped, known still summed', () => {
    const tracker = new TokenTracker()
    tracker.record(
      1,
      { prompt_tokens: 1_000_000, completion_tokens: 200_000, total_tokens: 1_200_000 },
      { model: 'anthropic:claude-haiku-4-5' }, // 200¢ as in the first test
    )
    tracker.record(
      2,
      { prompt_tokens: 999_999, completion_tokens: 999_999, total_tokens: 1_999_998 },
      { model: 'anthropic:unknown-tier' },
    )
    const summary = tracker.summarize(TEST_PRICING_ROWS, vi.fn())
    // The unknown model contributes 0; the known one still produces 200¢.
    expect(summary.totalCostCents).toBe(200)
    expect(summary.perModel).toHaveLength(2)
  })

  it('returns {totalCostCents: 0, perModel: []} for an empty tracker', () => {
    // Suite-mode / replay runs never invoke an LLM. The tracker still
    // gets summarized at run-end — it must produce a clean 0, not NaN
    // or undefined, so persisting to `TestRun.costCents` is unambiguous.
    const tracker = new TokenTracker()
    const summary = tracker.summarize(TEST_PRICING_ROWS)
    expect(summary.totalCostCents).toBe(0)
    expect(summary.perModel).toEqual([])
    expect(Number.isFinite(summary.totalCostCents)).toBe(true)
  })

  it('a record without a model spec contributes to totals but not cost', () => {
    // Defensive: if a future callsite forgets to thread the model spec,
    // tokens still appear in the cumulative totals (existing behavior)
    // but the cost rollup is empty.
    const tracker = new TokenTracker()
    tracker.record(1, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 })
    const summary = tracker.summarize(TEST_PRICING_ROWS)
    expect(summary.totalCostCents).toBe(0)
    expect(summary.perModel).toEqual([])
    // ...but the cumulative totals still see the tokens.
    expect(tracker.getTotals().promptTokens).toBe(100)
  })

  it('accepts the legacy string-as-third-arg call shape (back-compat)', () => {
    // The third arg used to be a bare agent label. The shim treats
    // it as `{ agent: <string> }` so old call sites keep working —
    // tokens count, no cost (no model spec), no crash.
    const tracker = new TokenTracker()
    tracker.record(1, { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 }, 'planner')
    expect(tracker.getLastCall()?.tool).toBe('planner')
    expect(tracker.getLastCall()?.modelSpec).toBeUndefined()
    expect(tracker.summarize(TEST_PRICING_ROWS).totalCostCents).toBe(0)
  })

  it('does not crash on a malformed model spec (defensive)', () => {
    // The orchestrator threads `modelId` through `resolveModel` which
    // already validates the spec — a malformed value reaching
    // `summarize` is a defense-in-depth case. We surface a parse warn
    // and skip the cost contribution rather than throwing.
    const tracker = new TokenTracker()
    const log = vi.fn()
    tracker.record(1, { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      { model: 'opnai:gpt-4o' }) // typo → unknown provider
    const summary = tracker.summarize(TEST_PRICING_ROWS, log)
    expect(summary.totalCostCents).toBe(0)
    expect(log).toHaveBeenCalled()
  })
})

describe('TokenTracker cache capture', () => {
  it('records cache-read AND cache-write from the snake_case shape into per-model + totals', () => {
    const tracker = new TokenTracker()
    // Shape the agentRunner now feeds via extractCacheTokens: cache-read on
    // prompt_tokens_details.cached_tokens, cache-write on
    // cache_creation_input_tokens (Anthropic). Both used to be dropped.
    tracker.record(
      1,
      {
        prompt_tokens: 2000,
        completion_tokens: 100,
        total_tokens: 2100,
        prompt_tokens_details: { cached_tokens: 1500 },
        cache_creation_input_tokens: 300,
      },
      { agent: 'generator', model: 'anthropic:claude-sonnet-4-7' },
    )

    const totals = tracker.getTotals()
    expect(totals.cachedTokens).toBe(1500)
    expect(totals.cacheWriteTokens).toBe(300)

    const byModel = tracker.getByModel()['anthropic:claude-sonnet-4-7']
    expect(byModel.cacheReadTokens).toBe(1500)
    expect(byModel.cacheWriteTokens).toBe(300)
  })

  it('also accepts the Anthropic raw cache_read_input_tokens shape', () => {
    const tracker = new TokenTracker()
    tracker.record(
      1,
      { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250, cache_read_input_tokens: 900 },
      { agent: 'planner', model: 'anthropic:claude-haiku-4-5' },
    )
    expect(tracker.getTotals().cachedTokens).toBe(900)
  })
})

describe('TokenTracker.asUsageSink — the LlmUsageSink adapter', () => {
  it('records the gate\'s NormalizedUsage directly into totals + per-model rollup', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({
      usage: {
        promptTokens: 1000, completionTokens: 200, totalTokens: 1200,
        inputTokens: 1000, outputTokens: 200,
        cacheReadTokens: 800, cacheWriteTokens: 50, reasoningTokens: 0,
      },
      agent: 'agent:auditor:gen-quality',
      modelSpec: 'anthropic:claude-x',
    })
    const totals = tracker.getTotals()
    expect(totals.promptTokens).toBe(1000)
    expect(totals.completionTokens).toBe(200)
    expect(totals.cachedTokens).toBe(800)
    expect(totals.cacheWriteTokens).toBe(50)
    const byModel = tracker.getByModel()['anthropic:claude-x']
    expect(byModel.promptTokens).toBe(1000)
    expect(byModel.cacheReadTokens).toBe(800)
    expect(byModel.cacheWriteTokens).toBe(50)
  })

  it('consumes the normalized cache counts directly — no snake_case re-extraction', () => {
    // The entry carries the gate's already-normalized `cacheReadTokens`;
    // recordUsage must use it as-is (there is no `prompt_tokens_details`
    // to re-derive from on this path).
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({
      usage: {
        promptTokens: 100, completionTokens: 10, totalTokens: 110,
        inputTokens: 100, outputTokens: 10,
        cacheReadTokens: 90, cacheWriteTokens: 0, reasoningTokens: 0,
      },
      agent: 'agent:hints',
      modelSpec: 'openai:gpt-x',
    })
    expect(tracker.getTotals().cachedTokens).toBe(90)
  })

  it('sink-recorded usage flows into summarize() cost like loop-recorded usage', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({
      usage: {
        promptTokens: 1_000_000, completionTokens: 200_000, totalTokens: 1_200_000,
        inputTokens: 1_000_000, outputTokens: 200_000,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      },
      agent: 'agent:auditor:plan-quality',
      modelSpec: 'anthropic:claude-haiku-4-5',
    })
    // 1M prompt × 100¢/M + 0.2M completion × 500¢/M = 100 + 100 = 200¢
    expect(tracker.summarize(TEST_PRICING_ROWS).totalCostCents).toBe(200)
  })
})

describe('TokenTracker.recordCall — the agent-loop path', () => {
  it('records the gate\'s NormalizedUsage under the supplied iteration label', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(
      3,
      {
        promptTokens: 500, completionTokens: 80, totalTokens: 580,
        inputTokens: 500, outputTokens: 80,
        cacheReadTokens: 400, cacheWriteTokens: 20, reasoningTokens: 0,
      },
      { agent: 'generator', model: 'anthropic:claude-sonnet-4-7' },
    )
    // Unlike the sink path (iteration 0), the loop's per-iteration label
    // is preserved — the whole reason the runner uses recordCall, not the
    // sink, when it routes through the gate.
    const last = tracker.getLastCall()
    expect(last?.iteration).toBe(3)
    expect(last?.tool).toBe('generator')
    expect(tracker.getTotals().cachedTokens).toBe(400)
    expect(tracker.getTotals().cacheWriteTokens).toBe(20)
    expect(tracker.getByModel()['anthropic:claude-sonnet-4-7'].promptTokens).toBe(500)
  })

  it('the sink path delegates to recordCall with iteration 0', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({
      usage: {
        promptTokens: 10, completionTokens: 2, totalTokens: 12,
        inputTokens: 10, outputTokens: 2,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      },
      agent: 'agent:auditor:gen-quality',
      modelSpec: 'openai:gpt-x',
    })
    expect(tracker.getLastCall()?.iteration).toBe(0)
  })
})

describe('TokenTracker sink — canonical agent name for the byAgent rollup', () => {
  const usage = {
    promptTokens: 100, completionTokens: 20, totalTokens: 120,
    inputTokens: 100, outputTokens: 20,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  }

  it('strips the agent:<name>:<kind> telemetry label to the canonical name', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({ usage, agent: 'agent:auditor:heal-quality', modelSpec: 'm' })
    // byAgent keys off the per-call `tool`; it must be the short canonical
    // name so the drill-down joins to the agentExecution 'auditor' row.
    expect(tracker.getLastCall()?.tool).toBe('auditor')
  })

  it('strips the hints extractor label too', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({ usage, agent: 'agent:extractor:residual-hints', modelSpec: 'm' })
    expect(tracker.getLastCall()?.tool).toBe('extractor')
  })

  it("merges an agent's dimensions under one canonical name", () => {
    // The auditor's heal-quality + hint-adoption calls both roll up under
    // 'auditor' (one byAgent row, matching the single agentExecution row).
    const tracker = new TokenTracker()
    const sink = tracker.asUsageSink()
    sink.record({ usage, agent: 'agent:auditor:heal-quality', modelSpec: 'm' })
    sink.record({ usage, agent: 'agent:auditor:hint-adoption', modelSpec: 'm' })
    expect(tracker.getCalls().map(c => c.tool)).toEqual(['auditor', 'auditor'])
  })

  it('passes a bare short agent name through unchanged', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({ usage, agent: 'extractor', modelSpec: 'm' })
    expect(tracker.getLastCall()?.tool).toBe('extractor')
  })

  it('leaves the agent loop (recordCall) untouched — short names pass straight through', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(2, usage, { agent: 'healer', model: 'm' })
    expect(tracker.getLastCall()?.tool).toBe('healer')
  })

  it('keeps a malformed label rather than collapsing it to empty', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({ usage, agent: 'agent:', modelSpec: 'm' })
    // Stripping `agent:` yields '' — the fallback keeps the original so it
    // surfaces as a visible byAgent key instead of bucketing to 'unknown'.
    expect(tracker.getLastCall()?.tool).toBe('agent:')
  })
})

/**
 * Thinking tokens.
 *
 * The tracker is the seam where this value used to be dropped: the LLM
 * gate normalizes it off every response, and nothing downstream carried
 * it. These pin the three places it now has to survive — the per-call
 * record, the run totals, and the per-model rollup — plus the property
 * that makes it safe to add, which is that it never inflates a total.
 */
describe('TokenTracker — thinking tokens', () => {
  const thinking = (reasoningTokens: number) => ({
    promptTokens: 100, completionTokens: 900, totalTokens: 1000,
    inputTokens: 100, outputTokens: 900,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens,
  })

  it('keeps the count on the call record', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, thinking(700), { agent: 'generator', model: 'openrouter:m' })
    expect(tracker.getLastCall()?.reasoningTokens).toBe(700)
  })

  it('sums across calls into the run totals', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, thinking(700), { agent: 'generator', model: 'openrouter:m' })
    tracker.recordCall(2, thinking(250), { agent: 'generator', model: 'openrouter:m' })
    expect(tracker.getTotals().reasoningTokens).toBe(950)
  })

  it('rolls up per model', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, thinking(700), { agent: 'generator', model: 'openrouter:thinker' })
    tracker.recordCall(2, thinking(0), { agent: 'auditor', model: 'openrouter:plain' })
    expect(tracker.getByModel()['openrouter:thinker'].reasoningTokens).toBe(700)
    expect(tracker.getByModel()['openrouter:plain'].reasoningTokens).toBe(0)
  })

  it('never inflates completion or total, because it is a subset of them', () => {
    // The invariant that makes this safe to add anywhere. If thinking
    // were ever added ON TOP of completion, every run's token total
    // would stop matching the provider's bill.
    const tracker = new TokenTracker()
    tracker.recordCall(1, thinking(700), { agent: 'generator', model: 'openrouter:m' })
    const t = tracker.getTotals()
    expect(t.completionTokens).toBe(900)
    expect(t.totalTokens).toBe(1000)
    expect(t.reasoningTokens).toBeLessThanOrEqual(t.completionTokens)
  })

  it('reports zero, not a blank, for a model that does not think', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, thinking(0), { agent: 'auditor', model: 'openrouter:plain' })
    expect(tracker.getLastCall()?.reasoningTokens).toBe(0)
    expect(tracker.summary()).toContain('Thinking tokens:')
    expect(tracker.callDetail(tracker.getLastCall()!)).toContain('reasoning=0')
  })

  it('reads the count from a raw provider payload too, both shapes', () => {
    // `record()` takes the provider's own snake_case. OpenAI nests the
    // count; others send it flat. A shape we fail to read looks exactly
    // like a model that did not think.
    const nested = new TokenTracker()
    nested.record(1, {
      prompt_tokens: 10, completion_tokens: 900, total_tokens: 910,
      completion_tokens_details: { reasoning_tokens: 640 },
    }, { agent: 'generator', model: 'openai:o-something' })
    expect(nested.getLastCall()?.reasoningTokens).toBe(640)

    const flat = new TokenTracker()
    flat.record(1, {
      prompt_tokens: 10, completion_tokens: 900, total_tokens: 910,
      reasoning_tokens: 640,
    }, { agent: 'generator', model: 'openrouter:m' })
    expect(flat.getLastCall()?.reasoningTokens).toBe(640)
  })
})

describe('TokenTracker — calls the run gave up on', () => {
  const usage = {
    promptTokens: 10, completionTokens: 5, totalTokens: 15, inputTokens: 10, outputTokens: 5,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  }
  const at = new Date('2026-11-03T12:00:00Z')

  it('keeps one entry per id, under the short agent name its other calls use', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().recordAbandoned!({ callIds: ['a', 'b'], agent: 'agent:auditor:heal-quality', modelSpec: 'ottocloud:x/y', abandonedAt: at })

    expect(tracker.getAbandonedCalls()).toEqual([
      { callId: 'a', agent: 'auditor', modelSpec: 'ottocloud:x/y', abandonedAt: at },
      { callId: 'b', agent: 'auditor', modelSpec: 'ottocloud:x/y', abandonedAt: at },
    ])
  })

  it('drops an entry with no model, which has no supplier to ask', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().recordAbandoned!({ callIds: ['a'], agent: 'planner', abandonedAt: at })

    expect(tracker.getAbandonedCalls()).toEqual([])
  })

  it("gives the agent loop a sink that notes given-up calls but never records usage, which the loop records itself", () => {
    const tracker = new TokenTracker()
    const sink = tracker.asAbandonedCallSink()

    sink.record({ usage, agent: 'planner', modelSpec: 'ottocloud:x/y' })
    sink.recordAbandoned!({ callIds: ['a'], agent: 'planner', modelSpec: 'ottocloud:x/y', abandonedAt: at })

    expect(tracker.getTotals().totalTokens).toBe(0)
    expect(tracker.getAbandonedCalls().map((c) => c.callId)).toEqual(['a'])
  })
})

describe('TokenTracker keeps the ids the token count check asks by', () => {
  const usage = {
    promptTokens: 100, completionTokens: 20, totalTokens: 120,
    inputTokens: 100, outputTokens: 20,
    cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 5,
  }

  it('on a one-shot call through the sink', () => {
    const tracker = new TokenTracker()
    tracker.asUsageSink().record({ usage, agent: 'agent:auditor:gen-quality', modelSpec: 'ottocloud:x/y', callId: 'ours-1', supplierCallId: 'gen-1' })
    expect(tracker.getLastCall()).toMatchObject({ tool: 'auditor', callId: 'ours-1', supplierCallId: 'gen-1' })
  })

  it('on an agent loop call, and leaves them off when the gate had none', () => {
    const tracker = new TokenTracker()
    tracker.recordCall(1, usage, { agent: 'healer', model: 'ottocloud:x/y', callId: 'ours-2' })
    tracker.recordCall(2, usage, { agent: 'healer', model: 'openai:gpt-5-mini' })
    const [first, second] = tracker.getCalls()
    expect(first).toMatchObject({ callId: 'ours-2' })
    expect(first).not.toHaveProperty('supplierCallId')
    expect(second).not.toHaveProperty('callId')
  })
})
