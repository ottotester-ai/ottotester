/**
 * RunMetrics — per-run aggregate rollup, materialized at orchestrator
 * finalize. The dashboard-facing source of truth for BI questions:
 * tokens-per-(agent, tool, model), cost rollups, test outcomes,
 * timing decomposition, TQI summary.
 *
 * One doc per pipeline run, written at finalize. Phoenix owns per-span
 * data, this collection owns aggregates. The one later change is a late
 * charge: a call the run gave up on that the supplier charged
 * anyway, added to the cost fields after the run was billed and kept in
 * `lateCharges` so a rewrite at finalize folds it back in.
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in the
 * `ottotester_bi` database rather than the OLTP one. Callers go
 * through `MetricsRepository`; they do NOT import this model directly.
 *
 * Lazy registration: the model is materialized on first call to
 * `getRunMetricsModel()`. This defers the `getBiConnection()` call
 * until after `connectBiDB()` has resolved at startup, avoiding the
 * order-of-static-imports trap where this module loads before the BI
 * connection is open.
 *
 * Currency convention: integer cents (matches existing `TokenTracker`
 * convention and avoids floating-point drift). Dashboards format to
 * USD at display time.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import type { RunType } from '@server/db/models/TestExecution.js'

/** Per-(provider:model) token + cost rollup. Keyed by the same
 * `provider:model` spec the `TokenTracker` uses internally. Cache
 * tokens are reported separately because they're priced
 * differently (write ≈ 1.25× input on Anthropic; read ≈ 0.1×
 * input). The cost figure comes from `pricing.ts`, which uses what the
 * seller reported when there is such a figure and otherwise works it out
 * from the per-token-class rates in `bi.modelPricing`. `costSource` says
 * which happened. */
export interface RunMetricsModelRow {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Tokens spent thinking before answering. A SUBSET of
   * `completionTokens`, never an addition, so run totals still
   * reconcile with the bill. Zero for a model that does not reason, and
   * absent on older rows, which is why it is optional — read it as `?? 0`.
   *
   * No Mongoose schema entry is needed or wanted: `byModel` and
   * `byAgent` are `Schema.Types.Mixed` because their keys vary per run,
   * so they already carry whatever the materializer writes. */
  reasoningTokens?: number
  /** Anthropic `cache_creation_input_tokens` — tokens written into
   * the prompt cache by this run. Zero for providers / models that
   * don't expose prompt caching. */
  cacheWriteTokens: number
  /** Anthropic `cache_read_input_tokens` / OpenAI
   * `prompt_tokens_details.cached_tokens` — tokens read from cache.
   * Already counted within `promptTokens` upstream in both providers;
   * this field surfaces the cached subset so dashboards can compute
   * cache-hit ratio without diving into Phoenix span detail. */
  cacheReadTokens: number
  costCents: number
  /**
   * Where `costCents` came from. `reported` is what the seller
   * charged; `estimated` is our own arithmetic against the rate card.
   *
   * Optional because older rows have no such field, and a
   * backfill would have to invent an answer it cannot know. Absent means
   * "written before we recorded this", which is not the same as
   * `estimated` and should not be displayed as if it were.
   *
   * Two states here, three on the agent row. An agent can span several
   * models whose provenance differs, so its row carries a `mixed` this one
   * does not need: a model row describes one model, which was either
   * billed or worked out.
   *
   * This doc used to say provenance belonged only here, on the grounds
   * that an agent-level state would hide the mixture. That was reversed:
   * a state that NAMES the mixture hides nothing, and forcing every reader
   * to re-derive it from the model rows produced a different answer on
   * each screen.
   */
  costSource?: 'reported' | 'estimated'
}

/** Per-agent rollup. Tokens and cost mirror byModel but grouped by
 * the agent that emitted the call; `iters` is the number of LLM-call
 * iterations the agent ran (one per `generateText` invocation);
 * `durationMs` is the wall time the agent span was open;
 * `tools` is the per-tool dispatch count by this agent (answers
 * "which tools did the planner / generator / healer call?"). The
 * flat `byTool` map at the run-level aggregates these. */
export interface RunMetricsAgentRow {
  iters: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Tokens spent thinking before answering. A SUBSET of
   * `completionTokens`, never an addition, so run totals still
   * reconcile with the bill. Zero for a model that does not reason, and
   * absent on older rows, which is why it is optional — read it as `?? 0`. */
  reasoningTokens?: number
  cacheWriteTokens: number
  cacheReadTokens: number
  costCents: number
  /**
   * Where `costCents` came from.
   *
   * Three states, unlike the model row's two. An agent can use more than
   * one model in a run, and they need not agree: `mixed` is the honest
   * answer when some of this agent's spend was billed by the seller and
   * some was worked out from the rate card.
   *
   * Folded at materialization from the per-(agent, model) tuples, because
   * that is the only moment it can be. The tuples collapse to these totals
   * immediately after, and `modelSpec` below keeps only the model that
   * produced the most completion tokens, so nothing downstream can
   * reconstruct it.
   *
   * Optional: older rows carry no answer, and absent is not
   * `estimated`. A reader shows nothing rather than guessing.
   */
  costSource?: 'reported' | 'estimated' | 'mixed'
  /** Wall time the agent span was open. `0` means NOT MEASURED, not
   * instant: older runs timed only the planner and the
   * generator, and an agent with tool calls but no LLM call has no span
   * to time. The drill-down renders a falsy value as an em dash for
   * exactly that reason — a zero here would otherwise claim the agent
   * finished instantly. */
  durationMs: number
  /** The model this agent actually used, kept when the per-(agent,
   * model) tuples collapse to agent totals. An agent may
   * legitimately use more than one model in a run; this is the one that
   * produced the most completion tokens, which is more useful than a
   * list in a dense table. Absent when the agent made no LLM call, or
   * when its calls carried no model spec. */
  modelSpec?: string
  tools: Record<string, { callCount: number }>
}

/** Per-tool call-count rollup. Only the count is captured here —
 * latency, args, results all live on the corresponding Phoenix span
 * and are reached via `phoenixTraceId` for drill-down. */
export interface RunMetricsToolRow {
  callCount: number
}

/** One charge for a call the run gave up on. */
export interface RunMetricsLateCharge {
  /** Our own id for the request, as sent to the supplier. */
  callId: string
  /** The `byAgent` key it was added under. */
  agent: string
  /** The `byModel` key it was added under. */
  modelSpec: string
  /** What the supplier said, possibly with fractions of a cent. The rows
   * hold whole cents, so each charge is rounded once when added. */
  chargeCents: number
  chargedAt: Date
}

/**
 * One model call the run made, as we counted it, for the token count
 * check: it asks the supplier what it counted for the same call, by one of
 * the two ids, and compares the totals.
 *
 * A call the run gave up on has no answer, so no counts of ours. Its
 * `counts` is absent rather than zero: zero would read as a call that used
 * nothing, and the check would compare it.
 */
export interface RunMetricsCall {
  /** The `byAgent` key the call counts under. */
  agent: string
  /** The `byModel` key, when the call named one. */
  modelSpec?: string
  at: Date
  /** Our own id for the request, for a supplier that takes one (our
   * gateway). */
  callId?: string
  /** The supplier's own id for the call, from its answer (OpenRouter's
   * generation id). */
  supplierCallId?: string
  /** True for a call the run gave up on. */
  gaveUp?: true
  /** Our counts. `input` is the whole input, cache reads and writes
   * included; `output` includes thinking. Absent for a call given up on. */
  counts?: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number }
  /** What the supplier said the call cost in its answer, in cents, when
   * it said. */
  reportedCostCents?: number
}

/** TQI summary across the run's tests. Optional at Slice A (no
 * `runScore` collection yet); Slice B will populate from `runScore`
 * at materialization time. */
export interface RunMetricsTqi {
  mean: number
  perDimensionMean: {
    behaviorCorrectness: number
    assertionQuality: number
    flakeResistance: number
    locatorStrategy: number
    maintainability: number
  }
}

export interface IRunMetrics extends Document<string> {
  _id: string

  /** Identity / scope — denormalized at materialization for filterable
   * queries without joining back to the OLTP run document. */
  runId: string
  workspaceId: string
  /** Owning org, denormalized from the run's workspace at
   * materialization. Needed for
   * org-level usage reconciliation and reporting in the billing
   * subsystem — `RunMetrics` is the authoritative source the usage
   * cache is recomputed from. Optional only for older
   * rows: the `backfillRunMetricsOrgId` boot migration resolves the
   * org from `workspaceId` and stamps every legacy doc; new rows
   * always carry it. */
  orgId?: string
  applicationId?: string
  variantId?: string
  /** Stable id of the user who triggered this run.
   * Denormalized from `TestRun.triggeredByUserId` at materialization so
   * the per-user usage recompute can rebuild `byUser` straight from
   * this authoritative rollup — without it, per-user spend would be
   * unrebuildable and drift on every recompute. Holds the regex-safe
   * Better Auth user id, never an email (an email key is silently dropped
   * by the usage map-key guard — the bug this field exists to avoid). Absent
   * for automated runs (scheduler / CI / pipeline / PAT), which the
   * recompute buckets under `system`. Optional/additive; no migration. */
  triggeredByUserId?: string
  /** Run mode. Tightened from `string` to the canonical `RunType` enum
   * — the OLTP source-of-truth (RunExecutionSummary,
   * TestExecution) already enforces the enum; this was a TS-type slip
   * historically. Stays optional for older rows (which the
   * `backfillRunType` migration retro-populated but the type stayed
   * permissive until now). */
  runType?: RunType
  /** Whether this run was started in resume mode (a sub-mode of
   * `runType: 'discovery'`, denormalized so BI can slice
   * "discovery-fresh vs discovery-resume" without joining to OLTP).
   * Always `false` for `runType: 'replay'` (resume only applies to
   * discovery). Default false for historical rows (those weren't
   * resume mode under today's flag-setting). */
  isResume?: boolean

  /** Timing. `pipelineWallMs` is orchestrator start → finalize;
   * `playwrightRuntimeMs` is the sum of `TestExecution` durations
   * (just the test runtime, excluding agent thinking). */
  startedAt: Date
  completedAt: Date
  pipelineWallMs: number
  playwrightRuntimeMs: number

  /** Test outcomes — denormalized from `RunExecutionSummary` /
   * `TestExecution` so dashboards don't have to join. */
  testCaseCount: number
  testScriptCount: number
  testsPassed: number
  testsFailed: number
  testsSkipped: number
  testsErrored: number
  /** Categorical breakdown of test cases. Keys are category names
   * (today: `crud`, `search`). Stored as Mixed so additions don't
   * require a schema change. */
  byCategory: Record<string, number>

  /** AI pipeline aggregates. All three are keyed by string ids and
   * stored as Mixed (variable cardinality, future-proof). */
  byAgent: Record<string, RunMetricsAgentRow>
  byTool: Record<string, RunMetricsToolRow>
  byModel: Record<string, RunMetricsModelRow>

  /** Dedup judge outcome counters for this run. `escalated` =
   * borderline pairs sent to the judge; `suppressed` = dropped;
   * `rescued` = kept that a score alone would have dropped; `judgeFailures`
   * = judge errors (kept, fail-open). Queryable BI mirror of the run doc's
   * `semanticDedup` (whose per-suppression records stay on the run for the
   * run-detail card). Absent on runs with no dedup activity. */
  semanticDedup?: {
    escalated: number
    suppressed: number
    rescued: number
    judgeFailures: number
  }

  /** Queryable mirrors of the `byModel` / `byAgent` KEY SETS.
   * Mixed maps can't be filtered/indexed on dynamic keys, so the
   * Analytics "runs that used model X" / "runs where agent Y fired"
   * filters read these flat, indexed arrays instead. Derived at
   * materialization from the map keys (and a boot backfill for
   * historical rows), minus `unknown`/empty. Optional: pre-backfill
   * rows lack them and simply don't match the new filters. */
  modelSpecs?: string[]
  runAgents?: string[]

  /** TQI summary — optional at Slice A, populated in Slice B once
   * `runScore` is authoritative. */
  tqi?: RunMetricsTqi

  /** Run totals. */
  totalCostCents: number
  totalTokens: number
  /** Charges for calls the run gave up on, learned from the supplier
   * after the run was billed. Each is already counted in
   * `totalCostCents` and in its agent and model rows. Kept here, on the
   * owner of the run's cost, for two reasons: a call id already listed is
   * never added twice, and a rewrite of this doc at finalize folds them
   * back into the totals it recomputes. Absent until the first one. */
  lateCharges?: RunMetricsLateCharge[]
  /** Every model call the run made, answered or given up on, in the order
   * they were made. Empty for a run that made none, such as a replay where
   * every test passed. Absent on runs written before it existed, which the
   * token count check reports as having no per-call record. */
  calls?: RunMetricsCall[]
  /** Bumped by every write of the cost fields (the write at finalize and
   * each late charge), so two writes cannot both land on the same read
   * and one silently drop the other. Absent on rows written before it
   * existed, which reads as 0. */
  costRevision?: number

  /** The run's OpenTelemetry trace id, for its link into the tracing
   * tool. The id is the same in every tool; the name says Phoenix only
   * because Phoenix was first, and renaming a stored field needs a data
   * update. The link itself is built at read time by the tool's adapter. */
  phoenixTraceId?: string

  /** Which tracing tool got this run's trace: an adapter id such as
   * `phoenix` or `langfuse`. Saved with `phoenixTraceId`, so the run's
   * link keeps going to that tool after the install switches tools.
   * Absent on runs from before it existed; those link to the tool that
   * is on now. */
  traceTool?: string

  /** Schema version — bump when the document shape changes in ways
   * dashboards need to fork on. v1 = Slice A initial shape. */
  schemaVersion: number

  /** Audit. `createdAt` is the materialization time, not the run
   * start time (which is `startedAt`). */
  createdAt: Date
}

const RunMetricsSchema = new Schema<IRunMetrics>(
  {
    _id: { type: String, required: true },

    runId: { type: String, required: true, unique: true },
    workspaceId: { type: String, required: true, index: true },
    // Optional at the schema level so older rows (written before
    // the field existed) validate; the backfill migration stamps
    // them, and the materializer always supplies it for new rows.
    orgId: { type: String, index: true },
    applicationId: { type: String, index: true },
    variantId: { type: String, index: true },
    // Triggering user id. Optional; genuinely absent on
    // automated runs so the recompute buckets them under `system`. Not indexed —
    // the per-user recompute reads it via a group-by within an already
    // `(orgId, period)`-scoped set, not a point lookup.
    triggeredByUserId: { type: String },
    runType: { type: String, enum: ['discovery', 'replay'] },
    isResume: { type: Boolean, default: false },

    startedAt: { type: Date, required: true },
    completedAt: { type: Date, required: true, index: true },
    pipelineWallMs: { type: Number, required: true },
    playwrightRuntimeMs: { type: Number, required: true },

    testCaseCount: { type: Number, required: true, default: 0 },
    testScriptCount: { type: Number, required: true, default: 0 },
    testsPassed: { type: Number, required: true, default: 0 },
    testsFailed: { type: Number, required: true, default: 0 },
    testsSkipped: { type: Number, required: true, default: 0 },
    testsErrored: { type: Number, required: true, default: 0 },
    // Mixed maps — variable cardinality (different tool / model /
    // category names across runs). Mongoose's Map<> would also work
    // but Mixed is simpler to query in aggregations.
    byCategory: { type: Schema.Types.Mixed, default: {} },

    byAgent: { type: Schema.Types.Mixed, default: {} },
    // Dedup judge counters (Mixed: a small fixed-shape blob, read
    // wholesale by Analytics; matches byAgent/byModel's Mixed choice).
    semanticDedup: { type: Schema.Types.Mixed },
    byTool: { type: Schema.Types.Mixed, default: {} },
    byModel: { type: Schema.Types.Mixed, default: {} },

    // Indexed key-set mirrors of byModel / byAgent, for the
    // Analytics model / agent filters.
    modelSpecs: { type: [String], default: undefined },
    runAgents: { type: [String], default: undefined },

    tqi: { type: Schema.Types.Mixed },

    totalCostCents: { type: Number, required: true, default: 0 },
    totalTokens: { type: Number, required: true, default: 0 },

    // Late charges. Mixed entries: written by the repository's
    // guarded update, never through a Mongoose document.
    lateCharges: { type: [Schema.Types.Mixed], default: undefined },
    // Must be listed: strict mode would drop it on the `$set`, silently.
    calls: { type: [Schema.Types.Mixed], default: undefined },
    costRevision: { type: Number },

    phoenixTraceId: String,
    // Must be listed: Mongoose's strict mode drops a field the schema
    // does not name, silently, on the `$set` in `writeRunMetrics`.
    traceTool: String,

    schemaVersion: { type: Number, required: true, default: 1 },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'runMetrics' },
)

// Compound indexes for the workspace/application/variant trend
// queries the dashboards drive. Each is "scope + most-recent-first"
// so a "show me last N runs for this {scope}" read is an index scan
// rather than a sort across the collection.
RunMetricsSchema.index({ workspaceId: 1, completedAt: -1 })
RunMetricsSchema.index({ applicationId: 1, completedAt: -1 })
RunMetricsSchema.index({ variantId: 1, completedAt: -1 })
// Org-level reconciliation: the billing usage
// cache recomputes `(orgId, period)` totals from RunMetrics —
// "all of this org's runs, most-recent-first" must be an index scan.
RunMetricsSchema.index({ orgId: 1, completedAt: -1 })

// Model / agent filters. DELIBERATE index posture: the
// dominant dashboard query already narrows by scope (workspace /
// application / variant) + date, served by the indexes above — the
// model/agent filters there just post-filter an already-scoped (small)
// set. These two standalone array indexes cover the UNSCOPED admin case
// ("all runs that used model X / where agent Y fired, most-recent
// first"). No speculative per-(scope × model) compound indexes — revisit
// only if profiling shows slowness on a large BI collection.
RunMetricsSchema.index({ modelSpecs: 1, completedAt: -1 })
RunMetricsSchema.index({ runAgents: 1, completedAt: -1 })

let _model: Model<IRunMetrics> | null = null

/** Lazy model accessor. Calls `getBiConnection()` on first invocation,
 * which throws if the boot path hasn't awaited `connectBiDB()` yet.
 * Mongoose caches model registrations per connection — repeated calls
 * after first registration return the same model. */
export function getRunMetricsModel(): Model<IRunMetrics> {
  if (!_model) {
    _model = getBiConnection().model<IRunMetrics>('RunMetrics', RunMetricsSchema)
  }
  return _model
}
