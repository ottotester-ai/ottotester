/**
 * `materializeRunMetrics` — orchestrator-finalize hook that builds
 * the per-run BI rollup and writes it to `bi.runMetrics` via the
 * `MetricsRepository` interface.
 *
 * Lives in `application/bi/` because it reads from domain repos
 * (`RunExecutionSummary`) and from the run-scoped `TokenTracker` to
 * produce an ottotester-specific aggregate — that's application
 * orchestration, not a horizontal mechanical primitive. The
 * persistence layer it writes to lives in `infrastructure/bi/`.
 *
 * Called synchronously from the orchestrator's finalize block. A
 * failure here logs + swallows: the BI rollup is best-effort and a
 * missing `runMetrics` doc must never block a run from completing.
 * The materialization is idempotent (upsert by `runId`), so a retry
 * on a later boot would simply overwrite — useful when we add the
 * deferred backfill job.
 *
 * Cache tokens: per-(provider:model) breakdowns now include cache
 * reads and writes. Cost computation in `pricing.ts` accounts for
 * Anthropic-style prompt caching (write ≈ 1.25× input, read ≈ 0.1×
 * input) with explicit overrides via `ModelPricing.cacheWrite/Read
 * CentsPer1M`.
 *
 * TQI summary: best-effort fetch from the observability provider's
 * scores API at materialization time (Phoenix annotations today,
 * Mongo-canonical `runScore` in Slice B). When scores are
 * unavailable (process restarted between audit emit and finalize;
 * provider disabled; auditor opted out for this run), the field is
 * omitted rather than populated with zeroed defaults.
 *
 * Per-agent tool counts: `byAgent[*].tools` is populated from the
 * `TokenTracker.toolCallsByAgent` map; the flat `byTool` is derived
 * by summing across agents.
 */
import type { PricedCallGroup, TokenTracker } from '@server/application/agents/tokenTracker.js'
import type { PerModelUsageRow } from '@server/types/perModelUsage.js'
import type { IRunMetrics, RunMetricsCall, RunMetricsLateCharge } from '@server/db/biModels/RunMetrics.js'
import { getMetricsRepository, type RunMetricsCostFields, type RunMetricsInput } from '@server/infrastructure/bi/index.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import { TestRun } from '@server/db/models/TestRun.js'
import { fetchScoresForRun } from '@server/application/agents/auditor/scoresService.js'

/** What the orchestrator hands the materializer at finalize. Identity
 * fields are denormalized onto the rollup for filterable BI queries.
 * Measurement fields are read fresh here so the materializer is the only
 * place that builds the rollup shape — with one deliberate exception,
 * `generatedCount`, which is passed in because re-reading it would race
 * the orchestrator's fire-and-forget stamp. */
export interface MaterializationInputs {
  runId: string
  workspaceId: string
  /** Owning org of the run's workspace. Denormalized onto the rollup
   * for org-level billing reconciliation. The orchestrator resolves
   * this from the variant's workspace before the pipeline runs, so it
   * is always available at finalize. */
  orgId: string
  applicationId?: string
  variantId?: string
  /** Stable id of the triggering user. Denormalized onto the rollup
   * so the per-user spend recompute rebuilds `byUser` straight from
   * RunMetrics. Absent for automated runs — the orchestrator only
   * passes it for a human-triggered run. */
  triggeredByUserId?: string
  runType?: 'discovery' | 'replay'
  /** Discovery-mode sub-flag. True when the run resumed from a
   * prior partial run rather than starting fresh. Always false for
   * replay runs. Optional for backward compat with older callers
   * that don't supply it — defaults to `false` at persist time. */
  isResume?: boolean
  startedAt: Date
  completedAt: Date
  /** Scripts this run's generator persisted. Passed in rather
   * than re-read from `TestRun.generatedCount`, because the orchestrator
   * stamps that field fire-and-forget: a read here could observe a value
   * that has not landed yet and silently record zero. Zero is a
   * legitimate value (a plan-only or execute-only run generates nothing);
   * absent means a caller predating this field. */
  generatedCount?: number
  /** Run-scoped tracker. The materializer reads tokens, tools, and
   * per-agent durations off this. */
  tokenTracker: TokenTracker
  /** The run's OpenTelemetry trace id, the same in every tracing tool.
   * Named for Phoenix only because it was first; renaming a stored field
   * needs a data update. Missing is fine (older runs, tracing off): the
   * run then shows no trace link. */
  phoenixTraceId?: string
  /** The id of the tracing tool that got the trace (an adapter id such as
   * `langfuse`), so the run's link keeps going to that tool after the
   * install switches. Set together with `phoenixTraceId`. */
  traceTool?: string
  /** Optional logger threaded through for diagnostics. Defaults to
   * `console.warn` so missing wiring doesn't lose the signal. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** The cost-bearing part of an agent row: what a priced group adds to. */
interface AgentCostRow {
  iters: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  /** Thinking tokens. A subset of `completionTokens`, so it
   * is never added into `totalTokens` — doing so would double-count
   * and make the run's token total disagree with the bill. */
  reasoningTokens: number
  costCents: number
  /** Where this agent's cost came from. Three states, because
   * an agent can use more than one model in a run and they need not
   * agree: two billed models make `reported`, two worked-out ones make
   * `estimated`, and one of each makes `mixed`.
   *
   * `undefined` while the fold is still running means "no tuple seen
   * yet", which is why the merge below reads it before deciding. */
  costSource?: 'reported' | 'estimated' | 'mixed'
}

function emptyAgentCostRow(): AgentCostRow {
  return {
    iters: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costCents: 0,
  }
}

function emptyModelRow(): PerModelUsageRow {
  return {
    promptTokens: 0, completionTokens: 0, totalTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costCents: 0,
  }
}

/**
 * Add one priced (agent, model) group to its agent's row, in place.
 *
 * One of the two folds every cost figure on `RunMetrics` goes through:
 * materialization uses it for every group, and a late charge uses
 * it for one more. Keeping both on this function is what keeps them the
 * same calculation.
 */
function addGroupToAgentRow(row: AgentCostRow, t: PricedCallGroup): void {
  row.iters += t.iters
  row.promptTokens += t.promptTokens
  row.completionTokens += t.completionTokens
  row.totalTokens += t.promptTokens + t.completionTokens
  row.cacheReadTokens += t.cacheReadTokens
  row.cacheWriteTokens += t.cacheWriteTokens
  row.reasoningTokens += t.reasoningTokens
  row.costCents += t.costCents
  // Merge toward the honest answer. First tuple sets it; a later one
  // that disagrees makes the whole agent `mixed`, and once mixed it
  // stays mixed. Collapsing a disagreement to `estimated` (what the
  // model row does, where only two states exist) would understate an
  // agent whose spend was mostly billed.
  const tupleSource = t.costSource
  if (tupleSource !== undefined) {
    row.costSource =
      row.costSource === undefined ? tupleSource
        : row.costSource === tupleSource ? tupleSource
          : 'mixed'
  }
}

/** Add one priced group to its model's row, in place. The other fold; see
 * {@link addGroupToAgentRow}. */
function addGroupToModelRow(row: PerModelUsageRow, t: PricedCallGroup): void {
  row.promptTokens += t.promptTokens
  row.completionTokens += t.completionTokens
  row.totalTokens += t.promptTokens + t.completionTokens
  row.cacheReadTokens += t.cacheReadTokens
  row.cacheWriteTokens += t.cacheWriteTokens
  // `?? 0` because the shared persisted type marks this optional: older
  // rows carry no thinking count. A row built here always seeds it, so
  // the fallback only satisfies the compiler.
  row.reasoningTokens = (row.reasoningTokens ?? 0) + t.reasoningTokens
  row.costCents += t.costCents
  // A model row is only 'reported' if every tuple feeding it was. The
  // same model reached by two agents could differ, and calling the sum
  // reported when half of it was worked out would overstate what we
  // know.
  const tupleSource = t.costSource
  row.costSource =
    row.costSource === undefined || row.costSource === tupleSource
      ? tupleSource
      : 'estimated'
}

/**
 * A late charge as a priced group: the supplier's own figure, so
 * `reported`, rounded to whole cents once, as each group's cost is.
 *
 * No tokens and no iterations. The call never returned its usage, and the
 * supplier's answer carries only the charge; inventing a count would make
 * the token totals disagree with what was recorded.
 */
function lateChargeGroup(charge: RunMetricsLateCharge): PricedCallGroup {
  return {
    agent: charge.agent,
    modelSpec: charge.modelSpec,
    iters: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costCents: Math.round(charge.chargeCents),
    costSource: 'reported',
  }
}

/** The key-set mirrors for the Analytics filters, minus `unknown`
 * and empty keys so a call with no attribution matches nothing. */
function filterKeys(map: Record<string, unknown>): string[] {
  return Object.keys(map).filter((k) => k && k !== 'unknown')
}

/**
 * A stored run's cost fields with one late charge added.
 *
 * The other caller of the two folds materialization uses, so a charge
 * added after the fact lands exactly as it would have had the call
 * returned. Pure: it copies the rows it changes and leaves `doc` alone,
 * because the repository may fold the same read twice when another charge
 * lands first.
 */
export function addLateChargeToCostFields(
  doc: Pick<IRunMetrics, 'byAgent' | 'byModel' | 'totalCostCents'>,
  charge: RunMetricsLateCharge,
): RunMetricsCostFields {
  const t = lateChargeGroup(charge)
  const byAgent = { ...(doc.byAgent ?? {}) }
  const stored = byAgent[t.agent]
  const agentRow = stored
    // `?? 0` for an older row, which carries no thinking count.
    ? { ...stored, reasoningTokens: stored.reasoningTokens ?? 0 }
    // An agent seen only through this charge: no span timed it and it
    // dispatched no tools, which is what 0 and {} say on every other row.
    : { ...emptyAgentCostRow(), durationMs: 0, modelSpec: t.modelSpec, tools: {} }
  addGroupToAgentRow(agentRow, t)
  byAgent[t.agent] = agentRow

  const byModel = { ...(doc.byModel ?? {}) }
  const modelRow = byModel[t.modelSpec] ? { ...byModel[t.modelSpec] } : emptyModelRow()
  addGroupToModelRow(modelRow, t)
  byModel[t.modelSpec] = modelRow

  return {
    byAgent,
    byModel,
    totalCostCents: (doc.totalCostCents ?? 0) + t.costCents,
    modelSpecs: filterKeys(byModel),
    runAgents: filterKeys(byAgent),
  }
}

/** Build and persist a `RunMetrics` document for the finished run, and
 * return the run's cost in cents.
 *
 * This is the one place a finished run's cost is worked out, and the
 * document it writes is the one record that owns it (ADR 0039). Callers
 * that need the figure (the customer's credits line, the in-memory
 * progress, billing's fallback) take the return value rather than
 * computing their own. The figure is returned even when the write fails,
 * because it was computed before the write and is still the right one.
 * `undefined` means it could not be computed at all.
 *
 * Best-effort: catches and logs internally so the orchestrator's
 * caller doesn't see a BI failure as a run failure. */
/**
 * Every model call the run made, for the token count check: the calls the
 * tracker recorded, with our counts, and the calls the run gave up on,
 * with no counts, since it never read their answer. In the order they were
 * made. A given-up call keeps `counts` absent, never zero, so the check
 * cannot mistake it for a call that used nothing.
 */
export function runCallsOf(tracker: Pick<TokenTracker, 'getCalls' | 'getAbandonedCalls'>): RunMetricsCall[] {
  const answered: RunMetricsCall[] = tracker.getCalls().map((c) => ({
    agent: c.tool || 'unknown',
    ...(c.modelSpec ? { modelSpec: c.modelSpec } : {}),
    at: c.timestamp,
    ...(c.callId ? { callId: c.callId } : {}),
    ...(c.supplierCallId ? { supplierCallId: c.supplierCallId } : {}),
    counts: {
      input: c.promptTokens,
      output: c.completionTokens,
      cacheRead: c.cachedTokens,
      cacheWrite: c.cacheWriteTokens,
      reasoning: c.reasoningTokens,
    },
    ...(c.reportedCostCents !== undefined ? { reportedCostCents: c.reportedCostCents } : {}),
  }))
  const gaveUp: RunMetricsCall[] = tracker.getAbandonedCalls().map((c) => ({
    agent: c.agent,
    modelSpec: c.modelSpec,
    at: c.abandonedAt,
    callId: c.callId,
    gaveUp: true,
  }))
  return [...answered, ...gaveUp].sort((a, b) => a.at.getTime() - b.at.getTime())
}

export async function materializeRunMetrics(inputs: MaterializationInputs): Promise<number | undefined> {
  const log = inputs.log ?? ((level, msg) => console[level === 'info' ? 'log' : level](msg))
  let computedCostCents: number | undefined
  try {
    const repo = getMetricsRepository()

    // ── Price the calls ──
    // First, before any read that has nothing to do with cost, so a
    // failure there cannot leave the run without one. The tracker groups
    // its calls by (agent, model) and prices each group once: the one
    // calculation a run's cost comes from (ADR 0039). byAgent[X].costCents
    // sums the (X, *) groups and byModel[Y].costCents the (*, Y) groups,
    // so the total is the same whichever way it is added up. A call with
    // no model spec stays in its agent's group for the token totals but is
    // never priced.
    const pricingRows = await repo.listModelPricing()
    const priced = inputs.tokenTracker.priceByAgentAndModel(pricingRows, log)
    // The figure returned if the write below fails. Without the stored late
    // charges, which only a successful write reads.
    computedCostCents = priced.totalCostCents

    // The reads below are not the tracker's calls. A failure in any of them
    // is logged and treated as "none", so it can never stop the run's cost
    // from being saved (ADR 0039).
    const tolerantRead = async <T>(what: string, read: () => Promise<T | null>): Promise<T | null> => {
      try {
        return await read()
      } catch (err) {
        log('warn', `[bi.materialize] ${what} read failed for ${inputs.runId}, saving without it: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    }

    // ── Read sources ──
    const toolCallsByAgent = inputs.tokenTracker.getToolCallsByAgent()
    const flatToolCalls = inputs.tokenTracker.getToolCalls()
    const agentDurations = inputs.tokenTracker.getAgentDurations()

    // Test outcomes — denormalized from RunExecutionSummary so the
    // dashboard doesn't have to cross-DB-join. Missing summary
    // (extreme edge case: run failed before Playwright ran) is OK;
    // we emit a rollup with zeroed test outcomes.
    const summary = await tolerantRead('test results', () => RunExecutionSummary.findOne({ runId: inputs.runId })
      .lean<{ totalTests: number; passed: number; failed: number; skipped: number; timedOut: number; durationMs: number } | null>()
      .exec())

    // Dedup judge counters, copied from the run doc (the planner
    // phase stamped them there). Only the counters go on RunMetrics (the
    // BI rollup); the per-suppression records stay on the run doc for the
    // run-detail card. Missing → no dedup activity, field omitted.
    const runDoc = await tolerantRead('dedup counters', () => TestRun.findById(inputs.runId)
      .select('semanticDedup')
      .lean<{ semanticDedup?: { escalated: number; suppressed: number; rescued: number; judgeFailures: number } } | null>()
      .exec())
    const sd = runDoc?.semanticDedup
    const semanticDedup = sd
      ? { escalated: sd.escalated, suppressed: sd.suppressed, rescued: sd.rescued, judgeFailures: sd.judgeFailures }
      : undefined

    // ── TQI summary ──
    // Best-effort fetch from the observability provider. The current
    // (Phoenix Phase 1) impl keeps an in-memory run-to-span map that
    // doesn't survive process restarts; a run whose auditor emitted
    // before a restart will see `tqi: undefined` here. Slice B's
    // Mongo-canonical `runScore` collection moots this limitation
    // because reads come from Mongo, not from a per-process map.
    let tqi: { mean: number; perDimensionMean: { behaviorCorrectness: number; assertionQuality: number; flakeResistance: number; locatorStrategy: number; maintainability: number } } | undefined
    try {
      const scores = await fetchScoresForRun(inputs.runId)
      if (scores.summary.testCount > 0) {
        const pd = scores.summary.perDimension
        tqi = {
          mean: scores.summary.tqi,
          perDimensionMean: {
            behaviorCorrectness: pd.behaviorCorrectness ?? 0,
            assertionQuality: pd.assertionQuality ?? 0,
            flakeResistance: pd.flakeResistance ?? 0,
            locatorStrategy: pd.locatorStrategy ?? 0,
            maintainability: pd.maintainability ?? 0,
          },
        }
      }
    } catch (err) {
      log(
        'warn',
        `[bi.materialize] tqi fetch failed for ${inputs.runId}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    // ── Totals ──
    const totals = inputs.tokenTracker.getTotals()
    const pipelineWallMs = Math.max(0, inputs.completedAt.getTime() - inputs.startedAt.getTime())

    // ── Build the record ──
    // A function of the late charges already stored on this run, because
    // the repository hands them over at write time: a late charge is added
    // after the run is billed, so on a first write there is none, but a
    // rewrite of the same run must fold them back into the totals it is
    // about to replace. The repository re-reads them and calls this again
    // if one lands in between, so the totals it writes always include
    // every stored charge.
    const calls = runCallsOf(inputs.tokenTracker)
    const build = (stored: readonly RunMetricsLateCharge[]): RunMetricsInput => {
      const groups = [...priced.groups, ...stored.map(lateChargeGroup)]
      const totalCostCents = groups.reduce((sum, g) => sum + g.costCents, 0)

      // ── Build byAgent ──
      // From the priced (agent, model) groups above. Each agent's cost is
      // the sum of its groups' rounded costs.
      //
      // The representative model per agent: of the models an agent
      // used, the one that produced the most completion tokens. The
      // drill-down's model column used to read a map built only from
      // agent-execution rows, so any consumer without one — embedding
      // included — showed a dash however its tokens were attributed. The
      // model is right here in the tuples and was simply being discarded
      // at the collapse; keeping it is the whole fix.
      const representativeModel = new Map<string, { modelSpec: string; completionTokens: number }>()
      for (const t of groups) {
        if (!t.modelSpec) continue
        const best = representativeModel.get(t.agent)
        if (!best || t.completionTokens > best.completionTokens) {
          representativeModel.set(t.agent, { modelSpec: t.modelSpec, completionTokens: t.completionTokens })
        }
      }

      const agentAccum = new Map<string, AgentCostRow>()
      for (const t of groups) {
        const existing = agentAccum.get(t.agent) ?? emptyAgentCostRow()
        addGroupToAgentRow(existing, t)
        agentAccum.set(t.agent, existing)
      }
      const byAgent: Record<string, AgentCostRow & { durationMs: number; modelSpec?: string; tools: Record<string, { callCount: number }> }> = {}
      for (const [agent, a] of agentAccum) {
        const tools: Record<string, { callCount: number }> = {}
        for (const [toolName, count] of Object.entries(toolCallsByAgent[agent] ?? {})) {
          tools[toolName] = { callCount: count }
        }
        byAgent[agent] = {
          ...a,
          durationMs: agentDurations[agent] ?? 0,
          modelSpec: representativeModel.get(agent)?.modelSpec,
          tools,
        }
      }
      // Agents that had a duration recorded but no LLM calls (rare;
      // a phase that opened+closed without an LLM call) still show up
      // so the row count matches the orchestrator's phase ledger.
      for (const [agent, durationMs] of Object.entries(agentDurations)) {
        if (!byAgent[agent]) {
          const tools: Record<string, { callCount: number }> = {}
          for (const [toolName, count] of Object.entries(toolCallsByAgent[agent] ?? {})) {
            tools[toolName] = { callCount: count }
          }
          byAgent[agent] = {
            iters: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costCents: 0,
            durationMs, tools,
          }
        }
      }
      // Agents that issued tool calls but never made an LLM call AND
      // never had a duration recorded — surface them anyway so the
      // tool dispatch isn't lost.
      for (const agent of Object.keys(toolCallsByAgent)) {
        if (!byAgent[agent]) {
          const tools: Record<string, { callCount: number }> = {}
          for (const [toolName, count] of Object.entries(toolCallsByAgent[agent])) {
            tools[toolName] = { callCount: count }
          }
          byAgent[agent] = {
            iters: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
            cacheWriteTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costCents: 0,
            durationMs: 0, tools,
          }
        }
      }

      // ── Build byTool (flat) ──
      const byTool: Record<string, { callCount: number }> = {}
      for (const [tool, count] of Object.entries(flatToolCalls)) {
        byTool[tool] = { callCount: count }
      }

      // ── Build byModel ──
      // Summed from the same priced (agent, model) groups as byAgent, so the
      // grand total is the same whichever dimension you sum along.
      // The shared persisted shape, so this and the out-of-run
      // ledger cannot drift on what a per-model row contains.
      const byModel: Record<string, PerModelUsageRow> = {}
      for (const t of groups) {
        if (!t.modelSpec) continue
        const existing = byModel[t.modelSpec] ?? emptyModelRow()
        addGroupToModelRow(existing, t)
        byModel[t.modelSpec] = existing
      }

      return {
        runId: inputs.runId,
        workspaceId: inputs.workspaceId,
        orgId: inputs.orgId,
        applicationId: inputs.applicationId,
        variantId: inputs.variantId,
        // Spread conditionally so an absent id doesn't persist as
        // `triggeredByUserId: undefined` — the orchestrator only supplies
        // it for human-triggered runs; automated runs leave it off entirely.
        ...(inputs.triggeredByUserId
          ? { triggeredByUserId: inputs.triggeredByUserId }
          : {}),
        runType: inputs.runType,
        isResume: inputs.isResume ?? false,
        startedAt: inputs.startedAt,
        completedAt: inputs.completedAt,
        pipelineWallMs,
        playwrightRuntimeMs: summary?.durationMs ?? 0,
        // testCaseCount = number of tests that RAN, from the Playwright
        // reporter's RunExecutionSummary. Despite the name it is an
        // EXECUTION count: a plan-only or generate-only run never starts
        // Playwright, so it is legitimately 0 there. Pass rate divides by
        // this and is correct to do so; cost-per-test must not.
        testCaseCount: summary?.totalTests ?? 0,
        // Scripts this run generated. Supplied by the caller — see the
        // input's doc for why this is not re-read from the run doc.
        // (A byCategory breakdown is not built yet.)
        testScriptCount: inputs.generatedCount ?? 0,
        testsPassed: summary?.passed ?? 0,
        testsFailed: summary?.failed ?? 0,
        testsSkipped: summary?.skipped ?? 0,
        testsErrored: summary?.timedOut ?? 0,
        byCategory: {},
        byAgent,
        byTool,
        byModel,
        // Indexed key-set mirrors for the Analytics model/agent filters.
        // Drop `unknown`/empty so a no-attribution call doesn't
        // pollute the agent dropdown's match set.
        modelSpecs: filterKeys(byModel),
        runAgents: filterKeys(byAgent),
        ...(tqi ? { tqi } : {}),
        ...(semanticDedup ? { semanticDedup } : {}),
        totalCostCents,
        totalTokens: totals.totalTokens,
        ...(inputs.phoenixTraceId ? { phoenixTraceId: inputs.phoenixTraceId } : {}),
        ...(inputs.traceTool ? { traceTool: inputs.traceTool } : {}),
        // Always written, empty when the run made no model calls, so the
        // check can tell that apart from a run saved before calls were kept.
        calls,
        schemaVersion: 1,
      }
    }

    // ── Write ──
    let written = build([])
    await repo.writeRunMetrics(written, (stored) => (written = build(stored)))
    computedCostCents = written.totalCostCents

    log('info', `[bi.materialize] runMetrics written for ${inputs.runId} (${totals.totalTokens} tokens, ${written.totalCostCents}¢${tqi ? `, TQI=${tqi.mean}` : ', no TQI'})`)
  } catch (err) {
    log(
      'error',
      `[bi.materialize] failed to write runMetrics for ${inputs.runId}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return computedCostCents
}
