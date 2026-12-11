/**
 * Dashboard service for the in-app analytics surface. Composes
 * `MetricsRepository` reads into chart-ready JSON payloads keyed to
 * the four first-pass charts:
 *
 *   - Tool calls per agent (aggregate across the filter window)
 *   - Cost per agent per run (stacked bar, runs along X)
 *   - Tokens by model over time (line chart, day-bucketed)
 *   - Run drill-down (TQI summary + per-test scores + Phoenix link)
 *
 * Lives in `application/bi/` because it's product-specific
 * orchestration: it reads from the `MetricsRepository` interface
 * and produces a shape designed for one specific UI surface. The
 * route handlers in `routes/bi.ts` are thin pass-throughs.
 *
 * Why one function per chart rather than a single
 * "give me everything" payload: charts have different scope rules
 * (some are run-windowed, some are date-windowed, drill-down is
 * per-run), and the dashboard UI fetches them in parallel — a
 * single payload would couple their cache lifetimes and force the
 * whole page to wait on the slowest query.
 */
import { EMBEDDING_AGENT } from '@server/infrastructure/embed/index.js'
import {
  getMetricsRepository,
  getHintRetrievalRepository,
  isGradedCandidateScore,
  planObjectiveSamples,
  type RunMetricsFilter,
} from '@server/infrastructure/bi/index.js'
import { fetchScoresForRun } from '@server/application/agents/auditor/scoresService.js'
import { traceLinkFor } from '@server/infrastructure/observability/index.js'
import { hydrateHintsById } from '@server/domain/hints/retrieval/fetchHints.js'
import type { IRunMetrics, RunMetricsAgentRow } from '@server/db/biModels/RunMetrics.js'
import type { IRunScore } from '@server/db/biModels/RunScore.js'
import type { IRunPlanScore } from '@server/db/biModels/RunPlanScore.js'
import type { IRunHealScore } from '@server/db/biModels/RunHealScore.js'
import type { ICandidateScore } from '@server/db/biModels/CandidateScore.js'
import type { IAgentExecution } from '@server/db/biModels/AgentExecution.js'

import { TestRun } from '@server/db/models/TestRun.js'
/** Filter shape every chart accepts. Empty filter returns the
 * full-scope view; tighter scopes narrow to a single workspace,
 * application, or variant.
 *
 * `workspaceId` is OPTIONAL because the same service powers two
 * mounts. The admin-tier cross-org surface (`/api/admin/bi/*`) omits
 * it and gates on `requireSuperadmin`; the repo queries then skip the
 * workspaceId predicate and return runs across every workspace. The
 * workspace surface (`/api/workspaces/:wid/bi/*`) sets it from the
 * resolved workspace and gates on `requireWorkspaceMember` + `testRuns.read` — the
 * permission every other run-reading route uses, since the subject
 * is a run rather than a billing record. It exposes the run
 * drill-down only; which charts join it is later work. */
export interface DashboardFilter {
  workspaceId?: string
  /** Admin-tier cross-workspace filter. Set by the admin
   * mount when the operator picks an org from the FilterBar; the
   * route layer resolves the org to its workspace ids and passes
   * them as `workspaceIds`. Mutually exclusive with `workspaceId`
   * in practice — the resolver sets one OR the other. */
  workspaceIds?: readonly string[]
  applicationId?: string
  variantId?: string
  /** Test case scope. Threaded through every chart now, not just
   * Agent Memory — mcpSteps became the only step representation,
   * removing the lossy derivation that
   * previously made per-test joins meaningless on run-level
   * aggregates. The Models surface still ignores `testCaseId` (its
   * runScore docs key on `testName`, not testCaseId — accurate
   * scoping needs a follow-up join). */
  testCaseId?: string
  /** Inclusive lower bound on `runMetrics.completedAt`. Charts
   * default this to "last 30 days" at the route layer so empty-filter
   * requests don't scan the entire collection. */
  completedAfter?: Date
  /** Inclusive upper bound on `runMetrics.completedAt`.
   * Optional — when unset the upper bound is "now." Used together
   * with `completedAfter` to express a custom from/to range. */
  completedBefore?: Date
  /** Run type. `'discovery'` | `'replay'`; combined with
   * `isResume` to express discovery-fresh vs discovery-resume. */
  runType?: 'discovery' | 'replay'
  /** Discovery-fresh (false) vs discovery-resume (true). Set
   * only when the operator picked the resume sub-option. */
  isResume?: boolean
  /** "Runs where this agent fired" — one of the five in-run
   * agents (planner/generator/healer/extractor/auditor). */
  agent?: string
  /** "Runs that used this model spec". */
  modelSpec?: string
  /** Maximum runs to consider. Routes default to 100. */
  limit?: number
}

// ── Run picker (Analytics FilterBar) ────────────────────────────

/** One option in the Analytics "Run" picker. The lightweight
 * shape the FilterBar renders — outcome + type + time + id. The BI
 * store carries no run *name*; surfacing one would need a BI→OLTP join,
 * deferred to a follow-up. */
export interface RunPickerRow {
  runId: string
  /** ISO 8601 — the run's completion time. */
  completedAt: string
  runType: 'discovery' | 'replay' | null
  testsPassed: number
  testsFailed: number
  testsSkipped: number
}

/** Filter for `getRecentRunsForPicker`. Scopes the recent-runs list to
 * the active FilterBar selection. `orgId` goes straight to the repo —
 * `RunMetrics` carries a denormalized, indexed `orgId`, so no
 * org→workspaces resolution is needed for this read. (Run id is
 * per-run, not per-test-case, so `testCaseId` deliberately isn't a
 * facet here.) */
export interface RunPickerFilter {
  orgId?: string
  workspaceId?: string
  applicationId?: string
  variantId?: string
  /** Inclusive lower bound on `completedAt`. */
  completedAfter?: Date
  /** Inclusive upper bound on `completedAt` — set when the operator
   * picked a custom from/to range so the picker's window matches the
   * charts'. */
  completedBefore?: Date
  limit?: number
}

/** Recent runs for the Analytics "Run" picker, newest-first, scoped by
 * the active filter and capped. Reuses `findRunMetrics` (already sorted
 * `completedAt` desc with the exact fields the picker needs) so there's
 * no new query path. */
export async function getRecentRunsForPicker(
  filter: RunPickerFilter,
): Promise<RunPickerRow[]> {
  const repo = getMetricsRepository()
  const rows = await repo.findRunMetrics({
    orgId: filter.orgId,
    workspaceId: filter.workspaceId,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    completedAfter: filter.completedAfter,
    completedBefore: filter.completedBefore,
    limit: filter.limit ?? 25,
  })
  return rows.map(toRunPickerRow)
}

/** A run metrics doc in the picker's shape. The one builder for that
 * row: the Observability page's run list reuses it. */
function toRunPickerRow(r: IRunMetrics): RunPickerRow {
  return {
    runId: r.runId,
    completedAt:
      r.completedAt instanceof Date ? r.completedAt.toISOString() : String(r.completedAt),
    runType: r.runType ?? null,
    testsPassed: r.testsPassed,
    testsFailed: r.testsFailed,
    testsSkipped: r.testsSkipped,
  }
}

// ── Run / agent / model filter params ───────────────────────────
//
// Shared so the charts filter (`bi.ts` parseFilter) and the Model picker
// (`biPickers.ts`) decode the SAME URL contract — drift here would make a
// filter and its option list silently disagree.

/** The five agents that fire INSIDE a pipeline run (and so appear in
 * `RunMetrics.runAgents`). Scanner + proposer run out-of-run — their
 * spend is in `OrgUsage`, tracked separately. */
// `dedupJudge` is the LLM dedup judge — the "Deduper", now a
// first-class assignable agent: it has its own model + temperature
// knobs and is listed in `ADMIN_AGENT_NAMES`. It appears here because its
// spend attributes separately from the planner (`canonicalAgentName` maps
// `agent:dedupJudge` → `dedupJudge`). Analytics still renders it as
// "Deduplication judge" (that human label lives with the analytics UI).
export const RUN_AGENTS = ['planner', 'generator', 'healer', 'extractor', 'auditor', 'dedupJudge'] as const
export type RunAgent = (typeof RUN_AGENTS)[number]

/** Decode the single `runType` URL value into the `{ runType, isResume }`
 * pair the BI rows carry. Unknown value → no narrow (`{}`). */
export function decodeRunType(value: string): { runType?: 'discovery' | 'replay'; isResume?: boolean } {
  switch (value) {
    case 'discovery': return { runType: 'discovery', isResume: false }
    case 'discovery_resume': return { runType: 'discovery', isResume: true }
    case 'replay': return { runType: 'replay' }
    default: return {}
  }
}

/** Scope for the Model picker — same shape the `/runs` picker parses
 * (orgId passed straight through; `RunMetrics` carries it denormalized),
 * plus the run/agent narrows. NO `modelSpec` — that's the whole point. */
export interface ModelPickerFilter {
  orgId?: string
  workspaceId?: string
  applicationId?: string
  variantId?: string
  runType?: 'discovery' | 'replay'
  isResume?: boolean
  agent?: string
  completedAfter?: Date
  completedBefore?: Date
}

/** Distinct model specs across the runs matching `filter`,
 * powering the Analytics Model picker. `modelSpec` is absent from the
 * input by design so the dropdown lists every in-scope model and never
 * collapses to its own current selection. */
export async function getDistinctModelsForPicker(filter: ModelPickerFilter): Promise<string[]> {
  const repo = getMetricsRepository()
  return repo.distinctModelSpecs({
    orgId: filter.orgId,
    workspaceId: filter.workspaceId,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    runType: filter.runType,
    isResume: filter.isResume,
    agent: filter.agent,
    completedAfter:
      filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    completedBefore: filter.completedBefore,
  })
}

// ── Chart 1: tool calls per agent (aggregated) ──────────────────

export interface ToolCallsByAgentRow {
  agent: string
  tool: string
  count: number
}

export interface ToolCallsByAgentPayload {
  runCount: number
  rows: ToolCallsByAgentRow[]
}

/** Sum tool-call counts across every run matching the filter,
 * grouped by `(agent, tool)`. Echarts renders this as a grouped /
 * stacked bar chart with agent on one axis and tool as the series. */
export async function getToolCallsByAgent(
  filter: DashboardFilter,
): Promise<ToolCallsByAgentPayload> {
  const runs = await fetchRuns(filter)
  const acc = new Map<string, number>()
  for (const run of runs) {
    for (const [agent, agentRow] of Object.entries(run.byAgent ?? {})) {
      for (const [tool, toolRow] of Object.entries(agentRow.tools ?? {})) {
        const key = `${agent}|${tool}`
        acc.set(key, (acc.get(key) ?? 0) + toolRow.callCount)
      }
    }
  }
  const rows: ToolCallsByAgentRow[] = []
  for (const [key, count] of acc) {
    const [agent, tool] = key.split('|')
    rows.push({ agent, tool, count })
  }
  // Stable order: agent ascending, then tool ascending. Lets the
  // chart legend's series order stay consistent across reloads.
  rows.sort((a, b) =>
    a.agent === b.agent ? a.tool.localeCompare(b.tool) : a.agent.localeCompare(b.agent),
  )
  return { runCount: runs.length, rows }
}

// ── Chart 2: cost per agent per run ─────────────────────────────

export interface CostByAgentRunRow {
  runId: string
  completedAt: Date
  /** Per-agent cost in cents. Keys are agent names; values sum to
   * the run's `totalCostCents`. Agents that contributed zero cost
   * in this run are omitted (echarts skips zero-value bars). */
  byAgent: Record<string, number>
}

export interface CostByAgentPayload {
  runs: CostByAgentRunRow[]
}

/** Stacked bar by run. Runs sorted oldest-first so the X axis reads
 * left-to-right chronologically; echarts will paginate / scroll if
 * the run count exceeds the chart's viewport. */
export async function getCostByAgent(filter: DashboardFilter): Promise<CostByAgentPayload> {
  const runs = await fetchRuns(filter)
  runs.sort((a, b) => +new Date(a.completedAt) - +new Date(b.completedAt))
  return {
    runs: runs.map(run => ({
      runId: run.runId,
      completedAt: run.completedAt,
      byAgent: extractAgentCosts(run.byAgent ?? {}),
    })),
  }
}

function extractAgentCosts(byAgent: Record<string, RunMetricsAgentRow>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [agent, row] of Object.entries(byAgent)) {
    if (row.costCents > 0) out[agent] = row.costCents
  }
  return out
}

// ── Chart 3: tokens by model over time ──────────────────────────

export interface TokensByModelPoint {
  /** UTC date at midnight — bucketed by day. */
  date: string
  tokens: number
}

export interface TokensByModelSeries {
  modelSpec: string
  points: TokensByModelPoint[]
}

export interface TokensByModelPayload {
  series: TokensByModelSeries[]
}

/** Sum total tokens per (modelSpec, day) across the filter window.
 * Day bucketing in UTC so the same chart renders identically for
 * users in different timezones — the frontend handles local-time
 * display from there. */
export async function getTokensByModel(filter: DashboardFilter): Promise<TokensByModelPayload> {
  const runs = await fetchRuns(filter)
  // (modelSpec → (day → tokens))
  const acc = new Map<string, Map<string, number>>()
  for (const run of runs) {
    const day = toUtcDayKey(run.completedAt)
    for (const [modelSpec, row] of Object.entries(run.byModel ?? {})) {
      const dayMap = acc.get(modelSpec) ?? new Map<string, number>()
      dayMap.set(day, (dayMap.get(day) ?? 0) + (row.totalTokens ?? 0))
      acc.set(modelSpec, dayMap)
    }
  }
  const series: TokensByModelSeries[] = []
  for (const [modelSpec, dayMap] of acc) {
    const points: TokensByModelPoint[] = []
    for (const [date, tokens] of dayMap) points.push({ date, tokens })
    points.sort((a, b) => a.date.localeCompare(b.date))
    series.push({ modelSpec, points })
  }
  // Stable model order for the legend — sort by total tokens
  // descending so the dominant models appear first in the legend.
  series.sort(
    (a, b) =>
      sumPoints(b.points) - sumPoints(a.points) || a.modelSpec.localeCompare(b.modelSpec),
  )
  return { series }
}

function sumPoints(points: readonly TokensByModelPoint[]): number {
  return points.reduce((acc, p) => acc + p.tokens, 0)
}

function toUtcDayKey(date: Date | string): string {
  const d = new Date(date)
  // ISO YYYY-MM-DD in UTC — sorts lexicographically and is unambiguous.
  return d.toISOString().slice(0, 10)
}

// ── Chart 4: run drill-down ─────────────────────────────────────

/** Per-run plan-quality radar. Plan-level dims come straight
 * off the run's RunPlanScore; `oracleQuality` / `stepExecutability` are
 * means across the plan's per-test entries (the same axes the cross-run
 * `PqiRadar` uses). `null` when the run had no plan audit. */
export interface RunPlanRadar {
  objectiveCompletion: number
  oracleQuality: number
  stepExecutability: number
  /** Composite PQI 0–100. */
  pqi: number
}

/** Per-run heal-quality radar. Means across the run's heal
 * scores (4 always-present dimensions). `null` when no test was
 * healed. */
export interface RunHealRadar {
  intentPreservation: number
  repairCorrectness: number
  oraclePreservation: number
  patchMinimality: number
  /** Mean composite HQI 0–100 across the healed tests. */
  hqi: number
  /** How many tests were healed in this run. */
  healCount: number
}

export interface RunDrillDownPayload {
  runMetrics: IRunMetrics
  /** Auditor scores for the run, sourced through the
   * Mongo-canonical `scoresService.fetchScoresForRun`. Empty
   * when the audit didn't run or scores aren't yet persisted. */
  scoreSummary: Awaited<ReturnType<typeof fetchScoresForRun>>['summary']
  scores: Awaited<ReturnType<typeof fetchScoresForRun>>['scores']
  /** Plan-quality radar for this run, or null when there was no plan
   * audit (e.g. a discovery run, or a pre-audit run). */
  planRadar: RunPlanRadar | null
  /** Heal-quality radar for this run, or null when nothing was healed
   * (a clean run). */
  healRadar: RunHealRadar | null
  /** Scripts this run actually generated. Read off the TestRun, which
   * is where the orchestrator stamps it live — the drill-down serves runs that
   * may still be in flight, before the BI rollup exists. (Finalize populates
   * `runMetrics.testScriptCount` from the same source; this is the
   * pre-finalize read, not a duplicate of it.) A model comparison gates on this: a
   * quality score for a run that generated nothing is not a measurement, and
   * nine such rows were recorded before it existed. */
  generatedCount: number | null
  /** The normal tests this run's plan saved, and how many of them the
   * generator wrote a script for, read off the TestRun like
   * `generatedCount`. The Generation quality card shows "N of M written"
   * only when both are set: null on a run that didn't plan, a plan-only
   * run, and runs from before the counts were saved. */
  testsPlanned: number | null
  testsWritten: number | null
  /** Which model each agent actually ran, keyed by agent name.
   * Sourced from `AgentExecution.agentModel`. Empty for older runs
   * that have no AgentExecution rows. */
  agentModels: Record<string, string>
}

/** Stitch the per-run rollup and the auditor scores into a single
 * drill-down payload. Returns `null` when no `runMetrics` document
 * exists for the run — the route maps that to a 404. The run's trace
 * link is not here: trace links live on the Observability page
 * (`getRecentRunsWithTraceLinks`). */
export async function getRunDrillDown(
  filter: DashboardFilter,
  runId: string,
): Promise<RunDrillDownPayload | null> {
  const repo = getMetricsRepository()
  const runMetrics = await repo.findRunMetricsByRunId(runId)
  if (!runMetrics) return null
  // Workspace scope check — a runId belonging to a different
  // workspace must not leak through. The route layer also enforces
  // workspace scope via middleware; this is defense in depth.
  //
  // When the caller is the admin-tier mount (no `filter.workspaceId`),
  // the scope check is intentionally skipped — superadmin runs see
  // every workspace's drill-down, gated by `requireSuperadmin` at
  // the route layer.
  if (filter.workspaceId && runMetrics.workspaceId !== filter.workspaceId) return null

  // The operational run doc, for fields BI never materialized — `generatedCount`
  // is stamped there by the orchestrator after generation. Fetched AFTER the
  // workspace scope check so an out-of-scope request costs no extra query.
  const runDoc = await TestRun.findById(runId).select('generatedCount testsPlanned testsWritten').lean()

  // Fetch the auditor scores + the plan/heal stage scores + the
  // per-agent execution rows in parallel. All four are
  // keyed on runId; none depends on another.
  const [scoresResponse, planScore, healScores, agentExecs] = await Promise.all([
    fetchScoresForRun(runId),
    repo.findRunPlanScoreByRunId(runId),
    repo.findRunHealScoresByRunId(runId),
    repo.findAgentExecutionsByRunId(runId),
  ])

  // The per-call rows are for the token count check, not this screen,
  // and run to hundreds on a long run, so they stay on the server. This
  // copy was read for this request alone.
  delete runMetrics.calls
  return {
    runMetrics,
    scoreSummary: scoresResponse.summary,
    scores: scoresResponse.scores,
    planRadar: buildPlanRadar(planScore),
    healRadar: buildHealRadar(healScores),
    agentModels: buildAgentModels(agentExecs, runMetrics.byAgent),
    generatedCount: runDoc?.generatedCount ?? null,
    testsPlanned: runDoc?.testsPlanned ?? null,
    testsWritten: runDoc?.testsWritten ?? null,
  }
}

/** Mean of a number list; 0 for an empty list (callers guard the
 * "no data" case before rendering). */
function meanOf(nums: number[]): number {
  if (nums.length === 0) return 0
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

/** Build the per-run PQI radar from the run's plan score. Each dim is
 * the mean over the plan's per-test entries; an older row's plan-wide
 * objective score passes through (`planObjectiveSamples`). `null` when
 * the run had no plan audit. */
function buildPlanRadar(plan: IRunPlanScore | null): RunPlanRadar | null {
  if (!plan) return null
  return {
    objectiveCompletion: meanOf(planObjectiveSamples(plan)),
    oracleQuality: meanOf(plan.tests.map((t) => t.oracleQuality)),
    stepExecutability: meanOf(plan.tests.map((t) => t.stepExecutability)),
    pqi: plan.pqi,
  }
}

/** Build the per-run HQI radar by averaging the run's heal scores
 * (4 dimensions, all always-present). `null` when nothing was
 * healed. */
function buildHealRadar(heals: IRunHealScore[]): RunHealRadar | null {
  if (!heals || heals.length === 0) return null
  return {
    intentPreservation: meanOf(heals.map((h) => h.intentPreservation)),
    repairCorrectness: meanOf(heals.map((h) => h.repairCorrectness)),
    oraclePreservation: meanOf(heals.map((h) => h.oraclePreservation)),
    patchMinimality: meanOf(heals.map((h) => h.patchMinimality)),
    hqi: meanOf(heals.map((h) => h.hqi)),
    healCount: heals.length,
  }
}

/** Map each agent to the model it ran. One model per agent; the auditor
 * has multiple stage rows that share a model, so the first wins. */
function buildAgentModels(
  execs: IAgentExecution[],
  byAgent: Record<string, RunMetricsAgentRow>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const e of execs ?? []) {
    if (e.agentModel && !out[e.agent]) out[e.agent] = e.agentModel
  }
  // Fall back to the model the rollup recorded. Agent-execution
  // rows only exist for pipeline phases, so any other token consumer —
  // embedding is the one this shipped for — showed a dash in the model
  // column no matter how its spend was attributed. Execution rows still
  // win where they exist: they name the model the phase was configured
  // with, while the rollup names the one that produced the most output.
  for (const [agent, row] of Object.entries(byAgent ?? {})) {
    if (row.modelSpec && !out[agent]) out[agent] = row.modelSpec
  }
  return out
}

// ── Recent runs with trace links (Observability page) ───────────

/** One run on the Observability page: the Analytics run picker's row,
 * plus the run's link into the tracing tool. `traceLink` is null when
 * the run saved no trace, or its tool cannot build a link here (see
 * `traceLinkFor`). `hasTrace` tells those two apart for the screen. */
export interface TracedRunRow extends RunPickerRow {
  hasTrace: boolean
  traceLink: { label: string; url: string } | null
}

/** The newest runs across every workspace, each with its trace link.
 * Built on the same `findRunMetrics` read and row shape as the Analytics
 * run picker, so the two lists agree. Links are built here, server-side,
 * by the tool's adapter: the browser never learns a tool's address layout
 * or its project id. */
export async function getRecentRunsWithTraceLinks(limit = 50): Promise<TracedRunRow[]> {
  const repo = getMetricsRepository()
  const rows = await repo.findRunMetrics({ limit })
  return Promise.all(
    rows.map(async (r) => ({
      ...toRunPickerRow(r),
      hasTrace: Boolean(r.phoenixTraceId),
      traceLink: await traceLinkFor(r.phoenixTraceId, r.traceTool),
    })),
  )
}

// ── Shared loader ───────────────────────────────────────────────

/** Single read used by the list charts. Defaults the window to "last
 * 30 days" when the filter doesn't specify so an unfiltered call
 * doesn't scan the entire collection.
 *
 * Threads `workspaceIds`, `completedBefore`, and an
 * optional `testCaseId` narrow. The testCaseId narrow fans out via
 * `RunScore.runId IN (...) for testCaseId = X` because `RunMetrics`
 * has no `testCaseId` column — passing the resolved runIds[] to the
 * repo. When no scores match the testCaseId in window, this returns
 * `[]` (the operator filtered to a test case that never ran).
 */
async function fetchRuns(filter: DashboardFilter): Promise<IRunMetrics[]> {
  const scope = await runScopeFilter(filter)
  if (scope === null) return []
  return getMetricsRepository().findRunMetrics({ ...scope, limit: filter.limit ?? 100 })
}

/** The run-side scope and window for a dashboard filter, or `null` when a
 * `testCaseId` narrow matches no runs. One mapping for every run read, so
 * the capped and uncapped readers agree on which runs are in scope.
 * `filter.limit` is not part of it. */
async function runScopeFilter(filter: DashboardFilter): Promise<RunMetricsFilter | null> {
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  let runIds: readonly string[] | undefined
  if (filter.testCaseId) {
    const resolved = await resolveRunIdsForTestCase(filter)
    // `null` = precondition not met (no app/variant narrow) — fall
    // through to the unnarrowed run set rather than zero out the
    // chart silently. `[]` = precondition met but no runs match —
    // honor the narrow.
    if (resolved !== null) {
      if (resolved.length === 0) return null
      runIds = resolved
    }
  }
  return {
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    runType: filter.runType,
    isResume: filter.isResume,
    agent: filter.agent,
    modelSpec: filter.modelSpec,
    completedAfter,
    completedBefore: filter.completedBefore,
    runIds,
  }
}

/** Resolve the run ids to pre-narrow a capped score fetch to, given the
 * row-level Model filter. On the score-based quality surfaces the
 * Model filter means "rows PRODUCED by this model", which isn't a pure DB
 * predicate (the planner's model comes from an `AgentExecution` join) — but
 * the score fetch is capped (`REPORT_ROW_CAP` / the chart caps). So when a
 * model is selected we first resolve the runs that USED it (the same
 * `modelSpecs` array-contains the usage charts use) and constrain the score
 * fetch to those runs BEFORE the cap; the exact per-row filter then runs in
 * memory over the narrowed set, so a model whose rows sit in the truncated
 * tail is never falsely dropped.
 *
 * Returns `undefined` when no model is selected (no narrow); `[]` when a
 * model is selected but no in-scope run used it (→ an empty, filtered view,
 * not an unfiltered fallback). Shared by the chart builders here and the
 * report builders in `qualityReports.ts`. */
export async function resolveModelScopeRunIds(
  filter: DashboardFilter,
): Promise<readonly string[] | undefined> {
  if (!filter.modelSpec) return undefined
  const repo = getMetricsRepository()
  return repo.distinctRunIdsForModel({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    runType: filter.runType,
    isResume: filter.isResume,
    agent: filter.agent,
    modelSpec: filter.modelSpec,
    completedAfter:
      filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
    completedBefore: filter.completedBefore,
  })
}

/** Resolve a TestCase id to its name. Single-source for both
 * `resolveRunIdsForTestCase` and `getQualityCharts` so the dynamic
 * import + lookup happens once per request, not twice. Returns null
 * when the id doesn't resolve. */
async function resolveTestCaseName(testCaseId: string): Promise<string | null> {
  const { TestCase } = await import('@server/db/models/TestCase.js')
  const tc = await TestCase.findById(testCaseId).select('name').lean<{ name: string }>()
  return tc?.name ?? null
}

/** For a `testCaseId`-narrowed filter, pull the set of runs that
 * exercised that test case in the window.
 *
 * `RunScore` does not carry a `testCaseId` column — it keys per-test
 * scoring on `testName`. v1 joins on `testName === TestCase.name`,
 * which is correct ONLY when the operator has narrowed by
 * application OR variant (test-case names CAN collide across
 * apps/variants — "Smoke test", "Checkout" — so the join can
 * conflate distinct cases without the upstream narrow). Callers
 * MUST verify the precondition before calling; this function
 * returns `null` when it's not met, and `fetchRuns` falls back to
 * the unnarrowed run set in that case.
 *
 * The 5000-row cap on `findRunScores` is documented as a
 * known-approximation limit: for a popular test case in a wide
 * window this silently truncates. A follow-up should add
 * `RunScore.testCaseId` and use a distinct-runId aggregation.
 */
async function resolveRunIdsForTestCase(filter: DashboardFilter): Promise<readonly string[] | null> {
  if (!filter.testCaseId) return null
  // Precondition: testCaseId narrow only safe when paired with
  // applicationId or variantId. Without one, the testName join can
  // conflate same-named cases from different apps.
  if (!filter.applicationId && !filter.variantId) return null
  const name = await resolveTestCaseName(filter.testCaseId)
  if (!name) return []
  const repo = getMetricsRepository()
  const createdAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const scores = await repo.findRunScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    testName: name,
    createdAfter,
    createdBefore: filter.completedBefore,
    limit: 5000,
  })
  return Array.from(new Set(scores.map(s => s.runId)))
}

// ── KPI summary (top strip) ─────────────────────────────────────

export interface KpiSummaryPayload {
  runCount: number
  totalCostCents: number
  totalTokens: number
  meanTqi: number | null
  totalPlaywrightRuntimeMs: number
  totalPipelineWallMs: number
  windowStart: string | null
  windowEnd: string | null
}

export async function getKpiSummary(filter: DashboardFilter): Promise<KpiSummaryPayload> {
  const runs = await fetchRuns(filter)
  if (runs.length === 0) {
    return {
      runCount: 0,
      totalCostCents: 0,
      totalTokens: 0,
      meanTqi: null,
      totalPlaywrightRuntimeMs: 0,
      totalPipelineWallMs: 0,
      windowStart: null,
      windowEnd: null,
    }
  }
  let totalCostCents = 0
  let totalTokens = 0
  let totalPwMs = 0
  let totalPipMs = 0
  let tqiSum = 0
  let tqiCount = 0
  let windowStart = +new Date(runs[0].completedAt)
  let windowEnd = +new Date(runs[0].completedAt)
  for (const r of runs) {
    totalCostCents += r.totalCostCents ?? 0
    totalTokens += r.totalTokens ?? 0
    totalPwMs += r.playwrightRuntimeMs ?? 0
    totalPipMs += r.pipelineWallMs ?? 0
    if (r.tqi?.mean !== undefined) {
      tqiSum += r.tqi.mean
      tqiCount++
    }
    const t = +new Date(r.completedAt)
    if (t < windowStart) windowStart = t
    if (t > windowEnd) windowEnd = t
  }
  return {
    runCount: runs.length,
    totalCostCents,
    totalTokens,
    meanTqi: tqiCount > 0 ? Math.round(tqiSum / tqiCount) : null,
    totalPlaywrightRuntimeMs: totalPwMs,
    totalPipelineWallMs: totalPipMs,
    windowStart: new Date(windowStart).toISOString(),
    windowEnd: new Date(windowEnd).toISOString(),
  }
}

// ── Quality charts ──────────────────────────────────────────────

export interface TqiTrendPoint {
  runId: string
  completedAt: string
  tqi: number
}

export interface TqiRadar {
  behaviorCorrectness: number
  assertionQuality: number
  flakeResistance: number
  locatorStrategy: number
  maintainability: number
}

export interface TqiDistributionBucket {
  /** Inclusive lower bound of the TQI bucket (0, 10, 20, …, 90). */
  bucket: number
  count: number
}

export interface AntiPatternRatePoint {
  date: string
  emptyAssertion: number
  urlRegexOr: number
  silentSkipGuard: number
  wholePageVisible: number
  cantFail: number
  caughtCheck: number
  signInPageCheck: number
  yesNoCheck: number
  /** Total tests scored that day — denominator for "X% had flag Y". */
  totalTests: number
}

export interface QualityChartsPayload {
  /** Per-run mean TQI, oldest-first. Empty when no runs have TQI. */
  tqiTrend: TqiTrendPoint[]
  /** Mean across all runScore docs for the radar. Null when no
   * runScore docs exist in the window. */
  radar: TqiRadar | null
  /** Histogram of per-test TQI values, bucketed in 10-point bins
   * (0–9, 10–19, …, 90–100). 100 collapses into the 90 bucket
   * because echarts category axes prefer fixed-width bins. */
  distribution: TqiDistributionBucket[]
  /** Anti-pattern flag count per UTC day. Useful as a stacked area
   * over time to see whether new flag classes are creeping in. */
  antiPatternRate: AntiPatternRatePoint[]
}

export async function getQualityCharts(filter: DashboardFilter): Promise<QualityChartsPayload> {
  const runs = await fetchRuns(filter)
  // TQI trend — from runMetrics.tqi.mean per run (oldest first).
  let tqiTrend: TqiTrendPoint[] = runs
    .filter(r => r.tqi?.mean !== undefined)
    .map(r => ({
      runId: r.runId,
      completedAt: new Date(r.completedAt).toISOString(),
      tqi: r.tqi!.mean,
    }))
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  // For per-test detail (radar + distribution + anti-patterns) we
  // pull runScore docs across the filter window. The repo's
  // findRunScores filter uses `createdAt`; runScore.createdAt
  // tracks the audit emit time so it's a reasonable proxy for
  // "scores written within this window."
  const repo = getMetricsRepository()
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  // testCaseId narrow: resolve to the case's testName and
  // pass it as a server-side filter so the radar/distribution/
  // anti-pattern numbers reflect just that test's scores. Same
  // app/variant precondition as `resolveRunIdsForTestCase` —
  // without an upstream narrow the testName join can conflate
  // same-named cases across apps.
  let testName: string | undefined
  if (filter.testCaseId && (filter.applicationId || filter.variantId)) {
    const name = await resolveTestCaseName(filter.testCaseId)
    if (!name) {
      // Operator filtered to a test case that doesn't exist — show
      // an empty quality surface rather than the whole-window aggregate.
      return { tqiTrend, radar: null, distribution: [], antiPatternRate: [] }
    }
    testName = name
  }
  const scores = await repo.findRunScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    testName,
    createdAfter: completedAfter,
    createdBefore: filter.completedBefore,
    // Row-level Model filter pushed to the DB (generator model
    // is stamped on each score); cap-safe, only matching rows count.
    ...(filter.modelSpec ? { generatedByModel: filter.modelSpec } : {}),
    // Larger cap than runs — Slice C list cap is 100; the per-test
    // detail is ~5/run so ~500 in 100 runs.
    limit: 1000,
  })

  // When a model is selected, rebuild the TQI trend from the
  // model-filtered scores (mean TQI per run) so it agrees with the filtered
  // table and the other charts (aggregate-AFTER-filter). The default path
  // keeps the cheaper run-level trend built from runMetrics above.
  if (filter.modelSpec) {
    const byRun = new Map<string, { sum: number; n: number }>()
    for (const s of scores) {
      const m = byRun.get(s.runId) ?? { sum: 0, n: 0 }
      m.sum += s.tqi
      m.n++
      byRun.set(s.runId, m)
    }
    tqiTrend = runs
      .filter(r => byRun.has(r.runId))
      .map(r => ({
        runId: r.runId,
        completedAt: new Date(r.completedAt).toISOString(),
        tqi: round2(byRun.get(r.runId)!.sum / byRun.get(r.runId)!.n),
      }))
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt))
  }

  // Radar — mean across all runScore docs in the window. Skips
  // null when no scores exist.
  let radar: TqiRadar | null = null
  if (scores.length > 0) {
    let bc = 0, aq = 0, fr = 0, ls = 0, mn = 0
    for (const s of scores) {
      bc += s.behaviorCorrectness
      aq += s.assertionQuality
      fr += s.flakeResistance
      ls += s.locatorStrategy
      mn += s.maintainability
    }
    const n = scores.length
    radar = {
      behaviorCorrectness: round2(bc / n),
      assertionQuality: round2(aq / n),
      flakeResistance: round2(fr / n),
      locatorStrategy: round2(ls / n),
      maintainability: round2(mn / n),
    }
  }

  // Distribution — bucket per-test TQI into 10-point bins.
  const distribution: TqiDistributionBucket[] = Array.from({ length: 10 }, (_, i) => ({
    bucket: i * 10,
    count: 0,
  }))
  for (const s of scores) {
    // TQI is 0-100 inclusive; 100 collapses into the top bucket.
    const idx = Math.min(9, Math.floor(s.tqi / 10))
    distribution[idx].count++
  }

  // Anti-pattern rate per UTC day.
  const apByDay = new Map<string, { e: number; u: number; s: number; w: number; c: number; k: number; i: number; y: number; total: number }>()
  for (const s of scores) {
    const day = new Date(s.createdAt).toISOString().slice(0, 10)
    const row = apByDay.get(day) ?? { e: 0, u: 0, s: 0, w: 0, c: 0, k: 0, i: 0, y: 0, total: 0 }
    row.total++
    if (s.antiPatterns.emptyAssertion) row.e++
    if (s.antiPatterns.urlRegexOr) row.u++
    if (s.antiPatterns.silentSkipGuard) row.s++
    if (s.antiPatterns.wholePageVisible) row.w++
    if (s.antiPatterns.cantFail) row.c++
    if (s.antiPatterns.caughtCheck) row.k++
    if (s.antiPatterns.signInPageCheck) row.i++
    if (s.antiPatterns.yesNoCheck) row.y++
    apByDay.set(day, row)
  }
  const antiPatternRate: AntiPatternRatePoint[] = []
  for (const [date, r] of apByDay) {
    antiPatternRate.push({
      date,
      emptyAssertion: r.e,
      urlRegexOr: r.u,
      silentSkipGuard: r.s,
      wholePageVisible: r.w,
      cantFail: r.c,
      caughtCheck: r.k,
      signInPageCheck: r.i,
      yesNoCheck: r.y,
      totalTests: r.total,
    })
  }
  antiPatternRate.sort((a, b) => a.date.localeCompare(b.date))

  return { tqiTrend, radar, distribution, antiPatternRate }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

// ── Plan quality charts (PQI) ───────────────────────────────────

/** Per-run mean PQI point on the trend line. */
export interface PqiTrendPoint {
  runId: string
  /** ISO 8601 — the audit's createdAt (when the planner audit was
   * recorded). The array is sorted OLDEST-FIRST so the line chart
   * reads naturally left-to-right (matches `tqiTrend`'s ordering;
   * earlier doc revision claimed "newest first" — that was wrong). */
  completedAt: string
  pqi: number
}

/** Radar averages — one number per LLM-scored dimension (three
 * dimensions, all always-present, so the radar is a plain per-dimension
 * mean with no N/A-aware axis). */
export interface PqiRadar {
  objectiveCompletion: number
  oracleQuality: number
  stepExecutability: number
}

/** Histogram bucket for the per-plan PQI distribution. */
export interface PqiDistributionBucket {
  /** Lower edge of the 10-point bin (0, 10, 20, …, 90). */
  bucket: number
  count: number
}

/** One row per UTC day with per-flag counts. */
export interface PqiFlagRatePoint {
  /** ISO date `YYYY-MM-DD`. */
  date: string
  testWithNoExpects: number
  outcomeStepMissingExpect: number
  weakExpect: number
  duplicateTestNames: number
  missingFixtureForRole: number
  /** Total plans audited on this day — denominator for the stacked
   * area to show rate vs absolute count if the UI ever switches. */
  totalPlans: number
}

export interface PlanQualityChartsPayload {
  pqiTrend: PqiTrendPoint[]
  radar: PqiRadar | null
  distribution: PqiDistributionBucket[]
  flagRate: PqiFlagRatePoint[]
  /** Total runs audited in the window. */
  totalPlans: number
}

export async function getPlanQualityCharts(filter: DashboardFilter): Promise<PlanQualityChartsPayload> {
  // Read all runPlanScore docs within the filter window. Cap at 1000
  // — same upper bound as `getQualityCharts`. Window-narrowing
  // semantics mirror RunScore: filter by createdAt (audit emit time).
  const repo = getMetricsRepository()
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  // The planner model lives on AgentExecution, not the plan-score
  // doc, so the row-level Model filter is a two-step: pre-narrow to runs
  // that used the model BEFORE the cap, then keep only rows the PLANNER
  // produced with it. Every chart below derives from `planScores`, so this
  // one filter makes them all agree with the table.
  const modelRunIds = await resolveModelScopeRunIds(filter)
  let planScores = await repo.findRunPlanScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter: completedAfter,
    createdBefore: filter.completedBefore,
    ...(modelRunIds ? { runIds: modelRunIds } : {}),
    limit: 1000,
  })
  if (filter.modelSpec) {
    const execs = await repo.findAgentExecutionsByRunIds(
      Array.from(new Set(planScores.map(p => p.runId))),
    )
    const plannerModelByRun = new Map<string, string>()
    for (const ae of execs) {
      if (ae.agent === 'planner' && ae.agentModel) plannerModelByRun.set(ae.runId, ae.agentModel)
    }
    // `=== spec` also drops runs with no resolvable planner model ("Unknown").
    planScores = planScores.filter(p => plannerModelByRun.get(p.runId) === filter.modelSpec)
  }

  // PQI trend — one point per plan (sorted oldest-first for the line
  // chart). PQI is persisted on the row at write time so no
  // recomputation here; that keeps historical figures stable across
  // formula changes (matches RunScore.tqi semantics).
  const pqiTrend: PqiTrendPoint[] = planScores
    .map(p => ({
      runId: p.runId,
      completedAt: new Date(p.createdAt).toISOString(),
      pqi: p.pqi,
    }))
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  // Radar — per-dim averages across every test in every row, not just
  // per-row means — matches the TQI radar's "average over runScore docs"
  // semantics. `objectiveCompletion` counts each sample the way it was
  // scored: one per test, or one per plan on an older row
  // (`planObjectiveSamples`). No N/A-aware axis remains.
  let radar: PqiRadar | null = null
  if (planScores.length > 0) {
    let ocSum = 0
    let ocN = 0
    let oqSum = 0
    let oqN = 0
    let seSum = 0
    let seN = 0
    for (const p of planScores) {
      for (const v of planObjectiveSamples(p)) {
        ocSum += v
        ocN++
      }
      for (const t of p.tests ?? []) {
        oqSum += t.oracleQuality
        oqN++
        seSum += t.stepExecutability
        seN++
      }
    }
    radar = {
      objectiveCompletion: ocN > 0 ? round2(ocSum / ocN) : 0,
      oracleQuality: oqN > 0 ? round2(oqSum / oqN) : 0,
      stepExecutability: seN > 0 ? round2(seSum / seN) : 0,
    }
  }

  // Distribution — per-plan PQI bucketed in 10-point bins.
  // 100 collapses into the top (90) bucket; matches the TQI
  // distribution shape so dashboards render symmetrically.
  const distribution: PqiDistributionBucket[] = Array.from({ length: 10 }, (_, i) => ({
    bucket: i * 10,
    count: 0,
  }))
  for (const p of planScores) {
    const idx = Math.min(9, Math.floor(p.pqi / 10))
    distribution[idx].count++
  }

  // Pre-scan flag rate per UTC day. Sums each flag's count across
  // all plans audited on that day. Mirrors anti-pattern rate shape
  // from TQI's Quality tab.
  const flagByDay = new Map<string, {
    testWithNoExpects: number
    outcomeStepMissingExpect: number
    weakExpect: number
    duplicateTestNames: number
    missingFixtureForRole: number
    totalPlans: number
  }>()
  for (const p of planScores) {
    const day = new Date(p.createdAt).toISOString().slice(0, 10)
    const row = flagByDay.get(day) ?? {
      testWithNoExpects: 0,
      outcomeStepMissingExpect: 0,
      weakExpect: 0,
      duplicateTestNames: 0,
      missingFixtureForRole: 0,
      totalPlans: 0,
    }
    row.totalPlans++
    const f = p.flags
    if (f) {
      row.testWithNoExpects += f.testWithNoExpects ?? 0
      row.outcomeStepMissingExpect += f.outcomeStepMissingExpect ?? 0
      row.weakExpect += f.weakExpect ?? 0
      row.duplicateTestNames += f.duplicateTestNames ?? 0
      row.missingFixtureForRole += f.missingFixtureForRole ?? 0
    }
    flagByDay.set(day, row)
  }
  const flagRate: PqiFlagRatePoint[] = []
  for (const [date, r] of flagByDay) {
    flagRate.push({ date, ...r })
  }
  flagRate.sort((a, b) => a.date.localeCompare(b.date))

  return {
    pqiTrend,
    radar,
    distribution,
    flagRate,
    totalPlans: planScores.length,
  }
}

// ── CQI charts (candidate quality) ──────────────────────────────

/** One point on the CQI trend line — the DAILY MEAN of the after-refiner
 * CQI. Aggregated by day (not one point per candidate) because a proposal
 * has many candidates, unlike plan/heal which score one item per run — raw
 * per-candidate points would make a noisy line, not a "mean over time". */
export interface CqiTrendPoint {
  /** ISO 8601 — the UTC day (midnight) this mean is for. */
  completedAt: string
  /** Mean CQI of the after-refiner candidates scored that day. */
  cqi: number
}

/** Per-dimension means (0–4) for the after-refiner pass. Rendered as a
 * two-bar chart, not a radar — two dimensions can't form a polygon. */
export interface CqiDimensionMean {
  requirementsFidelity: number
  testability: number
}

/** Histogram bucket for the per-candidate CQI distribution. */
export interface CqiDistributionBucket {
  /** Lower edge of the 10-point bin (0, 10, …, 90). */
  bucket: number
  count: number
}

export interface CandidateQualityChartsPayload {
  cqiTrend: CqiTrendPoint[]
  dimensionMean: CqiDimensionMean | null
  distribution: CqiDistributionBucket[]
  /** Total after-refiner candidates scored in the window. */
  totalCandidates: number
}

export async function getCandidateQualityCharts(
  filter: DashboardFilter,
): Promise<CandidateQualityChartsPayload> {
  const repo = getMetricsRepository()
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  // Charts show the AFTER-REFINER (final) score, so read the refiner pass
  // only. `producedByModel` is stamped on the row, so the Model filter
  // pushes straight to the DB — no AgentExecution join (unlike plan/heal).
  const fetched = await repo.findCandidateScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter: completedAfter,
    createdBefore: filter.completedBefore,
    ...(filter.modelSpec ? { producedByModel: filter.modelSpec } : {}),
    pass: 'refiner',
    limit: 1000,
  })
  // Quality charts count real grades only: a pass whose scores could not be
  // read would otherwise pull every mean toward 0.
  const scores = fetched.filter(isGradedCandidateScore)

  // Daily mean CQI (after-refiner), oldest-first. Aggregated by UTC day so
  // the line reads as a "mean over time" rather than a dense scatter of one
  // point per candidate.
  const byDay = new Map<string, { sum: number; n: number }>()
  for (const s of scores) {
    const day = new Date(s.createdAt).toISOString().slice(0, 10)
    const acc = byDay.get(day) ?? { sum: 0, n: 0 }
    acc.sum += s.cqi
    acc.n++
    byDay.set(day, acc)
  }
  const cqiTrend: CqiTrendPoint[] = [...byDay.entries()]
    .map(([day, acc]) => ({ completedAt: `${day}T00:00:00.000Z`, cqi: Math.round(acc.sum / acc.n) }))
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  let dimensionMean: CqiDimensionMean | null = null
  if (scores.length > 0) {
    let rf = 0
    let ts = 0
    for (const s of scores) {
      rf += s.requirementsFidelity
      ts += s.testability
    }
    dimensionMean = {
      requirementsFidelity: round2(rf / scores.length),
      testability: round2(ts / scores.length),
    }
  }

  const distribution: CqiDistributionBucket[] = Array.from({ length: 10 }, (_, i) => ({
    bucket: i * 10,
    count: 0,
  }))
  for (const s of scores) {
    const idx = Math.min(9, Math.floor(s.cqi / 10))
    distribution[idx].count++
  }

  return { cqiTrend, dimensionMean, distribution, totalCandidates: scores.length }
}

// ── Heal quality charts (HQI) ───────────────────────────────────

/** Per-heal HQI point on the trend line — one point per audited
 * heal (per (runId, testName)), oldest-first. `hqi` is the
 * persisted composite score for that heal, not an average. */
export interface HqiTrendPoint {
  runId: string
  testName: string
  /** ISO 8601 — the audit's createdAt. Sorted oldest-first so the
   * line chart reads naturally left-to-right (matches `pqiTrend`'s
   * ordering). */
  completedAt: string
  hqi: number
}

/** Radar averages — one number per LLM-scored dimension (4
 * always-present healer dimensions, so the radar is a plain
 * per-dimension mean with no N/A-aware axis). */
export interface HqiRadar {
  intentPreservation: number
  repairCorrectness: number
  oraclePreservation: number
  patchMinimality: number
}

/** Histogram bucket for the per-heal HQI distribution. */
export interface HqiDistributionBucket {
  /** Lower edge of the 10-point bin (0, 10, 20, …, 90). */
  bucket: number
  count: number
}

/** One row per UTC day with per-flag counts. The "flag" set
 * mirrors the report's `HealFlags` rendering: the three
 * introduced-anti-pattern booleans, the removed/skipped boolean,
 * and the re-run-failed derived signal (`!healedTestPassed`).
 * `assertionCountDelta` is a magnitude, not a flag, so it's
 * excluded; oracleConformance is excluded from the chart for the
 * same reason. */
export interface HqiDeltaFlagRatePoint {
  /** ISO date `YYYY-MM-DD`. */
  date: string
  introducedEmptyAssertion: number
  introducedUrlRegexOr: number
  introducedSilentSkipGuard: number
  introducedWholePageVisible: number
  introducedCantFail: number
  introducedCaughtCheck: number
  introducedSignInPageCheck: number
  introducedYesNoCheck: number
  testRemovedOrSkipped: number
  /** Derived flag — sum of `!healedTestPassed` over the day's
   * heals. Naming the chart-payload field as a flag (not a negated
   * boolean) so consumers read it as "heals whose re-run failed". */
  healedTestReRunFailed: number
  /** Total heals audited on this day — denominator for the stacked
   * area to show rate vs absolute count if the UI ever switches. */
  totalHeals: number
}

export interface HealQualityChartsPayload {
  hqiTrend: HqiTrendPoint[]
  radar: HqiRadar | null
  distribution: HqiDistributionBucket[]
  flagRate: HqiDeltaFlagRatePoint[]
  /** Total heals audited in the window — the denominator the charts
   * use (e.g. rate vs absolute count). Its only former consumer (the
   * radar's `robustnessImprovement` N/A footnote) is gone; kept because
   * it is a cheap, generally-useful window total. */
  totalHeals: number
}

export async function getHealQualityCharts(filter: DashboardFilter): Promise<HealQualityChartsPayload> {
  // Read all runHealScore docs within the filter window. Cap at 1000
  // — same upper bound as `getPlanQualityCharts`. Window-narrowing
  // semantics mirror RunPlanScore: filter by createdAt (audit emit time).
  const repo = getMetricsRepository()
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const healScores = await repo.findRunHealScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter: completedAfter,
    createdBefore: filter.completedBefore,
    // Row-level Model filter pushed to the DB (healer model is
    // stamped on each heal score). Every heal chart below derives from
    // `healScores`, so this one filter makes them all agree with the table.
    ...(filter.modelSpec ? { healedByModel: filter.modelSpec } : {}),
    limit: 1000,
  })

  // HQI trend — one point per audited heal (sorted oldest-first for
  // the line chart). HQI is persisted on the row at write time so no
  // recomputation here; keeps historical figures stable across
  // formula changes (matches RunScore.tqi + RunPlanScore.pqi semantics).
  const hqiTrend: HqiTrendPoint[] = healScores
    .map(h => ({
      runId: h.runId,
      testName: h.testName,
      completedAt: new Date(h.createdAt).toISOString(),
      hqi: h.hqi,
    }))
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  // Radar — per-dim averages (4 always-present dimensions, no
  // N/A-aware axis).
  let radar: HqiRadar | null = null
  if (healScores.length > 0) {
    let intent = 0
    let repair = 0
    let oracle = 0
    let patch = 0
    for (const h of healScores) {
      intent += h.intentPreservation
      repair += h.repairCorrectness
      oracle += h.oraclePreservation
      patch += h.patchMinimality
    }
    radar = {
      intentPreservation: round2(intent / healScores.length),
      repairCorrectness: round2(repair / healScores.length),
      oraclePreservation: round2(oracle / healScores.length),
      patchMinimality: round2(patch / healScores.length),
    }
  }

  // Distribution — per-heal HQI bucketed in 10-point bins. 100
  // collapses into the top (90) bucket; matches the PQI / TQI
  // distribution shape so dashboards render symmetrically.
  const distribution: HqiDistributionBucket[] = Array.from({ length: 10 }, (_, i) => ({
    bucket: i * 10,
    count: 0,
  }))
  for (const h of healScores) {
    const idx = Math.min(9, Math.floor(h.hqi / 10))
    distribution[idx].count++
  }

  // Delta-flag rate per UTC day. Sums each flag's truthy count
  // across all heals audited on that day. Mirrors PQI's pre-scan
  // flag-rate shape; the fifth flag (`healedTestReRunFailed`) is
  // derived from `!deltaFlags.healedTestPassed`.
  const flagByDay = new Map<string, {
    introducedEmptyAssertion: number
    introducedUrlRegexOr: number
    introducedSilentSkipGuard: number
    introducedWholePageVisible: number
    introducedCantFail: number
    introducedCaughtCheck: number
    introducedSignInPageCheck: number
    introducedYesNoCheck: number
    testRemovedOrSkipped: number
    healedTestReRunFailed: number
    totalHeals: number
  }>()
  for (const h of healScores) {
    const day = new Date(h.createdAt).toISOString().slice(0, 10)
    const row = flagByDay.get(day) ?? {
      introducedEmptyAssertion: 0,
      introducedUrlRegexOr: 0,
      introducedSilentSkipGuard: 0,
      introducedWholePageVisible: 0,
      introducedCantFail: 0,
      introducedCaughtCheck: 0,
      introducedSignInPageCheck: 0,
      introducedYesNoCheck: 0,
      testRemovedOrSkipped: 0,
      healedTestReRunFailed: 0,
      totalHeals: 0,
    }
    row.totalHeals++
    const f = h.deltaFlags
    if (f) {
      if (f.introducedEmptyAssertion) row.introducedEmptyAssertion++
      if (f.introducedUrlRegexOr) row.introducedUrlRegexOr++
      if (f.introducedSilentSkipGuard) row.introducedSilentSkipGuard++
      if (f.introducedWholePageVisible) row.introducedWholePageVisible++
      if (f.introducedCantFail) row.introducedCantFail++
      if (f.introducedCaughtCheck) row.introducedCaughtCheck++
      if (f.introducedSignInPageCheck) row.introducedSignInPageCheck++
      if (f.introducedYesNoCheck) row.introducedYesNoCheck++
      if (f.testRemovedOrSkipped) row.testRemovedOrSkipped++
      if (!f.healedTestPassed) row.healedTestReRunFailed++
    }
    flagByDay.set(day, row)
  }
  const flagRate: HqiDeltaFlagRatePoint[] = []
  for (const [date, r] of flagByDay) {
    flagRate.push({ date, ...r })
  }
  flagRate.sort((a, b) => a.date.localeCompare(b.date))

  return {
    hqiTrend,
    radar,
    distribution,
    flagRate,
    totalHeals: healScores.length,
  }
}

// ── Efficiency charts ───────────────────────────────────────────

export interface CacheHitRatioRow {
  agent: string
  /** cacheReadTokens / promptTokens, clamped to [0, 1]. Null when
   * the agent had zero prompt tokens (no calls). */
  ratio: number | null
  promptTokens: number
  cacheReadTokens: number
}

export interface WallClockRow {
  runId: string
  completedAt: string
  /** Pipeline wall time minus Playwright runtime = agent thinking
   * time. Negative theoretically possible if Playwright ran outside
   * the pipeline window, but in practice always non-negative. */
  agentMs: number
  playwrightMs: number
}

export interface PassRateVsCostPoint {
  runId: string
  passRate: number
  costCents: number
  testCount: number
}

export interface EfficiencyChartsPayload {
  cacheHitRatio: CacheHitRatioRow[]
  wallClock: WallClockRow[]
  passRateVsCost: PassRateVsCostPoint[]
}

// Pipeline agents first, then embedding — which is spend and time like
// the others, but not a pipeline phase, so it sits deliberately at the
// end rather than tailing as an unrecognized name.
const AGENT_DISPLAY_ORDER = ['planner', 'generator', 'healer', 'auditor', 'extractor', 'scanner', EMBEDDING_AGENT]

export async function getEfficiencyCharts(filter: DashboardFilter): Promise<EfficiencyChartsPayload> {
  const runs = await fetchRuns(filter)

  // Cache hit ratio aggregated across all runs in the window.
  const cacheAcc = new Map<string, { prompt: number; read: number }>()
  for (const r of runs) {
    for (const [agent, row] of Object.entries(r.byAgent ?? {})) {
      const acc = cacheAcc.get(agent) ?? { prompt: 0, read: 0 }
      acc.prompt += row.promptTokens ?? 0
      acc.read += row.cacheReadTokens ?? 0
      cacheAcc.set(agent, acc)
    }
  }
  const cacheHitRatio: CacheHitRatioRow[] = []
  for (const [agent, acc] of cacheAcc) {
    cacheHitRatio.push({
      agent,
      ratio: acc.prompt > 0 ? Math.min(1, acc.read / acc.prompt) : null,
      promptTokens: acc.prompt,
      cacheReadTokens: acc.read,
    })
  }
  // Canonical pipeline order; unknown agents tail alphabetically.
  cacheHitRatio.sort((a, b) => orderAgent(a.agent) - orderAgent(b.agent) || a.agent.localeCompare(b.agent))

  // Wall-clock: agent thinking vs Playwright runtime per run.
  const wallClock: WallClockRow[] = runs
    .map(r => ({
      runId: r.runId,
      completedAt: new Date(r.completedAt).toISOString(),
      agentMs: Math.max(0, (r.pipelineWallMs ?? 0) - (r.playwrightRuntimeMs ?? 0)),
      playwrightMs: r.playwrightRuntimeMs ?? 0,
    }))
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  // Pass rate vs cost scatter.
  const passRateVsCost: PassRateVsCostPoint[] = runs
    .filter(r => (r.testCaseCount ?? 0) > 0)
    .map(r => ({
      runId: r.runId,
      passRate: (r.testsPassed ?? 0) / r.testCaseCount,
      costCents: r.totalCostCents ?? 0,
      testCount: r.testCaseCount,
    }))

  return { cacheHitRatio, wallClock, passRateVsCost }
}

function orderAgent(agent: string): number {
  const idx = AGENT_DISPLAY_ORDER.indexOf(agent)
  return idx === -1 ? 999 : idx
}

// ── Activity charts ─────────────────────────────────────────────

export interface IterationsByAgentRow {
  runId: string
  completedAt: string
  /** Iterations per agent. Keys are agent names; absent agents
   * had zero iterations in this run. */
  byAgent: Record<string, number>
}

export interface TopToolRow {
  tool: string
  count: number
}

export interface ScheduleHeatmapCell {
  /** 0 (Sunday) through 6 (Saturday) — JS Date.getDay() convention. */
  dayOfWeek: number
  /** 0–23 in UTC. The frontend can localize via offset if needed;
   * UTC keeps the server-side aggregation simple and timezone-
   * independent. */
  hour: number
  count: number
}

export interface ActivityChartsPayload {
  iterationsByAgent: IterationsByAgentRow[]
  topTools: TopToolRow[]
  scheduleHeatmap: ScheduleHeatmapCell[]
}

export async function getActivityCharts(filter: DashboardFilter): Promise<ActivityChartsPayload> {
  const runs = await fetchRuns(filter)

  // Iterations per agent per run.
  const iterationsByAgent: IterationsByAgentRow[] = runs
    .map(r => {
      const byAgent: Record<string, number> = {}
      for (const [agent, row] of Object.entries(r.byAgent ?? {})) {
        if ((row.iters ?? 0) > 0) byAgent[agent] = row.iters
      }
      return {
        runId: r.runId,
        completedAt: new Date(r.completedAt).toISOString(),
        byAgent,
      }
    })
    .sort((a, b) => a.completedAt.localeCompare(b.completedAt))

  // Top tools — aggregated across runs, sorted by count desc.
  const toolAcc = new Map<string, number>()
  for (const r of runs) {
    for (const [tool, row] of Object.entries(r.byTool ?? {})) {
      toolAcc.set(tool, (toolAcc.get(tool) ?? 0) + (row.callCount ?? 0))
    }
  }
  const topTools: TopToolRow[] = Array.from(toolAcc, ([tool, count]) => ({ tool, count }))
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool))
    .slice(0, 20) // top 20 — long tail isn't visually useful in a donut

  // Schedule heatmap — UTC day-of-week × hour-of-day counts.
  const heat = new Map<string, number>() // key: `${dow}|${hour}`
  for (const r of runs) {
    const d = new Date(r.completedAt)
    const key = `${d.getUTCDay()}|${d.getUTCHours()}`
    heat.set(key, (heat.get(key) ?? 0) + 1)
  }
  const scheduleHeatmap: ScheduleHeatmapCell[] = []
  for (const [key, count] of heat) {
    const [dow, hour] = key.split('|').map(Number)
    scheduleHeatmap.push({ dayOfWeek: dow, hour, count })
  }

  return { iterationsByAgent, topTools, scheduleHeatmap }
}

// ── Agent Memory effectiveness ──────────────────────────────────

export interface AgentMemoryHintRow {
  hintId: string
  /** One-line label hydrated from the live `Hint` corpus —
   * `[category] element: pattern`. Empty when the hint has been
   * deleted since it was last retrieved (id still appears in
   * retrieval rows but no longer in the corpus). */
  summary: string
  /** Optional category for grouping / coloring in the UI. */
  category?: string
  /** Number of retrieval rows in the window where this hint was
   * *injected into the prompt* — topkIds for topk/dual mode,
   * ragIds for rag mode. A hint that appears only in the rag-side
   * of a dual-mode row but not the injected topk side is NOT
   * counted as shown (the agent never saw it). */
  shownCount: number
  /** Distinct runs in which this hint was shown. */
  shownRunCount: number
  /** Mean run-level TQI for runs that saw this hint. Null when no
   * such runs have a TQI value. */
  meanTqiWhenShown: number | null
  /** Mean run-level TQI for filter-matched runs that did NOT see
   * this hint. Heuristic baseline — see `baselineKind` in the
   * payload root. Null when no such runs have TQI. */
  meanTqiBaseline: number | null
  /** Pass rate (testsPassed / testCaseCount) averaged across runs
   * that saw this hint. Null when no such runs ran tests. */
  passRateWhenShown: number | null
  /** Baseline pass rate — averaged across filter-matched runs that
   * did NOT see this hint. */
  passRateBaseline: number | null
}

export interface AgentMemoryChartsPayload {
  /** Total retrieval rows considered in the window. */
  retrievalCount: number
  /** Number of distinct runs the retrieval rows span. */
  retrievalRunCount: number
  /** Per-hint effectiveness rows. Sorted by `shownCount` descending.
   * The UI slices/filters this for the frequency bar, dead-hints
   * list, and effectiveness table — all three views share this one
   * shape so the page makes one fetch. */
  hints: AgentMemoryHintRow[]
  /** Marker describing how the baseline columns were computed.
   * `heuristic` = "filter-matched runs that did not see this hint";
   * `none` = baselines weren't computed (e.g., empty universe).
   * Surface this in the UI so users don't read the comparison as a
   * controlled experiment. */
  baselineKind: 'heuristic' | 'none'
}

const HINT_TABLE_CAP = 100

export async function getAgentMemoryCharts(
  filter: DashboardFilter,
): Promise<AgentMemoryChartsPayload> {
  const completedAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)

  // Both reads cover the WHOLE window, with no row or run cap: the hint
  // side is counted in the database, and the run side returns only four
  // fields per run. Under the old caps (5,000 rows, 500 runs) a busy
  // window silently dropped its older half. The top-100 cap below is a
  // display limit, applied after counting.
  //
  // Agent Memory's testCaseId narrow happens via the retrieval
  // collection (which carries `testCaseId` directly) — strip it from the
  // run-side read so we don't double-narrow through the
  // `RunScore.testName === case.name` join in `runScopeFilter`. The
  // baseline math downstream uses `scopedRunIds` from the retrievals to
  // bound the universe to "runs that exercised this test case" without
  // needing the join.
  //
  // Run type, resume, agent and model are run-only filters: hint rows
  // don't carry them. When one is set, the hint rows are narrowed to the
  // runs that matched, so the counts and the averages describe the same
  // runs. Without one, the two reads run side by side.
  const runScope = await runScopeFilter({ ...filter, testCaseId: undefined })
  const loadRuns = () =>
    runScope === null ? Promise.resolve([]) : getMetricsRepository().findRunOutcomes(runScope)
  const loadSummary = (runIds?: readonly string[]) =>
    getHintRetrievalRepository().summarizeShownHints({
      workspaceId: filter.workspaceId,
      workspaceIds: filter.workspaceIds,
      applicationId: filter.applicationId,
      variantId: filter.variantId,
      testCaseId: filter.testCaseId,
      createdAfter: completedAfter,
      createdBefore: filter.completedBefore,
      ...(runIds ? { runIds } : {}),
    }, HINT_TABLE_CAP)
  const runOnlyFilter =
    filter.runType !== undefined || filter.isResume !== undefined || !!filter.agent || !!filter.modelSpec
  let summary: Awaited<ReturnType<typeof loadSummary>>
  let runs: Awaited<ReturnType<typeof loadRuns>>
  if (runOnlyFilter) {
    runs = await loadRuns()
    summary = await loadSummary(runs.map(r => r.runId))
  } else {
    ;[summary, runs] = await Promise.all([loadSummary(), loadRuns()])
  }

  if (summary.rowCount === 0) {
    return { retrievalCount: 0, retrievalRunCount: 0, hints: [], baselineKind: 'none' }
  }

  // Set of runIds that touched the active scope. With `testCaseId`
  // set this is the set of runs that exercised that test case in
  // the window. We use it both to drive per-hint shown-runs sets
  // (below) and — critically — to bound the baseline universe so
  // a `testCaseId`-filtered view doesn't compare runs that touched
  // this test case against runs that touched entirely different
  // tests. Pre-fix the baseline pulled from `fetchRuns` directly,
  // which honors workspace/app/variant but not `testCaseId`.
  const scopedRunIds = new Set(summary.runIds)

  // Build per-run metrics map: { runId → { tqi, passed/testCaseCount } }.
  // We use run-level rollups from `runMetrics` rather than fanning out
  // to per-test `runScore` — the page-level view answers "did the
  // hint help this *run*", which the run rollup captures already.
  // (A finer per-test join would use `runScore.tqi` filtered by the
  // test name, but `runScore` keys on `testName` not `testCaseId`
  // so that mapping is a follow-up.)
  const runStats = new Map<
    string,
    { tqi: number | null; passRate: number | null }
  >()
  for (const r of runs) {
    // When `testCaseId` is in scope, restrict the universe to runs
    // that actually exercised it (i.e., have a retrieval row in
    // window for that test case). Without `testCaseId`, the full
    // workspace/app/variant universe is the right comparable set.
    if (filter.testCaseId && !scopedRunIds.has(r.runId)) continue
    const tqi = r.tqiMean
    const passRate = r.testCaseCount > 0 ? r.testsPassed / r.testCaseCount : null
    runStats.set(r.runId, { tqi, passRate })
  }

  // Hint stats, counted in the database: which runs saw each hint
  // (injected only) and how many rows showed it. Only the top
  // HINT_TABLE_CAP notes come back, most shown first.
  const hintRuns = new Map(summary.hints.map(h => [h.hintId, new Set(h.runIds)]))
  const hintShownCount = new Map(summary.hints.map(h => [h.hintId, h.shownCount]))

  // Universe of runIds that *could* have seen these hints — the runs
  // matching the filter. Restricting to runs that show up in
  // retrievals would skew the baseline since runs without any
  // retrieval would silently drop out. Use `runStats` keys (the
  // filter-matched run set) instead.
  const universe = Array.from(runStats.keys())

  // Already sorted by shownCount desc (ties: most recently shown first)
  // and capped at HINT_TABLE_CAP by the repository to keep the payload
  // bounded. The long tail of dead hints is cut; UI can request a wider
  // window if needed.
  const orderedHintIds = summary.hints.map(h => h.hintId)

  // Hydrate hint bodies in one round-trip.
  const hydrated = await hydrateHintsById(orderedHintIds)
  const hintById = new Map(hydrated.map(h => [h._id, h]))

  // Compute baselines per hint.
  const rows: AgentMemoryHintRow[] = orderedHintIds.map(hintId => {
    const shown = hintRuns.get(hintId) ?? new Set<string>()
    const shownTqi: number[] = []
    const shownPass: number[] = []
    const baselineTqi: number[] = []
    const baselinePass: number[] = []
    for (const runId of universe) {
      const stats = runStats.get(runId)
      if (!stats) continue
      if (shown.has(runId)) {
        if (stats.tqi !== null) shownTqi.push(stats.tqi)
        if (stats.passRate !== null) shownPass.push(stats.passRate)
      } else {
        if (stats.tqi !== null) baselineTqi.push(stats.tqi)
        if (stats.passRate !== null) baselinePass.push(stats.passRate)
      }
    }
    const hint = hintById.get(hintId)
    return {
      hintId,
      summary: hint ? summarizeHint(hint) : '',
      category: hint?.category,
      shownCount: hintShownCount.get(hintId) ?? 0,
      shownRunCount: shown.size,
      meanTqiWhenShown: mean(shownTqi),
      meanTqiBaseline: mean(baselineTqi),
      passRateWhenShown: mean(shownPass),
      passRateBaseline: mean(baselinePass),
    }
  })

  return {
    retrievalCount: summary.rowCount,
    retrievalRunCount: summary.runIds.length,
    hints: rows,
    baselineKind: universe.length > 0 ? 'heuristic' : 'none',
  }
}

function summarizeHint(hint: { category?: string; element?: string; pattern?: string; antipattern?: string }): string {
  const category = hint.category ? `[${hint.category}] ` : ''
  const element = hint.element ?? ''
  const pattern = hint.pattern ?? ''
  const body = [element, pattern].filter(Boolean).join(': ')
  return `${category}${body}`.trim() || (hint.antipattern ? `avoid ${hint.antipattern}` : '')
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sum = values.reduce((a, v) => a + v, 0)
  return sum / values.length
}

// ── Model comparison ────────────────────────────────────────────
//
// Three charts off a single backend query: distribution of the five
// quality dimensions + TQI per model (box plot), per-model TQI-per-
// dollar leaderboard, and per-(model, variant) day-bucketed mean-TQI
// trend. Filters out runScore rows with no `generatedByModel` (by
// design — unattributed rows are noise on a model-comparison
// surface). The drop count is surfaced so the UI can footnote "N
// unattributed scores hidden."

/** The three pipeline agents the Model Comparison surface compares —
 * each produces a quality-scored artifact (TQI / PQI / HQI). The
 * auditor and extractor are intentionally excluded: they have no
 * quality score of their own. */
export type ModelComparisonAgent = 'candidate' | 'generator' | 'planner' | 'healer'

export const MODEL_COMPARISON_AGENTS: readonly ModelComparisonAgent[] = [
  'candidate',
  'generator',
  'planner',
  'healer',
] as const

/** Box-plot dimensions across all three agents. Each agent's set is
 * `AGENT_DIMENSIONS[agent]`; the first entry is the 0–100 composite
 * (`tqi`/`pqi`/`hqi`), the rest are 0–4 sub-dimensions. */
export type ModelComparisonDimension =
  // generator — TQI + its five source dimensions
  | 'tqi'
  | 'behaviorCorrectness'
  | 'assertionQuality'
  | 'flakeResistance'
  | 'locatorStrategy'
  | 'maintainability'
  // planner — PQI + its 3 dimensions, each at test grain, flattened
  // across the plan's tests for the distribution (an older row's
  // plan-wide objectiveCompletion samples once)
  | 'pqi'
  | 'objectiveCompletion'
  | 'oracleQuality'
  | 'stepExecutability'
  // healer — HQI + its five source dimensions
  | 'hqi'
  | 'intentPreservation'
  | 'repairCorrectness'
  | 'oraclePreservation'
  | 'patchMinimality'
  // candidate (CQI) — composite + its two dimensions
  | 'cqi'
  | 'requirementsFidelity'
  | 'testability'

/** Box-plot dimension set per agent, composite first. */
const AGENT_DIMENSIONS: Record<ModelComparisonAgent, readonly ModelComparisonDimension[]> = {
  candidate: ['cqi', 'requirementsFidelity', 'testability'],
  generator: [
    'tqi',
    'behaviorCorrectness',
    'assertionQuality',
    'flakeResistance',
    'locatorStrategy',
    'maintainability',
  ],
  planner: [
    'pqi',
    'objectiveCompletion',
    'oracleQuality',
    'stepExecutability',
  ],
  healer: [
    'hqi',
    'intentPreservation',
    'repairCorrectness',
    'oraclePreservation',
    'patchMinimality',
  ],
}

export interface ModelDimensionDistribution {
  model: string
  dimension: ModelComparisonDimension
  count: number
  min: number
  q1: number
  median: number
  q3: number
  max: number
  mean: number
}

export interface ModelLeaderboardRow {
  model: string
  /** Which proposal pass produced this row — set only for
   * the `candidate` agent, whose scatter draws proposer and refiner bubbles
   * in two colors. Undefined for the run-based agents (one series). */
  pass?: 'proposer' | 'refiner'
  /** Distinct runs in which this agent ran on this model. */
  runCount: number
  /** Quality-score docs attributed to this model. Per-test for the
   * generator and healer; per-run for the planner — the grain varies
   * by agent. */
  scoreCount: number
  /** Mean composite quality (0–100) — TQI / PQI / HQI by agent. */
  meanQuality: number
  /** Mean cost in cents this agent spent per test —
   * `avg(byAgent[agent].costCents / costDenominator(run))` across the
   * runs with both an attributed model and a RunMetrics row. The
   * denominator is scripts generated, falling back to tests executed;
   * see `costDenominator` for why executions alone was wrong.
   * NULL when no such run exists (predates the AgentExecution
   * collection, or no metrics), or when no run had either count.
   *
   * The `candidate` agent reuses this field for its own
   * unit: mean cost per CANDIDATE (the pass's per-proposal cost, deduped by
   * proposal, over the candidate count). NULL when the model is unpriced. */
  costCentsPerTest: number | null
  /** Mean LLM tokens this agent spent per run. NULL when no run has a
   * RunMetrics row. The `candidate` agent reuses it as tokens per candidate. */
  tokensPerRun: number | null
  /** Mean agent wall-time (ms) per run. NULL when unavailable. */
  durationMsPerRun: number | null
  /** Mean LLM-call iterations this agent ran per run. NULL when
   * unavailable. */
  itersPerRun: number | null
  /** Headline efficiency metric —
   * `meanQuality / (costCentsPerTest / 100)`. NULL when cost data is
   * missing. Higher is better. */
  qualityPerDollar: number | null
}

export interface ModelTrendPoint {
  /** UTC YYYY-MM-DD bucket key. Same scheme as `getTokensByModel`. */
  date: string
  /** Daily mean — composite quality for `qualityTrends`,
   * cost-cents-per-test for `costTrends`. */
  value: number
}

export interface ModelTrendSeries {
  model: string
  points: ModelTrendPoint[]
}

export interface ModelComparisonPayload {
  /** The agent this payload describes — echoes the request so the UI
   * labels the section without tracking its own request state. */
  agent: ModelComparisonAgent
  /** Box-plot dimensions for `agent`, composite first. The UI's
   * dimension picker renders exactly this list. */
  dimensions: readonly ModelComparisonDimension[]
  /** Per-(model, dimension) distribution rows for the box plot. */
  distributions: ModelDimensionDistribution[]
  /** Per-model leaderboard rows, sorted by `qualityPerDollar` desc
   * (nulls last). */
  leaderboard: ModelLeaderboardRow[]
  /** Per-model day-bucketed mean composite-quality series. */
  qualityTrends: ModelTrendSeries[]
  /** Per-model day-bucketed mean cost-per-test series. */
  costTrends: ModelTrendSeries[]
  /** Total quality-score docs considered in the window. */
  scoreCount: number
  /** Score docs whose run has no resolvable agent model — they
   * predate the AgentExecution collection and (generator /
   * healer) carry no on-score model field either. Excluded from every
   * chart; surfaced as a UI footnote. */
  unattributedScoreCount: number
}

/** A quality-score doc normalized to the shape the model-comparison
 * aggregations consume — independent of which agent produced it.
 * `getModelComparisonCharts` builds these from RunScore / RunPlanScore
 * / RunHealScore so the distribution / leaderboard / trend code runs
 * once rather than three times. */
interface NormalizedScore {
  runId: string
  /** Score-doc write time — the trend bucketing key. */
  createdAt: Date
  /** Composite quality 0–100 — TQI / PQI / HQI by agent. */
  composite: number
  /** Box-plot samples — the composite plus sub-dimensions. A score may
   * emit several (the planner flattens its per-test sub-dimensions);
   * N/A sub-dimensions are omitted rather than zero-filled. */
  samples: Array<{ dimension: ModelComparisonDimension; value: number }>
  /** Model read off the score doc itself (`generatedByModel` /
   * `healedByModel`); '' for the planner (no on-score model) or when
   * the field is absent. AgentExecution is the authoritative fallback. */
  scoreModel: string
}

/** Normalize generator-stage scores (`RunScore`, per test). The five
 * TQI dimensions are schema-required numbers, so every score emits the
 * full six-sample set. */
function normalizeGeneratorScores(rows: readonly IRunScore[]): NormalizedScore[] {
  return rows
    .filter(s => typeof s.tqi === 'number')
    .map((s): NormalizedScore => ({
      runId: s.runId,
      createdAt: s.createdAt,
      composite: s.tqi,
      samples: [
        { dimension: 'tqi', value: s.tqi },
        { dimension: 'behaviorCorrectness', value: s.behaviorCorrectness },
        { dimension: 'assertionQuality', value: s.assertionQuality },
        { dimension: 'flakeResistance', value: s.flakeResistance },
        { dimension: 'locatorStrategy', value: s.locatorStrategy },
        { dimension: 'maintainability', value: s.maintainability },
      ],
      scoreModel: s.generatedByModel ?? '',
    }))
}

/** Normalize planner-stage scores (`RunPlanScore`, per run). Each
 * dimension flattens one sample per test across the plan's tests; an
 * older row's plan-wide objective score samples once
 * (`planObjectiveSamples`). */
function normalizePlannerScores(rows: readonly IRunPlanScore[]): NormalizedScore[] {
  return rows
    .filter(s => typeof s.pqi === 'number')
    .map((s): NormalizedScore => {
      const samples: NormalizedScore['samples'] = [
        { dimension: 'pqi', value: s.pqi },
        ...planObjectiveSamples(s).map(value => ({ dimension: 'objectiveCompletion' as const, value })),
      ]
      for (const t of s.tests ?? []) {
        samples.push({ dimension: 'oracleQuality', value: t.oracleQuality })
        samples.push({ dimension: 'stepExecutability', value: t.stepExecutability })
      }
      return {
        runId: s.runId,
        createdAt: s.createdAt,
        composite: s.pqi,
        samples,
        // RunPlanScore carries no model field — AgentExecution fills it.
        scoreModel: '',
      }
    })
}

/** Normalize healer-stage scores (`RunHealScore`, per healed test). */
function normalizeHealerScores(rows: readonly IRunHealScore[]): NormalizedScore[] {
  return rows
    .filter(s => typeof s.hqi === 'number')
    .map((s): NormalizedScore => {
      const samples: NormalizedScore['samples'] = [
        { dimension: 'hqi', value: s.hqi },
        { dimension: 'intentPreservation', value: s.intentPreservation },
        { dimension: 'repairCorrectness', value: s.repairCorrectness },
        { dimension: 'oraclePreservation', value: s.oraclePreservation },
        { dimension: 'patchMinimality', value: s.patchMinimality },
      ]
      return {
        runId: s.runId,
        createdAt: s.createdAt,
        composite: s.hqi,
        samples,
        scoreModel: s.healedByModel ?? '',
      }
    })
}

/** Arithmetic mean, or null for an empty input. */
function meanOrNull(values: readonly number[]): number | null {
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null
}

/** A `RunMetrics.byAgent` numeric field as a finite number, or null.
 * `byAgent` is a Mongoose `Mixed` map, so a legacy / partially-written
 * row can be missing a field — an unguarded read would propagate `NaN`
 * through the cost / efficiency averages. */
function finiteOrNull(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * How many units of work to divide an agent's COST by.
 *
 * Deliberately not a general "how many tests did this run cover" helper —
 * the two questions have different answers and only one of them belongs in
 * a cost figure:
 *
 *   - `testScriptCount` counts scripts the generator produced.
 *   - `testCaseCount` counts tests that RAN (it comes from the Playwright
 *     reporter), so it is 0 for any run that never executed.
 *
 * Cost-per-test divided by executions reported ZERO cost for every
 * generate-only run, which is exactly the work an operator does when
 * comparing generators. Scripts generated is the right denominator for a
 * generation-cost figure, with executions kept as a fallback so runs
 * materialized before this change keep working until the backfill lands.
 *
 * Pass rate is a different question and correctly divides by
 * `testCaseCount` — do NOT route it through here.
 *
 * Returns null when neither is positive, so callers skip the sample
 * rather than dividing by zero.
 */
function costDenominator(run: Pick<IRunMetrics, 'testScriptCount' | 'testCaseCount'>): number | null {
  const scripts = finiteOrNull(run.testScriptCount)
  if (scripts !== null && scripts > 0) return scripts
  const executed = finiteOrNull(run.testCaseCount)
  if (executed !== null && executed > 0) return executed
  return null
}

/** Fold (model, day, value) samples into per-model day-bucketed mean
 * series — points sorted ascending by date, series sorted by model. */
function buildModelTrend(
  samples: readonly { model: string; day: string; value: number }[],
): ModelTrendSeries[] {
  const acc = new Map<string, Map<string, { sum: number; count: number }>>()
  for (const { model, day, value } of samples) {
    let byDay = acc.get(model)
    if (!byDay) {
      byDay = new Map()
      acc.set(model, byDay)
    }
    const bucket = byDay.get(day) ?? { sum: 0, count: 0 }
    bucket.sum += value
    bucket.count += 1
    byDay.set(day, bucket)
  }
  return [...acc.entries()]
    .map(([model, byDay]) => ({
      model,
      points: [...byDay.entries()]
        .map(([date, b]) => ({ date, value: b.sum / b.count }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    }))
    .sort((a, b) => a.model.localeCompare(b.model))
}

/**
 * Model Leaderboard for the candidate proposer/refiner.
 *
 * Its own path because CandidateScore differs from the run collections: the
 * cost lives ON the row (`proposalPassCostCents`, per-proposal, repeated per
 * candidate — divided by candidate count here at read), the model is on the
 * row (`producedByModel`, no AgentExecution join), and the scatter splits by
 * pass so proposer and refiner draw in two colors. The leaderboard is grained
 * per (model, pass); the box-plots and trends are per model.
 */
async function buildCandidateModelComparison(
  filter: DashboardFilter,
): Promise<ModelComparisonPayload> {
  const repo = getMetricsRepository()
  const createdAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const scores = await repo.findCandidateScores({
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter,
    createdBefore: filter.completedBefore,
    ...(filter.modelSpec ? { producedByModel: filter.modelSpec } : {}),
    limit: 5000,
  })
  const scoreCount = scores.length
  const attributed = scores.filter(s => s.producedByModel)
  // A second pass with no model is a test no refiner read, so it belongs to
  // no model. Not one whose model is missing.
  const unattributedScoreCount = scores.filter(s => !s.producedByModel && s.pass !== 'refiner').length

  // ── Leaderboard: one row per (model, pass) — the scatter's two colors. ──
  const byModelPass = new Map<string, ICandidateScore[]>()
  for (const s of attributed) {
    const key = `${s.pass}::${s.producedByModel}`
    const arr = byModelPass.get(key)
    if (arr) arr.push(s)
    else byModelPass.set(key, [s])
  }
  const leaderboard: ModelLeaderboardRow[] = []
  for (const list of byModelPass.values()) {
    const first = list[0]!
    const model = first.producedByModel!
    // Quality reads real grades only; the cost and token sums below read the
    // whole list, because a pass costs the same whether or not its grade
    // could be read. A group with no real grade has no quality to rank by,
    // so it is left off the leaderboard.
    const graded = list.filter(isGradedCandidateScore)
    if (graded.length === 0) continue
    const meanQuality = graded.reduce((a, s) => a + s.cqi, 0) / graded.length
    // Cost per candidate = the group's priced-proposal costs, deduped by
    // proposal (the field repeats per candidate), over its priced candidate
    // count. Unpriced candidates (null cost) are excluded; an all-unpriced
    // group gets null cost and drops from the scatter (AC4).
    const costByProposal = new Map<string, number>()
    const tokenByProposal = new Map<string, number>()
    let pricedCandidateCount = 0
    let tokenedCandidateCount = 0
    for (const s of list) {
      if (s.proposalPassCostCents != null) {
        pricedCandidateCount++
        costByProposal.set(s.proposalId, s.proposalPassCostCents)
      }
      if (s.proposalPassTokens) {
        tokenedCandidateCount++
        tokenByProposal.set(s.proposalId, s.proposalPassTokens.totalTokens)
      }
    }
    const totalCost = [...costByProposal.values()].reduce((a, b) => a + b, 0)
    const costCentsPerTest = pricedCandidateCount > 0 ? totalCost / pricedCandidateCount : null
    const totalTokens = [...tokenByProposal.values()].reduce((a, b) => a + b, 0)
    const tokensPerRun = tokenedCandidateCount > 0 ? totalTokens / tokenedCandidateCount : null
    const qualityPerDollar =
      costCentsPerTest !== null && costCentsPerTest > 0 ? meanQuality / (costCentsPerTest / 100) : null
    leaderboard.push({
      model,
      pass: first.pass,
      runCount: new Set(list.map(s => s.proposalId)).size,
      scoreCount: graded.length,
      meanQuality,
      costCentsPerTest,
      tokensPerRun,
      durationMsPerRun: null,
      itersPerRun: null,
      qualityPerDollar,
    })
  }
  leaderboard.sort((a, b) => {
    if (a.qualityPerDollar !== b.qualityPerDollar) {
      if (a.qualityPerDollar === null) return 1
      if (b.qualityPerDollar === null) return -1
      return b.qualityPerDollar - a.qualityPerDollar
    }
    if (a.meanQuality !== b.meanQuality) return b.meanQuality - a.meanQuality
    return a.model.localeCompare(b.model)
  })

  // ── Distributions (box plot) — per model, across both passes. ──
  // One grade is one point: a shared one counts once for a model that is
  // both passes' model.
  const dimensions = AGENT_DIMENSIONS.candidate
  const gradeKey = (s: ICandidateScore) => `${s.proposalId}::${s.candidateOrdinal}::${s.producedByModel}`
  const ownGrades = new Set(attributed.filter(s => s.pass === 'proposer').map(gradeKey))
  const attributedGraded = attributed
    .filter(s => !(s.sameGrade && ownGrades.has(gradeKey(s))))
    .filter(isGradedCandidateScore)
  const byModel = new Map<string, typeof attributedGraded>()
  for (const s of attributedGraded) {
    const arr = byModel.get(s.producedByModel!)
    if (arr) arr.push(s)
    else byModel.set(s.producedByModel!, [s])
  }
  const distributions: ModelDimensionDistribution[] = []
  for (const [model, list] of byModel) {
    const valuesByDim: Record<'cqi' | 'requirementsFidelity' | 'testability', number[]> = {
      cqi: list.map(s => s.cqi),
      requirementsFidelity: list.map(s => s.requirementsFidelity),
      testability: list.map(s => s.testability),
    }
    for (const dimension of dimensions) {
      const values = valuesByDim[dimension as 'cqi' | 'requirementsFidelity' | 'testability']
      if (!values || values.length === 0) continue
      distributions.push({ model, dimension, count: values.length, ...computeQuartiles(values) })
    }
  }

  // ── Trends: daily mean CQI + daily mean per-proposal cost, per model. ──
  const qualityTrends = buildModelTrend(
    attributedGraded.map(s => ({ model: s.producedByModel!, day: toUtcDayKey(s.createdAt), value: s.cqi })),
  )
  // Per-candidate cost per day per model — the unit the scatter's x-axis
  // uses. Each day, sum the DISTINCT proposal costs (the field repeats per
  // candidate) and divide by that day's candidate count; buildModelTrend
  // can't dedup, so aggregate directly.
  const costAgg = new Map<string, Map<string, { cost: number; seen: Set<string>; candidates: number }>>()
  for (const s of attributed) {
    if (s.proposalPassCostCents == null) continue
    const model = s.producedByModel!
    const day = toUtcDayKey(s.createdAt)
    let byDay = costAgg.get(model)
    if (!byDay) {
      byDay = new Map()
      costAgg.set(model, byDay)
    }
    let bucket = byDay.get(day)
    if (!bucket) {
      bucket = { cost: 0, seen: new Set(), candidates: 0 }
      byDay.set(day, bucket)
    }
    bucket.candidates++
    // Dedup by (proposal, PASS): a proposal contributes one proposer cost AND
    // one refiner cost, and the two passes often share a model (the refiner
    // defaults to the proposer's), so keying on proposalId alone would collapse
    // them and undercount.
    const passKey = `${s.proposalId}::${s.pass}`
    if (!bucket.seen.has(passKey)) {
      bucket.seen.add(passKey)
      bucket.cost += s.proposalPassCostCents
    }
  }
  const costTrends: ModelTrendSeries[] = [...costAgg.entries()]
    .map(([model, byDay]) => ({
      model,
      points: [...byDay.entries()]
        .map(([date, b]) => ({ date, value: b.candidates > 0 ? b.cost / b.candidates : 0 }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    }))
    .sort((a, b) => a.model.localeCompare(b.model))

  return {
    agent: 'candidate',
    dimensions,
    distributions,
    leaderboard,
    qualityTrends,
    costTrends,
    scoreCount,
    unattributedScoreCount,
  }
}

export async function getModelComparisonCharts(
  filter: DashboardFilter,
  agent: ModelComparisonAgent = 'generator',
): Promise<ModelComparisonPayload> {
  // The candidate (proposer/refiner) leaderboard reads
  // CandidateScore, with cost stamped on the row (not RunMetrics.byAgent),
  // and splits its scatter by pass — so it takes its own path.
  if (agent === 'candidate') return buildCandidateModelComparison(filter)

  const repo = getMetricsRepository()
  const createdAfter =
    filter.completedAfter ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)

  // `testCaseId` is intentionally NOT threaded through — the audit
  // collections key per-test scoring on `testName`, not `testCaseId`,
  // so accurate per-test-case scoping would need a separate join. The
  // surface is workspace / application / variant scoped only.
  //
  // `findRun*Scores` sorts createdAt-desc, so the 5000-row cap keeps
  // the most recent scores — the ones a 30-day-default window wants.
  const scoreFilter = {
    workspaceId: filter.workspaceId,
    workspaceIds: filter.workspaceIds,
    applicationId: filter.applicationId,
    variantId: filter.variantId,
    createdAfter,
    createdBefore: filter.completedBefore,
    limit: 5000,
  }

  // Fetch the selected agent's quality-score docs and normalize them
  // to a shared shape. Generator + healer score per test; the planner
  // scores per run — `scoreCount` grain therefore varies by agent.
  let normalized: NormalizedScore[]
  switch (agent) {
    case 'generator':
      normalized = normalizeGeneratorScores(await repo.findRunScores(scoreFilter))
      break
    case 'planner':
      normalized = normalizePlannerScores(await repo.findRunPlanScores(scoreFilter))
      break
    case 'healer':
      normalized = normalizeHealerScores(await repo.findRunHealScores(scoreFilter))
      break
    default: {
      // Unreachable for a well-typed caller — the route validates
      // `?agent=` via `parseModelComparisonAgent`. The `never` binding
      // keeps the switch compile-time-exhaustive; the throw makes a
      // contract violation by a future caller fail loud rather than
      // returning a half-built payload. (Defense in depth.)
      const unknownAgent: never = agent
      throw new Error(`getModelComparisonCharts: unknown agent ${String(unknownAgent)}`)
    }
  }
  const scoreCount = normalized.length
  const runIds = Array.from(new Set(normalized.map(s => s.runId)))

  // Resolve each run's agent model + pull RunMetrics for cost data.
  // AgentExecution is the authoritative model-of-record and the
  // ONLY model source for the planner; the generator + healer also
  // stamp the model on the score doc, which extends coverage back
  // before AgentExecution existed. Cost / efficiency always needs the
  // (runId, agent) join because RunMetrics.byAgent is not keyed by model.
  const [agentExecutions, runs] = await Promise.all([
    runIds.length > 0
      ? repo.findAgentExecutionsByRunIds(runIds)
      : Promise.resolve<IAgentExecution[]>([]),
    runIds.length > 0
      ? repo.findRunMetrics({
          workspaceId: filter.workspaceId,
          workspaceIds: filter.workspaceIds,
          runIds,
          limit: runIds.length,
        })
      : Promise.resolve<IRunMetrics[]>([]),
  ])

  const modelByRunId = new Map<string, string>()
  // Score-doc model first (covers older generator / healer rows)…
  for (const s of normalized) {
    if (s.scoreModel && !modelByRunId.has(s.runId)) {
      modelByRunId.set(s.runId, s.scoreModel)
    }
  }
  // …then AgentExecution overrides — the model-of-record wins.
  for (const exec of agentExecutions) {
    if (exec.agent === agent && exec.agentModel) {
      modelByRunId.set(exec.runId, exec.agentModel)
    }
  }

  const attributed = normalized.filter(s => modelByRunId.has(s.runId))
  const unattributedScoreCount = scoreCount - attributed.length

  const scoresByModel = new Map<string, NormalizedScore[]>()
  for (const s of attributed) {
    const model = modelByRunId.get(s.runId)
    if (!model) continue // unreachable — `attributed` already filtered
    const list = scoresByModel.get(model) ?? []
    list.push(s)
    scoresByModel.set(model, list)
  }

  const dimensions = AGENT_DIMENSIONS[agent]

  // ── Distributions (box plot) ──────────────────────────────────
  const distributions: ModelDimensionDistribution[] = []
  for (const [model, list] of scoresByModel) {
    const valuesByDimension = new Map<ModelComparisonDimension, number[]>()
    for (const s of list) {
      for (const sample of s.samples) {
        const arr = valuesByDimension.get(sample.dimension) ?? []
        arr.push(sample.value)
        valuesByDimension.set(sample.dimension, arr)
      }
    }
    for (const dimension of dimensions) {
      const values = valuesByDimension.get(dimension)
      if (!values || values.length === 0) continue
      distributions.push({
        model,
        dimension,
        count: values.length,
        ...computeQuartiles(values),
      })
    }
  }

  // ── Leaderboard ───────────────────────────────────────────────
  // Cost / efficiency comes from `RunMetrics.byAgent[agent]` — the
  // actual spend the selected agent incurred, not the run total. A run
  // that produced a score but has no RunMetrics row (or no byAgent
  // entry) contributes to quality but not to the cost averages.
  const runById = new Map(runs.map(r => [r.runId, r] as const))
  const leaderboard: ModelLeaderboardRow[] = []
  for (const [model, list] of scoresByModel) {
    const meanQuality = list.reduce((a, s) => a + s.composite, 0) / list.length
    const runIdsForModel = Array.from(new Set(list.map(s => s.runId)))

    const costPerTest: number[] = []
    const tokens: number[] = []
    const durations: number[] = []
    const iters: number[] = []
    for (const runId of runIdsForModel) {
      const run = runById.get(runId)
      const row = run?.byAgent[agent]
      if (!run || !row) continue
      // Guard every byAgent field — see `finiteOrNull`: a partial
      // Mixed-map row would otherwise push `undefined`/`NaN` into the
      // averages.
      const rowTokens = finiteOrNull(row.totalTokens)
      if (rowTokens !== null) tokens.push(rowTokens)
      const rowDuration = finiteOrNull(row.durationMs)
      if (rowDuration !== null) durations.push(rowDuration)
      const rowIters = finiteOrNull(row.iters)
      if (rowIters !== null) iters.push(rowIters)
      // Zero cost is a legitimate signal (free tier / full cache hit)
      // — keep it in the average; coerce a negative defensively.
      const rowCost = finiteOrNull(row.costCents)
      const denominator = costDenominator(run)
      if (rowCost !== null && denominator !== null) {
        costPerTest.push(Math.max(0, rowCost) / denominator)
      }
    }
    const costCentsPerTest = meanOrNull(costPerTest)
    // qualityPerDollar null when the divisor would be zero (no cost
    // data, or every contributing run was free) — the UI's sort +
    // display path is built for null.
    const qualityPerDollar =
      costCentsPerTest !== null && costCentsPerTest > 0
        ? meanQuality / (costCentsPerTest / 100)
        : null

    leaderboard.push({
      model,
      runCount: runIdsForModel.length,
      scoreCount: list.length,
      meanQuality,
      costCentsPerTest,
      tokensPerRun: meanOrNull(tokens),
      durationMsPerRun: meanOrNull(durations),
      itersPerRun: meanOrNull(iters),
      qualityPerDollar,
    })
  }
  leaderboard.sort((a, b) => {
    // qualityPerDollar desc; nulls trailing.
    if (a.qualityPerDollar !== b.qualityPerDollar) {
      if (a.qualityPerDollar === null) return 1
      if (b.qualityPerDollar === null) return -1
      return b.qualityPerDollar - a.qualityPerDollar
    }
    if (a.meanQuality !== b.meanQuality) return b.meanQuality - a.meanQuality
    return a.model.localeCompare(b.model)
  })

  // ── Trends ────────────────────────────────────────────────────
  // Two per-model day-bucketed series — mean composite quality and
  // mean cost-per-test. Per-model only: the per-(model, variant) split
  // the generator view once carried is dropped (the Quality tab keeps
  // the variant breakdown). Quality buckets on the score's createdAt;
  // cost on the run's completedAt — each metric's natural timestamp.
  const qualityTrends = buildModelTrend(
    attributed.map(s => ({
      model: modelByRunId.get(s.runId) ?? '',
      day: toUtcDayKey(s.createdAt),
      value: s.composite,
    })),
  )
  const costSamples: { model: string; day: string; value: number }[] = []
  for (const [model, list] of scoresByModel) {
    for (const runId of new Set(list.map(s => s.runId))) {
      const run = runById.get(runId)
      const row = run?.byAgent[agent]
      if (!run || !row) continue
      const denominator = costDenominator(run)
      if (denominator === null) continue
      const rowCost = finiteOrNull(row.costCents)
      if (rowCost === null) continue
      costSamples.push({
        model,
        day: toUtcDayKey(run.completedAt),
        value: Math.max(0, rowCost) / denominator,
      })
    }
  }
  const costTrends = buildModelTrend(costSamples)

  return {
    agent,
    dimensions,
    distributions,
    leaderboard,
    qualityTrends,
    costTrends,
    scoreCount,
    unattributedScoreCount,
  }
}

interface QuartileStats {
  min: number
  q1: number
  median: number
  q3: number
  max: number
  mean: number
}

/** Standard linear-interpolation quartiles (D3 / echarts default). The
 * inputs are 0–100 (`tqi`) or 0–4 (the five dimensions); both ranges
 * tolerate this formulation. */
function computeQuartiles(values: readonly number[]): QuartileStats {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  const mn = sorted.reduce((a, b) => a + b, 0) / n
  return {
    min: sorted[0],
    q1: percentile(sorted, 0.25),
    median: percentile(sorted, 0.5),
    q3: percentile(sorted, 0.75),
    max: sorted[n - 1],
    mean: mn,
  }
}

function percentile(sorted: readonly number[], p: number): number {
  const n = sorted.length
  if (n === 1) return sorted[0]
  const rank = p * (n - 1)
  const lower = Math.floor(rank)
  const upper = Math.ceil(rank)
  if (lower === upper) return sorted[lower]
  const frac = rank - lower
  return sorted[lower] * (1 - frac) + sorted[upper] * frac
}
