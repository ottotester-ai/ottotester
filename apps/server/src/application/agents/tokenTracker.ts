/**
 * TokenTracker — tracks per-call and cumulative token usage across a run,
 * plus per-(provider, model) attribution so a cost can be computed
 * against the Mongo-canonical `bi.modelPricing` collection.
 *
 * Each pipeline creates one tracker and passes it through the agent loop.
 * It persists nothing itself. A finished run's cost is saved once, on its
 * `RunMetrics`, by `materializeRunMetrics` reading this tracker (ADR 0039).
 *   - {@link summary}        → human-readable token totals (existing).
 *   - {@link summarize}      → structured `{ totalCostCents, perModel }`
 *                              for out-of-run spend and the in-progress
 *                              figure, priced by `computeRunCostCents`.
 *
 * Cost-lookup source: rates come from the Mongo collection only.
 * The legacy `infrastructure/llm/prices.ts` TS table was deleted in
 * favor of the daily-refreshed `apps/server/data/model-prices-seed.json`
 * seed flow + admin pricing UI. Callers load rows via
 * `MetricsRepository.listModelPricing()` once and pass them to
 * `summarize()`; the rollup itself is pure.
 *
 * The cost contract is "warn + skip" for unknown models: a missing
 * Mongo row emits one warn (per unique provider/model tuple) and that
 * model's tokens drop out of the cost figure — they're still counted in
 * the token totals. Missing prices must never crash a run.
 */

import { parseModelSpec } from '@server/infrastructure/llm/index.js'
import type { LlmUsageSink, LlmUsageEntry, LlmAbandonedCallEntry } from '@server/infrastructure/llm/usageSink.js'
import type { NormalizedUsage } from '@server/infrastructure/llm/usage.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'
import { computeRunCostCents, lookupPricingFromRows } from '@server/infrastructure/bi/pricing.js'

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens?: number
}

export interface TokenCallRecord {
  iteration: number
  /** Tool / agent label associated with the call. Agent runners pass
   * the agent name (`planner`, `generator`, …) here so the call log
   * is grouped per-agent in token-usage.log. */
  tool?: string
  /** Model spec for the call, in the same `provider:model` shape
   * `parseModelSpec` consumes. Optional only for back-compat with
   * legacy callers that haven't been threaded yet — every callsite
   * inside this repo's agent code supplies it. */
  modelSpec?: string
  /** Our own id for the request that answered, and the supplier's own id
   * for the call, when there are any. Kept so the token count check can
   * ask the supplier what it counted for this call. */
  callId?: string
  supplierCallId?: string
  /** What the seller said this call cost, in cents, when the seller says
   * so. Absent for the direct providers, which report token
   * counts and leave the arithmetic to us. Fractional: do not round it
   * here, `summarize()` rounds once per model. */
  reportedCostCents?: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Cache-read tokens — Anthropic `cache_read_input_tokens` or
   * OpenAI `prompt_tokens_details.cached_tokens`. Already counted
   * within `promptTokens` upstream; this field surfaces the cached
   * subset for cost computation (cache reads are ~10× cheaper than
   * fresh input on Anthropic). */
  cachedTokens: number
  /** Cache-write tokens — Anthropic `cache_creation_input_tokens`.
   * Zero for providers without explicit prompt-cache-write billing
   * (OpenAI's caching is read-only). Counted separately because
   * cache writes are ~25% more expensive than fresh input on
   * Anthropic. */
  cacheWriteTokens: number
  /** Tokens the model spent thinking before it answered.
   *
   * Counted WITHIN `completionTokens` by every provider we route
   * through, so this is a subset, never an addition. Recorded because a
   * turn cut off at the output ceiling looks identical whether the model
   * thought for the whole budget or wrote a very long reply, and those
   * two have opposite fixes. Zero for a model that does not reason, and
   * zero is a real answer here rather than a missing one. */
  reasoningTokens: number
  timestamp: Date
}

/** Slimmed-down per-model price entry surfaced on the rollup row.
 * Mirrors the legacy `ModelPrice` shape that the deleted
 * `infrastructure/llm/prices.ts` exported, kept here for callers
 * that read `perModel[i].price` from the orchestrator's token-usage
 * log. The richer fields on the Mongo `IModelPricing` row (cache
 * rates, effectiveFrom, source/override flags) aren't needed by
 * the consumers of this rollup. */
export interface TokenSummaryPrice {
  inputCentsPer1M: number
  outputCentsPer1M: number
}

/** Per-model rollup row produced by {@link TokenTracker.summarize}.
 * Used by the orchestrator's debug log and by out-of-run spend. A
 * finished run's cost lives on its `RunMetrics`, not here. */
export interface TokenSummaryPerModel {
  /** `provider:model` spec, verbatim. */
  modelSpec: string
  provider: string
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Thinking tokens for this model across the run. A subset of
   * `completionTokens`, not an addition, so totals still reconcile. */
  reasoningTokens: number
  /** Tokens read from / written to the prompt cache by this model. The
   * tracker has always held these; they joined the SUMMARY later so an
   * out-of-run ledger row can persist a complete `PerModelUsageRow`
   * instead of a shape missing two fields its in-run twin carries. */
  cacheReadTokens: number
  cacheWriteTokens: number
  /** The rate-card entry used to work the cost out, or `null` when none
   * was. Two different reasons for null, told apart by `costSource`: the
   * seller reported a cost so no rate card was needed (`reported`), or
   * the rate card had no entry for this model (`estimated`, with
   * `costCents` 0 and the tokens still shown so the gap is visible). */
  price: TokenSummaryPrice | null
  /** Integer cents this model contributed to the run's cost. `0` only
   * when we had to work it out and the rate card had no entry. */
  costCents: number
  /**
   * Where `costCents` came from. `reported` means the seller told
   * us, so `price` is null because no rate card was consulted. `estimated`
   * means we worked it out from `bi.modelPricing`.
   *
   * A row is `reported` only when EVERY call to that model reported a
   * figure. One silent call would make the sum understate the total, so a
   * mixed model falls back to the rate card wholesale rather than adding
   * a real number to a partial one.
   */
  costSource: 'reported' | 'estimated'
}

/** One (agent, model) group of calls and what it cost, from
 * {@link TokenTracker.priceByAgentAndModel}. Every cost figure is a sum of
 * these, so it is the unit a run's cost is built from. */
export interface PricedCallGroup {
  agent: string
  /** `provider:model` spec, or `''` for calls recorded without one. */
  modelSpec: string
  iters: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Thinking tokens. A subset of `completionTokens`. */
  reasoningTokens: number
  /** Integer cents. `0` for a group with no model spec, or no rate. */
  costCents: number
  /** Where `costCents` came from. Absent for a group with no model spec,
   * which was never priced. */
  costSource?: 'reported' | 'estimated'
}

/** One request the run gave up on whose charge can be asked for later. Held until the run ends, when the orchestrator queues one
 * lookup per entry. */
export interface AbandonedCall {
  /** Our own id for the request, the one the supplier is asked about. */
  callId: string
  /** The canonical agent name, matching the `byAgent` key its other calls
   * land under. `unknown` when the call carried none, as for a group. */
  agent: string
  /** `provider:model` spec. Always present: without one there is no
   * supplier to ask, so such an entry is never kept. */
  modelSpec: string
  /** When the call started; the month its late charge is counted in. */
  startedAt?: Date
  abandonedAt: Date
}

export interface TokenSummary {
  /** Sum of every model's `costCents`. Always a non-negative integer.
   * Models with unknown prices contribute `0`. */
  totalCostCents: number
  /** Per-model rollup rows. Empty when no token usage was recorded
   * (e.g. a suite-mode run that bypasses the agent loop entirely). */
  perModel: TokenSummaryPerModel[]
}

/** Per-call options accepted by {@link TokenTracker.record}. Kept as an
 * options bag rather than positional args so the call sites stay
 * readable (`{ agent: 'planner', model: 'anthropic:claude-...' }`) and
 * so new fields (e.g. cached-token discount routing) can land without
 * a positional break. */
export interface RecordOptions {
  /** Agent / tool label. Stored on the per-call record's `tool` field
   * for back-compat with the existing token-usage.log shape. */
  agent?: string
  /** Provider+model spec, in `parseModelSpec` shape. Required for cost
   * attribution; calls that omit it still count toward the token
   * totals but never contribute to `costCents`. */
  model?: string
  /** See `TokenCallRecord.callId` and `supplierCallId`. */
  callId?: string
  supplierCallId?: string
}

/**
 * Map a call-site agent identifier to the canonical agent name the
 * `byAgent` rollup keys on. The agent loop records the short
 * canonical name directly (`planner`, `healer`), but one-shot callers
 * reach the tracker through the sink, which carries the full
 * `agent:<name>:<kind>` telemetry label (e.g.
 * `agent:auditor:heal-quality`, `agent:extractor:residual-hints`).
 *
 * Everything downstream — the per-run Analytics drill-down, the
 * dashboard's per-agent cost views — joins `byAgent` to the
 * `AgentExecution` rows by the SHORT name, so a full label lands as an
 * unmatched row with no model. Strip the `agent:` prefix and the
 * `:<kind>` dimension suffix down to the canonical name; a bare short
 * name passes through unchanged. (Fixes the byAgent/agentExecution key
 * mismatch the per-run Analytics work surfaced.)
 */
function canonicalAgentName(agent: string | undefined): string | undefined {
  if (!agent || !agent.startsWith('agent:')) return agent
  // `|| agent`: a malformed label like `agent:` or `agent::kind` would
  // strip to an empty string — keep the original so it surfaces as a
  // visible, debuggable byAgent key rather than collapsing to 'unknown'
  // in the rollup.
  return agent.slice('agent:'.length).split(':')[0] || agent
}

export class TokenTracker {
  private calls: TokenCallRecord[] = []
  private totals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
  /** Per-`provider:model` rollup of token usage. Built incrementally as
   * `record()` fires so `summarize()` is a straight walk over the
   * Map's entries — no second pass over `calls[]`. */
  private byModel = new Map<string, { promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number ; reportedCostCents: number; calls: number; reportedCalls: number }>()
  /** MCP tool-dispatch counters keyed by `agent → tool → count`.
   * Populated by `recordToolCall(toolName, agent)`
   * from inside `AgentRunner.processToolCalls`. The BI rollup walks
   * this to populate `runMetrics.byAgent[<agent>].tools` (per-agent
   * call counts) and the flat `runMetrics.byTool` (aggregated across
   * agents). Token tracking doesn't otherwise see tool calls (those
   * don't go through `generateText`'s response usage), so this is
   * the natural place to accumulate the count. */
  private toolCallsByAgent = new Map<string, Map<string, number>>()
  /** Per-agent wall-time accumulator. Populated by
   * `recordAgentDuration()` once per agent phase completes (open →
   * close of the agent span). Used by the BI rollup to fill
   * `runMetrics.byAgent[<agent>].durationMs`. */
  private agentDurations = new Map<string, number>()
  /** Pricing warnings already given **by this tracker instance**
   * (TokenTracker is per-run, so effectively per-run). A run summarizes
   * more than once, and without the latch an unknown model would be
   * reported on every summary. A different run with the same unknown
   * model will warn again — intentional, the operator should see the
   * signal again each run rather than have a stale process-wide
   * latch hide a configuration drift. */
  private warnedPricing = new Set<string>()
  /** Requests this run gave up on that the supplier can be asked about
   *. See {@link asAbandonedCallSink}. */
  private abandonedCalls: AbandonedCall[] = []

  /**
   * Record token usage from an LLM response. Accepts the raw provider
   * usage shape (`prompt_tokens / completion_tokens / total_tokens`)
   * and an options bag carrying the agent label + model spec.
   *
   * Back-compat shim: when `optsOrAgent` is a string, treat it as the
   * agent label with no model spec — the older call shape
   * `record(iter, usage, 'planner')` still works.
   */
  record(
    iteration: number,
    usage: any,
    optsOrAgent?: RecordOptions | string,
  ): void {
    if (!usage) return

    const opts: RecordOptions =
      typeof optsOrAgent === 'string'
        ? { agent: optsOrAgent }
        : optsOrAgent ?? {}

    // Cache tokens — two different upstream shapes the AI SDK passes
    // through verbatim:
    //   - OpenAI:    `usage.prompt_tokens_details.cached_tokens` (read only;
    //                no separate creation count — OpenAI's caching is implicit)
    //   - Anthropic: `usage.cache_read_input_tokens` (read) and
    //                `usage.cache_creation_input_tokens` (write)
    // We accept both shapes and coalesce so dashboards see a uniform
    // (cachedTokens=read, cacheWriteTokens=write) regardless of the
    // underlying provider.
    const cachedRead =
      usage.prompt_tokens_details?.cached_tokens
        ?? usage.cache_read_input_tokens
        ?? 0
    const cacheWrite = usage.cache_creation_input_tokens ?? 0

    const record: TokenCallRecord = {
      iteration,
      tool: opts.agent,
      modelSpec: opts.model,
      promptTokens: usage.prompt_tokens || 0,
      completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0,
      cachedTokens: cachedRead,
      cacheWriteTokens: cacheWrite,
      // Raw provider shapes: OpenAI nests it under
      // `completion_tokens_details`, others send it flat. Both are
      // accepted so this intake matches `recordCall`'s.
      reasoningTokens:
        usage.completion_tokens_details?.reasoning_tokens
          ?? usage.reasoning_tokens
          ?? 0,
      timestamp: new Date(),
    }

    this.accumulate(record)
  }

  /**
   * Accumulate one already-built call record into the per-call log,
   * the run totals, and the per-(provider:model) rollup. Shared by
   * {@link record} (raw snake_case usage) and {@link recordUsage} (the
   * gate's already-normalized usage via the {@link LlmUsageSink} port),
   * so the two intake shapes don't drift in how they roll up.
   */
  private accumulate(record: TokenCallRecord): void {
    this.calls.push(record)
    this.totals.promptTokens += record.promptTokens
    this.totals.completionTokens += record.completionTokens
    this.totals.totalTokens += record.totalTokens
    this.totals.cachedTokens += record.cachedTokens
    this.totals.cacheWriteTokens += record.cacheWriteTokens
    this.totals.reasoningTokens += record.reasoningTokens

    if (record.modelSpec) {
      const existing = this.byModel.get(record.modelSpec) ?? {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        reportedCostCents: 0,
        calls: 0,
        reportedCalls: 0,
      }
      existing.promptTokens += record.promptTokens
      existing.completionTokens += record.completionTokens
      existing.totalTokens += record.totalTokens
      existing.cacheReadTokens += record.cachedTokens
      existing.cacheWriteTokens += record.cacheWriteTokens
      existing.reasoningTokens += record.reasoningTokens
      existing.calls += 1
      if (record.reportedCostCents !== undefined) {
        existing.reportedCostCents += record.reportedCostCents
        existing.reportedCalls += 1
      }
      this.byModel.set(record.modelSpec, existing)
    }
  }

  /**
   * Record one LLM call's already-normalized usage under an
   * explicit iteration label. Unlike {@link record}, this consumes the
   * gate's cross-provider cache counts DIRECTLY — no re-extraction from
   * raw snake_case — so the gate's normalizer is the single source of
   * truth for what cached.
   *
   * The agent loop (which DOES have iterations) calls this with
   * `this.iteration + 1` so the per-iteration token breakdown in the
   * usage log survives the loop routing through the gate.
   * One-shot callers (auditor, hints, scanner) reach it via
   * {@link asUsageSink} with `iteration === 0` — those calls aren't
   * agent-loop iterations.
   */
  recordCall(
    iteration: number,
    usage: NormalizedUsage,
    opts: RecordOptions = {},
  ): void {
    this.accumulate({
      iteration,
      tool: opts.agent,
      modelSpec: opts.model,
      ...(opts.callId ? { callId: opts.callId } : {}),
      ...(opts.supplierCallId ? { supplierCallId: opts.supplierCallId } : {}),
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      cachedTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      ...(usage.reportedCostCents !== undefined
        ? { reportedCostCents: usage.reportedCostCents }
        : {}),
      timestamp: new Date(),
    })
  }

  /**
   * The {@link LlmUsageSink} intake — one-shot callers record through the
   * sink returned by {@link asUsageSink}, landing here with
   * `iteration === 0`. Private so callers can't bypass the port;
   * the agent loop uses {@link recordCall} directly.
   */
  private recordUsage(entry: LlmUsageEntry): void {
    // Canonicalize the sink's full `agent:<name>:<kind>` telemetry label
    // to the short agent name so `byAgent` joins to `AgentExecution`.
    // The agent loop already passes short names via recordCall.
    const agent = canonicalAgentName(entry.agent)
    this.recordCall(0, entry.usage, {
      agent,
      model: entry.modelSpec,
      ...(entry.callId ? { callId: entry.callId } : {}),
      ...(entry.supplierCallId ? { supplierCallId: entry.supplierCallId } : {}),
    })
    // A caller with no agent span of its own reports its own wall time.
    // Without this the row materializes with `durationMs: 0`,
    // which the drill-down renders as `0.0s` — a duration it never
    // measured. Agents leave `durationMs` unset; theirs is measured at
    // the span, via `endAndRecordAgentSpan`.
    if (agent && entry.durationMs !== undefined) {
      this.recordAgentDuration(agent, entry.durationMs)
    }
  }

  /**
   * Expose this tracker as an {@link LlmUsageSink}. The LLM
   * gate (`callLlm`, infrastructure) persists through this port without
   * importing the tracker (application) — the dependency inversion that
   * keeps layering one-directional. In-run callers pass
   * `tokenTracker.asUsageSink()` into `callLlm` so their spend lands in
   * `RunMetrics`.
   */
  asUsageSink(): LlmUsageSink {
    return {
      record: (entry) => this.recordUsage(entry),
      recordAbandoned: (entry) => this.recordAbandoned(entry),
    }
  }

  /**
   * A sink that only notes calls given up on, for the agent loop.
   *
   * The loop records each successful call itself, through
   * {@link recordCall}, so its iteration label survives; handing the gate
   * the full sink would count every call twice. A call that throws never
   * returns to the loop, so this is the only way its charge gets followed
   * up. `record` doing nothing is the point, not an oversight.
   */
  asAbandonedCallSink(): LlmUsageSink {
    return {
      record: () => {},
      recordAbandoned: (entry) => this.recordAbandoned(entry),
    }
  }

  /** The calls this run gave up on whose charge can still be asked for. */
  getAbandonedCalls(): AbandonedCall[] {
    return [...this.abandonedCalls]
  }

  private recordAbandoned(entry: LlmAbandonedCallEntry): void {
    // No spec, no supplier to ask. The gate always resolves one for a
    // string or default model, so this only drops a pre-built test model.
    if (!entry.modelSpec) return
    const agent = canonicalAgentName(entry.agent) || 'unknown'
    for (const callId of entry.callIds) {
      this.abandonedCalls.push({ callId, agent, modelSpec: entry.modelSpec, ...(entry.startedAt ? { startedAt: entry.startedAt } : {}), abandonedAt: entry.abandonedAt })
    }
  }

  /** Get the latest call record */
  getLastCall(): TokenCallRecord | undefined {
    return this.calls[this.calls.length - 1]
  }

  /** Get cumulative totals */
  getTotals(): typeof this.totals {
    return { ...this.totals }
  }

  /** Get all call records */
  getCalls(): TokenCallRecord[] {
    return [...this.calls]
  }

  /**
   * Record one MCP tool dispatch. Keyed by both the
   * tool name AND the issuing agent so dashboards can answer
   * "which tools did each phase call?" via `runMetrics.byAgent[*].tools`.
   * The flat `runMetrics.byTool` rollup is derived at materialization
   * time by summing across agents.
   *
   * Idempotent per call site — call once per executed tool dispatch.
   * Counters are monotonic; never reset within a run. The agent
   * runner calls this inside `processToolCalls` after a successful or
   * rejected dispatch so the count reflects every attempt, regardless
   * of outcome.
   */
  recordToolCall(toolName: string, agent?: string): void {
    if (!toolName) return
    const agentKey = agent || 'unknown'
    const agentMap = this.toolCallsByAgent.get(agentKey) ?? new Map<string, number>()
    agentMap.set(toolName, (agentMap.get(toolName) ?? 0) + 1)
    this.toolCallsByAgent.set(agentKey, agentMap)
  }

  /** Snapshot of per-agent tool-call counters. Materialization reads
   * this at run-end to populate `runMetrics.byAgent[*].tools`. */
  getToolCallsByAgent(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {}
    for (const [agent, toolMap] of this.toolCallsByAgent) {
      const inner: Record<string, number> = {}
      for (const [tool, count] of toolMap) inner[tool] = count
      out[agent] = inner
    }
    return out
  }

  /** Flat tool-call counters aggregated across all agents. Derived
   * from the per-agent map at call time so there's a single source of
   * truth. Materialization uses this to populate `runMetrics.byTool`. */
  getToolCalls(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const toolMap of this.toolCallsByAgent.values()) {
      for (const [tool, count] of toolMap) {
        out[tool] = (out[tool] ?? 0) + count
      }
    }
    return out
  }

  /**
   * Record one agent's wall time. Accumulates per
   * agent so re-entrant agents (the generator loop, the healer loop)
   * sum correctly across iterations. Caller is the orchestrator at
   * each agent-phase exit: `tracker.recordAgentDuration('planner',
   * Date.now() - phaseStart)`.
   */
  recordAgentDuration(agent: string, ms: number): void {
    if (!agent || ms < 0) return
    this.agentDurations.set(agent, (this.agentDurations.get(agent) ?? 0) + ms)
  }

  /** Snapshot of per-agent durations. Materialization reads this at
   * run-end to populate `runMetrics.byAgent[*].durationMs`. */
  getAgentDurations(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [k, v] of this.agentDurations) out[k] = v
    return out
  }

  /** Snapshot of per-(provider:model) token totals.
   * Exposes the same map `summarize()` walks internally, for callers
   * that need the raw token figures rather than a cost.
   *
   * Cache tokens are surfaced per-model so the BI cost computation
   * can apply the (write × 1.25, read × 0.1) Anthropic multipliers
   * (or explicit per-model overrides from `bi.modelPricing`). */
  getByModel(): Record<string, { promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number }> {
    const out: Record<string, { promptTokens: number; completionTokens: number; totalTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number }> = {}
    for (const [k, v] of this.byModel) out[k] = { ...v }
    return out
  }

  /**
   * Price every recorded call: the one calculation a model call's cost
   * comes from (ADR 0039).
   *
   * Calls are grouped by (agent, model) and each group is priced once by
   * `computeRunCostCents`: cache-aware, rounded per group, and the seller's
   * own figure when every call in the group reported one (a partial sum
   * would understate). Both readers of a cost build on these groups. A
   * run's `RunMetrics` sums them by agent and by model; `summarize` sums
   * them by model. So the same calls always round to the same total,
   * whichever way they are added up.
   *
   * A call with no model spec still lands in its agent's group, for the
   * token totals, but costs nothing and has no `costSource`.
   */
  priceByAgentAndModel(
    pricingRows: readonly IModelPricing[],
    log?: (level: 'warn', message: string) => void,
  ): { groups: PricedCallGroup[]; totalCostCents: number } {
    const byKey = new Map<string, Omit<PricedCallGroup, 'costCents' | 'costSource'> & { reportedCostCents: number; reportedCalls: number }>()
    for (const call of this.calls) {
      const agent = call.tool || 'unknown'
      const modelSpec = call.modelSpec || ''
      const key = `${agent}|${modelSpec}`
      const group = byKey.get(key) ?? {
        agent, modelSpec, iters: 0,
        promptTokens: 0, completionTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        reportedCostCents: 0, reportedCalls: 0,
      }
      group.iters++
      group.promptTokens += call.promptTokens
      group.completionTokens += call.completionTokens
      group.cacheReadTokens += call.cachedTokens
      group.cacheWriteTokens += call.cacheWriteTokens
      group.reasoningTokens += call.reasoningTokens
      if (call.reportedCostCents !== undefined) {
        group.reportedCostCents += call.reportedCostCents
        group.reportedCalls++
      }
      byKey.set(key, group)
    }

    const all = [...byKey.values()]
    const costable = all.filter((g) => g.modelSpec)
    const { perModel: priced } = computeRunCostCents(
      costable.map((g) => ({
        modelSpec: g.modelSpec,
        promptTokens: g.promptTokens,
        completionTokens: g.completionTokens,
        cacheReadTokens: g.cacheReadTokens,
        cacheWriteTokens: g.cacheWriteTokens,
        ...(g.iters > 0 && g.reportedCalls === g.iters
          ? { reportedCostCents: g.reportedCostCents }
          : {}),
      })),
      pricingRows,
      log,
    )
    const pricedByKey = new Map(costable.map((g, i) => [`${g.agent}|${g.modelSpec}`, priced[i]!]))

    const groups: PricedCallGroup[] = all.map(({ reportedCostCents: _r, reportedCalls: _c, ...g }) => {
      const p = pricedByKey.get(`${g.agent}|${g.modelSpec}`)
      return { ...g, costCents: p?.costCents ?? 0, ...(p ? { costSource: p.costSource } : {}) }
    })
    // The total is the sum of the groups, by construction, so every way of
    // adding them up lands on the same number.
    const totalCostCents = groups.reduce((sum, g) => sum + g.costCents, 0)
    return { groups, totalCostCents }
  }

  /**
   * Per-model token usage plus a `totalCostCents` integer, for work done
   * outside a run (proposals, scans) and for the in-progress figure a
   * superadmin sees while a run is going. A finished run's cost is not
   * this: it is the figure `materializeRunMetrics` saves on the run's
   * `RunMetrics`, the one record that owns it (ADR 0039). Both are built
   * from {@link priceByAgentAndModel}, so for the same calls they agree.
   *
   * A model's row is `reported` only when every group feeding it was.
   *
   * Pricing source: the Mongo `bi.modelPricing` collection.
   * Callers load rows once via `MetricsRepository.listModelPricing()`
   * and pass them here — the rollup itself stays pure so unit tests
   * supply rows directly. Passing `[]` (or omitting the argument)
   * marks every model as unpriced; the rollup falls through to
   * `costCents: 0` per row.
   *
   * Unknown models trigger a one-time warn (per `optionalLog`) and
   * drop out of the cost figure with `costCents: 0`. The warn is
   * issued from inside this method (not `record`) so a recorded-but-
   * never-summarized tracker doesn't spam the log on construction.
   *
   * `log` is optional — defaults to `console.warn` so unit tests that
   * pass no log get the same behavior production sees.
   */
  summarize(
    pricingRows: readonly IModelPricing[] = [],
    log?: (level: 'debug', message: string) => void,
  ): TokenSummary {
    const warn = (msg: string): void => {
      if (log) log('debug', msg)
      else console.warn(msg)
    }
    // The pricing function warns once per model per call to it. A run
    // summarizes more than once, so the tracker drops a warning it has
    // already given.
    const { groups, totalCostCents } = this.priceByAgentAndModel(pricingRows, (_level, msg) => {
      if (this.warnedPricing.has(msg)) return
      this.warnedPricing.add(msg)
      warn(msg)
    })

    const perModel: TokenSummaryPerModel[] = []
    for (const [modelSpec, tokens] of this.byModel) {
      const mine = groups.filter((g) => g.modelSpec === modelSpec)
      const costCents = mine.reduce((sum, g) => sum + g.costCents, 0)
      const costSource: 'reported' | 'estimated' =
        mine.length > 0 && mine.every((g) => g.costSource === 'reported') ? 'reported' : 'estimated'
      let provider = ''
      let model = ''
      try {
        ;({ provider, model } = parseModelSpec(modelSpec))
      } catch {
        // Names only; the pricing function has already warned about it.
      }
      // The rate shown beside a worked-out cost. Null for a reported cost,
      // which consulted no rate, and for a model with no rate at all.
      const rate = costSource === 'estimated' && provider
        ? lookupPricingFromRows(pricingRows, provider, model)
        : null
      perModel.push({
        modelSpec,
        provider,
        model,
        promptTokens: tokens.promptTokens,
        completionTokens: tokens.completionTokens,
        totalTokens: tokens.totalTokens,
        reasoningTokens: tokens.reasoningTokens,
        cacheReadTokens: tokens.cacheReadTokens,
        cacheWriteTokens: tokens.cacheWriteTokens,
        price: rate ? { inputCentsPer1M: rate.inputCentsPer1M, outputCentsPer1M: rate.outputCentsPer1M } : null,
        costCents,
        costSource,
      })
    }

    return { totalCostCents, perModel }
  }

  /** Format a summary string for logging */
  summary(): string {
    const t = this.totals
    const lines = [
      `Token Usage Summary (${this.calls.length} API calls):`,
      `  Prompt tokens:     ${t.promptTokens.toLocaleString()}`,
      `  Completion tokens: ${t.completionTokens.toLocaleString()}`,
      `  Total tokens:      ${t.totalTokens.toLocaleString()}`,
      `  Cached tokens:     ${t.cachedTokens.toLocaleString()}`,
      `  Thinking tokens:   ${t.reasoningTokens.toLocaleString()}`,
    ]
    if (this.calls.length > 0) {
      const avgPerCall = Math.round(t.totalTokens / this.calls.length)
      lines.push(`  Avg per call:      ${avgPerCall.toLocaleString()}`)
    }
    return lines.join('\n')
  }

  /** Format per-call detail for debug logging */
  callDetail(record: TokenCallRecord): string {
    const modelTag = record.modelSpec ? ' [' + record.modelSpec + ']' : ''
    return `Iter ${record.iteration}: prompt=${record.promptTokens} completion=${record.completionTokens} total=${record.totalTokens} cached=${record.cachedTokens} reasoning=${record.reasoningTokens}${record.tool ? ' (' + record.tool + ')' : ''}${modelTag}`
  }
}
