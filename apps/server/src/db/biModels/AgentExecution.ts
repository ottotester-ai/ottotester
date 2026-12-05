/**
 * AgentExecution — per-(run, agent, stage) record of the behavioral
 * knobs each agent ran with.
 *
 * One document per agent firing in a run. Captures the prompt + model +
 * temperature + iteration budget + tool catalog + context provenance
 * that shaped the agent's output, so BI cross-run queries like
 * "average TQI for runs where the generator used model X with prompt
 * v3" become a single Mongo join instead of a Phoenix span scrape.
 *
 * Why this exists separate from RunMetrics + RunScore + RunPlanScore:
 *   - RunMetrics is per-RUN aggregate (tokens, cost, byAgent rollup) —
 *     it tracks WHAT each agent did in aggregate, not the EXECUTION
 *     CONTEXT each agent ran under (which prompt version, which model,
 *     which temperature).
 *   - RunScore + RunPlanScore are audit RESULTS — they say what the
 *     auditor judged, not what produced the audited artifact.
 *   - AgentExecution is execution CONTEXT — for each agent firing, the
 *     full set of knobs that influenced its output. Audit rows
 *     reference AgentExecution rows via either the soft FK
 *     `auditorExecutionId` (when an audit row links to its auditor's
 *     row) or the tuple `(runId, agent)` lookup (when joining to the
 *     source agent that produced the audited artifact).
 *
 * Grain decisions:
 *   - One row per (runId, agent, stage). For agent='auditor', `stage`
 *     names which stage was being audited (planner / generator /
 *     healer / analyzer). For agent !== 'auditor', `stage` is undefined.
 *   - Resume-mode runs that SKIP an agent (e.g., resume with no
 *     re-planning) write NO row for that agent — absence is signal
 *     ("agent didn't fire this run"), audit row never exists either.
 *
 * Lives on the BI connection (`getBiConnection()`), so it sits in the
 * `ottotester_bi` database alongside RunMetrics / RunScore /
 * RunPlanScore / ModelPricing. Callers go through `MetricsRepository`;
 * they do NOT import this model directly. Lazy registration matches
 * the sibling-collection pattern — model materialized on first call to
 * `getAgentExecutionModel()` so module load doesn't depend on
 * `connectBiDB()` having resolved.
 */
import { Schema, type Document, type Model } from 'mongoose'
import { getBiConnection } from '../biConnection.js'
import { scopedTrendIndex } from './indexHelpers.js'
import type { RunType } from '@server/db/models/TestExecution.js'

/** The agents that produce audited output, plus the auditor itself.
 * For the auditor, the `stage` field disambiguates which downstream
 * stage was being audited. */
export type AgentName = 'planner' | 'generator' | 'healer' | 'extractor' | 'auditor'

/** When `agent === 'auditor'`, the stage being audited. Matches the
 * downstream agent's name. Undefined for non-auditor agents. */
export type AuditorStage = 'planner' | 'generator' | 'healer' | 'extractor'

export interface IAgentExecution extends Document<string> {
  _id: string

  /** Identity + scope — denormalized at write time, same pattern as
   * RunScore / RunPlanScore so BI filter queries can scope by
   * (workspace | application | variant) without joining to OLTP. */
  runId: string
  workspaceId: string
  applicationId?: string
  variantId?: string

  /** Which agent fired. Required. */
  agent: AgentName
  /** Which stage the auditor scored — REQUIRED when `agent === 'auditor'`,
   * MUST BE UNDEFINED otherwise. The unique index `(runId, agent, stage)`
   * relies on the discriminator so a single run with both planner-stage
   * and generator-stage auditor rows doesn't collide. */
  stage?: AuditorStage

  /** Run mode + sub-mode, denormalized from TestRun so BI can slice by
   * mode without joining. `runType` is the existing discovery/replay
   * facet; `isResume` is the orthogonal "was this a resume" flag (a
   * discovery run can be normal or resumed; replay is its own thing). */
  runType: RunType
  isResume: boolean

  // ── Behavioral knobs ──

  /** Provider:model spec the agent used (e.g. `anthropic:claude-3-5-sonnet-20241022`).
   * Resolved via `resolveAgentConfig` at runtime. Required because
   * every agent firing ran with SOME model. Named `agentModel` rather
   * than `model` to avoid the Mongoose Document.model() method
   * collision — same convention as RunScore.generatedByModel. */
  agentModel: string
  /** Sampling temperature. `null` = provider default applied (not 0).
   * The distinction matters for reproducibility: a row with
   * `temperature: 0` says "we explicitly set 0"; `null` says "we let
   * the provider pick" — different forensic stories. */
  temperature: number | null

  /** Prompt provenance. `promptName` matches the chunk name in
   * promptRepo (e.g. 'planner.system', 'auditor.planner.system').
   * `promptVersion: 0` + `promptVersionId: null` indicates the
   * code-bundled fallback was served (Mongo unreachable or prompt
   * not seeded) — same shape `promptRepo.getActive` returns on the
   * fallback path. */
  promptName: string
  promptVersion: number
  promptVersionId: string | null

  /** Iteration budget. `maxIterations` is the cap (from
   * `MAX_<AGENT>_ITERATIONS` or the per-run override). `iterationsConsumed`
   * is how many the agent actually ran. Both `null` for the auditor
   * (single-call, no iteration loop). */
  maxIterations: number | null
  iterationsConsumed: number | null

  /** Hash of the MCP tool surface the agent had. Composition is
   * `{mcpServerVersion, sortedAllowlist}` hashed via SHA-256, first 16
   * hex chars. Lets BI detect "did changing the allowlist degrade
   * quality?" without storing the full list per row. Undefined for the
   * auditor (no MCP catalog — judge runs a forced-tool LLM call only). */
  toolCatalogHash?: string

  /** Hash of the application context block the agent received (domain
   * + usageContext + summary for planner; just domain + usageContext
   * for generator/healer/analyzer; auditor gets a different shape per
   * stage). SHA-256, first 16 hex. Detect change without storing the
   * full text per row — full text lives on the variant. */
  applicationContextHash?: string

  /** Hash of the per-run free-text inputs that materially shift agent
   * output: `aiInstructions`, `additionalInstructions`. Hashed
   * together. Originals live on the TestRun document. */
  requestInputsHash?: string

  // ── Drill-down + lifecycle ──

  /** Span id of the `agent:<name>` OTel span this execution opened.
   * Lets the BI surface deep-link into Phoenix at the exact agent's
   * span without traversing the trace tree. Mirrors RunMetrics'
   * `phoenixTraceId` field but at finer grain. */
  phoenixSpanId?: string

  /** Reasoning-first output. When the agent emits via a tool
   * that carries a leading `reasoning` field (today: the analyzer's
   * `done` tool; planner/generator/healer/scanner may follow later),
   * the string lands here. Bounded by the schema's
   * `REASONING_MAX_CHARS` cap (500 chars). Nullable for back-compat —
   * older rows have null; agents that don't emit reasoning (the
   * auditor, which carries per-dimension rationale instead, and
   * agents whose forced tool predates the rollout) have null too. */
  reasoning?: string

  startedAt: Date
  endedAt: Date

  /** Schema version of this collection. Bumps when the field set or
   * the semantics of any captured knob change. v1 = the original field set. */
  schemaVersion: number

  /** When this row was written. The (start|end)At pair captures the
   * AGENT's wall-time; this is the write timestamp for the BI row. */
  createdAt: Date
}

const RUN_TYPE_VALUES: readonly RunType[] = ['discovery', 'replay']
const AGENT_NAME_VALUES: readonly AgentName[] = ['planner', 'generator', 'healer', 'extractor', 'auditor']
const AUDITOR_STAGE_VALUES: readonly AuditorStage[] = ['planner', 'generator', 'healer', 'extractor']

const AgentExecutionSchema = new Schema<IAgentExecution>(
  {
    _id: { type: String, required: true },

    runId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    applicationId: String,
    variantId: String,

    agent: { type: String, required: true, enum: [...AGENT_NAME_VALUES] },
    // Optional + enum-constrained. Conditional-required-on-agent
    // semantics enforced at write time in the repo, not at the schema
    // level (Mongoose schema-level conditional required is awkward;
    // the repo's writeAgentExecution validates the invariant).
    stage: { type: String, enum: [...AUDITOR_STAGE_VALUES], default: undefined },

    runType: { type: String, required: true, enum: [...RUN_TYPE_VALUES] },
    isResume: { type: Boolean, required: true, default: false },

    agentModel: { type: String, required: true },
    temperature: { type: Number, default: null },

    promptName: { type: String, required: true },
    promptVersion: { type: Number, required: true, default: 0 },
    promptVersionId: { type: String, default: null },

    maxIterations: { type: Number, default: null },
    iterationsConsumed: { type: Number, default: null },

    toolCatalogHash: String,
    applicationContextHash: String,
    requestInputsHash: String,

    phoenixSpanId: String,

    // Reasoning-first capture. Nullable; no length validation
    // at the Mongo schema (the zod schema on the agent's tool input is
    // the enforcement seam — writes past the cap should not be
    // reachable, but defense-in-depth at the write seam in the repo
    // makes it explicit too).
    reasoning: String,

    startedAt: { type: Date, required: true },
    endedAt: { type: Date, required: true },

    schemaVersion: { type: Number, required: true, default: 1 },

    createdAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'agentExecution' },
)

// Unique compound: one execution row per (runId, agent, stage). The
// `stage` field is `undefined` for non-auditor agents, which Mongo's
// unique index treats as a distinct value (so two planner rows for
// the same run still collide — correct), and as a value distinct from
// any defined stage (so `agent='auditor', stage='planner'` and
// `agent='auditor', stage='generator'` don't collide — also correct).
AgentExecutionSchema.index({ runId: 1, agent: 1, stage: 1 }, { unique: true })

// Time-series indexes for cross-run "trend by combo" reads — the
// foundational BI query path this collection exists for. `workspaceId +
// createdAt` is the dashboard's primary read; application + variant
// compounds use the `scopedTrendIndex` helper (partialFilterExpression
// to skip unscoped rows — see indexHelpers.ts for why).
AgentExecutionSchema.index({ workspaceId: 1, createdAt: -1 })
scopedTrendIndex(AgentExecutionSchema, 'applicationId')
scopedTrendIndex(AgentExecutionSchema, 'variantId')

// "What ran in this agent across runs?" — eval-harness time-series
// query that compares the same agent across runs. createdAt-desc so
// newest-first reads are the natural sort.
AgentExecutionSchema.index({ agent: 1, createdAt: -1 })

let _model: Model<IAgentExecution> | null = null

export function getAgentExecutionModel(): Model<IAgentExecution> {
  if (!_model) {
    _model = getBiConnection().model<IAgentExecution>('AgentExecution', AgentExecutionSchema)
  }
  return _model
}
