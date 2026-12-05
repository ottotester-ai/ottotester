/**
 * BI dashboard routes.
 *
 * Exposes two router factories:
 *
 *   - `createAdminBiRouter()` — mounted at `/api/admin/bi/*`, gated
 *     UPSTREAM by `requireSuperadmin`. The filter has NO
 *     workspaceId; results are cross-org. Wired from `index.ts`
 *     under the admin route group.
 *   - `createWorkspaceBiRouter()` — mounted at
 *     `/api/workspaces/:wid/bi/*`. It carries only the run
 *     drill-down, scoped to the caller's own workspace.
 *
 * The internal `createBiRouter(resolveWorkspace)` factory is the
 * shared shape — `createAdminBiRouter` is just a thin wrapper that
 * resolves the workspace scope to `undefined`. The workspace mount is
 * its own wrapper rather than `createBiRouter` exported directly, so
 * the route-shape-tells-you-the-tier pattern stays loud. Keeping the
 * factory internal avoids advertising an API surface no caller uses.
 *
 * An earlier workspace-scoped mount at the same path served the
 * Analytics charts. It was removed, and Analytics is superadmin-only
 * at `/admin/analytics`.
 *
 * Endpoints (all GET, JSON):
 *
 *   GET /charts/tool-calls-by-agent
 *   GET /charts/cost-by-agent
 *   GET /charts/tokens-by-model
 *   GET /charts/kpi-summary
 *   GET /charts/quality
 *   GET /charts/efficiency
 *   GET /charts/activity
 *   GET /charts/agent-memory
 *   GET /charts/model-comparison   (+ agent=generator|planner|healer)
 *   GET /runs/:runId   (enriched with hintsRetrieved per row)
 *
 * Each list endpoint accepts the same filter query params:
 *   - applicationId    (optional)
 *   - variantId        (optional)
 *   - sinceDays        (integer 1..365, defaults to 30)
 *   - limit            (integer 1..500, defaults to 100)
 *
 * Handlers stay thin — heavy lifting lives in
 * `application/bi/dashboardService.ts`. Response shapes are
 * documented per-function in the service module.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import {
  getHintRetrievalRepository,
} from '@server/infrastructure/bi/index.js'
import {
  getToolCallsByAgent,
  getCostByAgent,
  getTokensByModel,
  getRunDrillDown,
  getKpiSummary,
  getQualityCharts,
  getPlanQualityCharts,
  getHealQualityCharts,
  getCandidateQualityCharts,
  getEfficiencyCharts,
  getActivityCharts,
  getAgentMemoryCharts,
  getModelComparisonCharts,
  MODEL_COMPARISON_AGENTS,
  RUN_AGENTS,
  decodeRunType,
  getTestQualityReport,
  getPlanQualityReport,
  getHealQualityReport,
  getCandidateQualityReport,
  getHintEfficacyReport,
  getTestCostReport,
  testQualityReportToCsv,
  planQualityReportToCsv,
  healQualityReportToCsv,
  candidateQualityReportToCsv,
  testCostReportToCsv,
  parseCsvMode,
  type DashboardFilter,
  type ModelComparisonAgent,
  type QualityReport,
  type CsvMode,
  type ScoreBand,
} from '@server/application/bi/index.js'
import { hydrateHintsById } from '@server/domain/hints/retrieval/fetchHints.js'
import { entitlement } from '@server/application/entitlement/index.js'
import { runCreditsUsed, toCustomerRunDrillDown } from '@server/application/runs/customerRunView.js'
import { listWorkspacesInOrgs } from '@server/domain/workspaces/workspaceRepository.js'

/** Resolves the workspace scope for a BI request. The admin mount
 * returns `undefined` (cross-org); a future workspace mount would
 * return `req.workspaceId` (set upstream by
 * `requireWorkspaceMember`). */
type WorkspaceScopeResolver = (req: Request) => string | undefined

/** True when the value looks like a reasonable id (≤64 chars,
 * non-empty, no whitespace). Defensive bound to fail fast on
 * garbage URL params. */
function isReasonableId(value: string): boolean {
  return value.length > 0 && value.length <= 64 && !/\s/.test(value)
}

/** Parse the `agent` query param for the model-comparison chart.
 * Defaults to `generator` — the chart's historical scope — when the
 * param is absent or not one of the three compared agents. */
function parseModelComparisonAgent(raw: unknown): ModelComparisonAgent {
  return typeof raw === 'string' && (MODEL_COMPARISON_AGENTS as readonly string[]).includes(raw)
    ? (raw as ModelComparisonAgent)
    : 'generator'
}


/** Parse common list-endpoint filter from query params. Defensive
 * defaults so a bare call with no params still returns sensible data
 * (last 30 days, cap 100 runs). `workspaceId` is resolved by the
 * caller-supplied resolver — the admin mount yields `undefined`
 * (no scope), a workspace mount yields `req.workspaceId`.
 *
 * Beyond those defaults:
 *   - `orgId` resolves to the org's workspace ids and lands on
 *     `filter.workspaceIds` (plural). Mutually exclusive with the
 *     per-request resolveWorkspace value — admin requests typically
 *     pass `orgId` and the resolver yields `undefined`.
 *   - `from` / `to` (ISO 8601 date strings) become
 *     `completedAfter` / `completedBefore`. `from` wins over
 *     `sinceDays` when both are present.
 */
async function parseFilter(
  req: Request,
  resolveWorkspace: WorkspaceScopeResolver,
  trustScopeParams = true,
): Promise<DashboardFilter> {
  const filter: DashboardFilter = {}
  const workspaceId = resolveWorkspace(req)
  if (workspaceId) filter.workspaceId = workspaceId
  // On a customer mount the caller may not choose their own scope.
  // `?orgId=` below would otherwise REPLACE the resolved workspace with every
  // workspace in whatever org the query string names, which is a cross-tenant
  // read. No route on the workspace mount reaches here yet — the drill-down
  // scopes from the resolver alone — so this is the guard for the next route
  // registered there, not for that one. A factory that is safe only until
  // someone adds a chart is a trap, and charts may later be added there.
  if (!trustScopeParams) return filter
  // Cross-org → cross-workspace resolution. When `orgId` is
  // supplied AND a more specific `workspaceId` was ALSO supplied,
  // we validate the workspace actually belongs to that org —
  // otherwise a stale/copy-pasted URL where the two fields are
  // from different orgs would silently mix scopes. Mismatched
  // workspaceId is dropped (the org filter wins) rather than 400ing
  // since the UI's cascade can produce a transient stale pair while
  // the operator is mid-switch.
  if (typeof req.query.orgId === 'string' && req.query.orgId.length > 0) {
    const workspaces = await listWorkspacesInOrgs([req.query.orgId])
    const workspaceIds = workspaces.map(w => w._id)
    const queryWorkspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
    if (queryWorkspaceId && workspaceIds.includes(queryWorkspaceId)) {
      // Workspace belongs to the org — narrower scope wins, no need
      // for the `workspaceIds[]` expansion.
      filter.workspaceId = queryWorkspaceId
    } else if (queryWorkspaceId) {
      // Mismatched pair — drop the stale workspaceId and fall back
      // to the org-wide scope. Logged so debugging stale URLs is
      // not silent.
      console.warn(
        `[bi.parseFilter] workspaceId=${queryWorkspaceId} does not belong to orgId=${req.query.orgId}; dropping workspaceId from filter`,
      )
      filter.workspaceIds = workspaceIds
    } else {
      filter.workspaceIds = workspaceIds
    }
  } else if (!filter.workspaceId && typeof req.query.workspaceId === 'string' && req.query.workspaceId.length > 0) {
    // Single-workspace admin filter without an org context — the
    // operator narrowed to one workspace from a URL that doesn't
    // also carry an orgId (e.g. a shared link). Pass through.
    filter.workspaceId = req.query.workspaceId
  }
  // ID-shape bounds — defensive cap on length so garbage params
  // fail fast (returning empty results that look like "no data"
  // would otherwise hide the operator's mistake). 64 chars is
  // safely above any UUID / ObjectId we use.
  if (typeof req.query.applicationId === 'string' && isReasonableId(req.query.applicationId)) {
    filter.applicationId = req.query.applicationId
  }
  if (typeof req.query.variantId === 'string' && isReasonableId(req.query.variantId)) {
    filter.variantId = req.query.variantId
  }
  if (typeof req.query.testCaseId === 'string' && isReasonableId(req.query.testCaseId)) {
    filter.testCaseId = req.query.testCaseId
  }
  // Custom from/to range. ISO 8601 strings — anything
  // unparseable is silently dropped so a malformed URL doesn't 500
  // the whole chart.
  if (typeof req.query.from === 'string') {
    const t = Date.parse(req.query.from)
    if (Number.isFinite(t)) filter.completedAfter = new Date(t)
  }
  if (typeof req.query.to === 'string') {
    const t = Date.parse(req.query.to)
    if (Number.isFinite(t)) {
      // <input type="date"> emits YYYY-MM-DD; `Date.parse` of that
      // yields 00:00:00 UTC at the START of the day. Using that as
      // `completedBefore` with `$lte` would exclude runs from later
      // in the operator's chosen "to" day — off-by-one. Normalize
      // to end-of-day UTC so the inclusive upper bound matches the
      // operator's intent.
      const endOfDay = new Date(t)
      endOfDay.setUTCHours(23, 59, 59, 999)
      filter.completedBefore = endOfDay
    }
  }
  // sinceDays is the preset shortcut — only honored when `from`
  // wasn't explicitly set (the custom range wins).
  if (!filter.completedAfter && typeof req.query.sinceDays === 'string') {
    const n = parseInt(req.query.sinceDays, 10)
    if (Number.isFinite(n) && n > 0 && n <= 365) {
      filter.completedAfter = new Date(Date.now() - n * 24 * 60 * 60 * 1000)
    }
  }
  if (typeof req.query.limit === 'string') {
    const n = parseInt(req.query.limit, 10)
    if (Number.isFinite(n) && n > 0 && n <= 500) filter.limit = n
  }
  // Run/agent/model filters. `runType` is a SINGLE encoded value
  // — `discovery` | `discovery_resume` | `replay` — decoded here into the
  // `{ runType, isResume }` pair the BI rows carry (so the URL never
  // shows a confusing two-param combo). `agent` is validated against the
  // five in-run agents; `modelSpec` is matched against the run's stored
  // model set (length-bounded, not id-shaped).
  if (typeof req.query.runType === 'string') {
    const decoded = decodeRunType(req.query.runType)
    if (decoded.runType) filter.runType = decoded.runType
    if (decoded.isResume !== undefined) filter.isResume = decoded.isResume
  }
  if (typeof req.query.agent === 'string' && (RUN_AGENTS as readonly string[]).includes(req.query.agent)) {
    filter.agent = req.query.agent
  }
  if (typeof req.query.modelSpec === 'string' && req.query.modelSpec.length > 0 && req.query.modelSpec.length <= 128) {
    filter.modelSpec = req.query.modelSpec
  }
  return filter
}

/** The two facet fields every quality-report row carries. The
 * frontend's Model / Score-band facets filter the table on these,
 * and the CSV export re-applies the same predicate server-side. */
interface ReportFacetRow {
  model: string | null
  /** Null for a proposal row whose headline pass is not graded: it matches
   * no band, so only the unfiltered report shows it. */
  band: ScoreBand | null
}

/** Apply the optional `model` / `band` facet params to a report's
 * rows — the same predicate the report tables run client-side. An
 * absent param means "no filter on that axis"; with neither param
 * the full row set passes through untouched. */
function applyReportFacets<TRow extends ReportFacetRow>(
  rows: readonly TRow[],
  query: Request['query'],
): readonly TRow[] {
  const model = typeof query.model === 'string' ? query.model : ''
  const band = typeof query.band === 'string' ? query.band : ''
  if (!model && !band) return rows
  return rows.filter(r => (!model || r.model === model) && (!band || r.band === band))
}

/** Shared handler for the two detail-report endpoints. Serves
 * JSON by default; `?format=csv&mode=scores|full` serves a CSV
 * download instead.
 *
 * JSON returns the full (capped) report — the table loads it once
 * and does its Model / Score-band facet filtering client-side. The
 * CSV path reads that SAME report (never a second query) and then
 * re-applies those facets from the optional `model` / `band` query
 * params, so a download matches whatever the operator has narrowed
 * the table to. With no facet params the CSV is the full row set. */
async function handleReportRequest<TRow extends ReportFacetRow>(
  req: Request,
  res: Response,
  resolveWorkspace: WorkspaceScopeResolver,
  trustScopeParams: boolean,
  opts: {
    fetch: (filter: DashboardFilter) => Promise<QualityReport<TRow>>
    toCsv: (rows: readonly TRow[], mode: CsvMode) => string
    csvName: string
  },
): Promise<void> {
  const filter = await parseFilter(req, resolveWorkspace, trustScopeParams)
  const report = await opts.fetch(filter)
  // CSV re-applies the table's Model / Score-band facets so a download
  // matches what the operator narrowed to; JSON always returns the full set.
  const csvRows = applyReportFacets(report.rows, req.query)
  serveReportResponse(req, res, report, csvRows, opts.toCsv, opts.csvName)
}

/** Serve a report as JSON (default) or a CSV download (`?format=csv`).
 * The JSON body is always the full report; `csvRows` is what the CSV
 * writes — the caller decides whether those are faceted (the quality
 * reports) or the whole set (the facet-less Cost report). */
function serveReportResponse<TRow>(
  req: Request,
  res: Response,
  report: QualityReport<TRow>,
  csvRows: readonly TRow[],
  toCsv: (rows: readonly TRow[], mode: CsvMode) => string,
  csvName: string,
): void {
  if (req.query.format === 'csv') {
    const mode = parseCsvMode(req.query.mode)
    const stamp = new Date().toISOString().slice(0, 10)
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${csvName}-${mode}-${stamp}.csv"`,
    )
    res.send(toCsv(csvRows, mode))
    return
  }
  res.json(report)
}

/** Build a BI router around the given scope-resolution strategy.
 * Authorization — workspace membership, superadmin escalation, the
 * permission — MUST be applied by the caller when mounting. There is no
 * feature gate: the flag that used to stand in for authorization was
 * removed once the role gates it was waiting for existed. */
function createBiRouter(
  resolveWorkspace: WorkspaceScopeResolver,
  /** Whether the caller may narrow or widen scope with `?orgId=` /
   * `?workspaceId=`. True for the admin mount, where choosing an org is the
   * point. A customer mount passes false: its scope is what the middleware
   * resolved, and nothing the caller sends may change it. */
  trustScopeParams = true,
): Router {
  const router = Router({ mergeParams: true })


  // ── Chart 1 ─────────────────────────────────────────────────────
  router.get('/charts/tool-calls-by-agent', async (req, res) => {
    try {
      res.json(await getToolCallsByAgent((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load tool-calls chart',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Chart 2 ─────────────────────────────────────────────────────
  router.get('/charts/cost-by-agent', async (req, res) => {
    try {
      res.json(await getCostByAgent((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load cost-by-agent chart',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Chart 3 ─────────────────────────────────────────────────────
  router.get('/charts/tokens-by-model', async (req, res) => {
    try {
      res.json(await getTokensByModel((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load tokens-by-model chart',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Themed bundles ──────────────────────────────────────────────
  // Each endpoint returns one section's charts as a single payload
  // so the page makes one fetch per section instead of N per chart.

  router.get('/charts/kpi-summary', async (req, res) => {
    try {
      res.json(await getKpiSummary((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load KPI summary', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/quality', async (req, res) => {
    try {
      res.json(await getQualityCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load quality charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/plan-quality', async (req, res) => {
    try {
      res.json(await getPlanQualityCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load plan quality charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/heal-quality', async (req, res) => {
    try {
      res.json(await getHealQualityCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load heal quality charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/candidate-quality', async (req, res) => {
    try {
      res.json(await getCandidateQualityCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load candidate quality charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/efficiency', async (req, res) => {
    try {
      res.json(await getEfficiencyCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load efficiency charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/activity', async (req, res) => {
    try {
      res.json(await getActivityCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load activity charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/agent-memory', async (req, res) => {
    try {
      res.json(await getAgentMemoryCharts((await parseFilter(req, resolveWorkspace, trustScopeParams))))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load Agent Memory charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  router.get('/charts/model-comparison', async (req, res) => {
    try {
      const filter = await parseFilter(req, resolveWorkspace, trustScopeParams)
      res.json(await getModelComparisonCharts(filter, parseModelComparisonAgent(req.query.agent)))
    } catch (err) {
      res.status(500).json({ error: 'Failed to load model comparison charts', message: err instanceof Error ? err.message : String(err) })
    }
  })

  // ── Detail reports ──────────────────────────────────────────────
  // Row-level reports — every audited test script / (plan, test)
  // pair as one row with scores, evidence, per-artifact tokens, and
  // a derived efficiency block. The frontend loads the whole (capped)
  // set and sorts / filters / paginates client-side.
  router.get('/reports/test-quality', async (req, res) => {
    try {
      await handleReportRequest(req, res, resolveWorkspace, trustScopeParams, {
        fetch: getTestQualityReport,
        toCsv: testQualityReportToCsv,
        csvName: 'test-quality',
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load test quality report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  router.get('/reports/plan-quality', async (req, res) => {
    try {
      await handleReportRequest(req, res, resolveWorkspace, trustScopeParams, {
        fetch: getPlanQualityReport,
        toCsv: planQualityReportToCsv,
        csvName: 'plan-quality',
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load plan quality report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  router.get('/reports/candidate-quality', async (req, res) => {
    try {
      await handleReportRequest(req, res, resolveWorkspace, trustScopeParams, {
        fetch: getCandidateQualityReport,
        toCsv: candidateQualityReportToCsv,
        csvName: 'candidate-quality',
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load candidate quality report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  router.get('/reports/heal-quality', async (req, res) => {
    try {
      await handleReportRequest(req, res, resolveWorkspace, trustScopeParams, {
        fetch: getHealQualityReport,
        toCsv: healQualityReportToCsv,
        csvName: 'heal-quality',
      })
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load heal quality report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Test cost report ────────────────────────────────────────────
  // The Cost tab's "By test" lens — one row per test summing what it
  // cost across proposal, plan, generation, and heal, within the shared
  // filter window. Facet-less (a test's cost spans many models across
  // stages, so there is no single Model / band to filter on), so it
  // serves the whole set directly rather than via handleReportRequest.
  router.get('/reports/test-cost', async (req, res) => {
    try {
      const report = await getTestCostReport(await parseFilter(req, resolveWorkspace, trustScopeParams))
      serveReportResponse(req, res, report, report.rows, testCostReportToCsv, 'test-cost')
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load test cost report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Hint-efficacy report ────────────────────────────────────────
  // Per-hint efficacy table + corpus rollup. JSON only — unlike the
  // detail quality reports there is no CSV path: the surface is a
  // read-only dashboard view, and the efficacy counters carry no time
  // dimension to slice. Reuses `parseFilter`
  // for the org/workspace/app/variant scope; the date params it also
  // parses are simply not consulted by the efficacy reader.
  router.get('/reports/hint-efficacy', async (req, res) => {
    try {
      const filter = await parseFilter(req, resolveWorkspace, trustScopeParams)
      res.json(await getHintEfficacyReport(filter))
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load hint efficacy report',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Chart 4: drill-down ─────────────────────────────────────────
  registerRunDrillDown(router, resolveWorkspace)

  return router
}

/**
 * The run drill-down, registered on whichever mount asks for it.
 *
 * Extracted so the workspace mount can expose THIS route and nothing else.
 * Returning the whole router there would make every chart customer-visible,
 * which is a separate product decision — and a second copy of the
 * handler would be a second thing to fix.
 *
 * Note it does not use `parseFilter`. It scopes from the resolver alone, so
 * `?orgId=` cannot widen it on either mount. That is why this route is the
 * safe one to expose first.
 */
function registerRunDrillDown(router: Router, resolveWorkspace: WorkspaceScopeResolver): void {
  router.get('/runs/:runId', async (req, res) => {
    try {
      const runId = req.params.runId
      if (typeof runId !== 'string') {
        res.status(400).json({ error: 'Invalid runId' })
        return
      }
      const filter: DashboardFilter = {}
      const workspaceId = resolveWorkspace(req)
      if (workspaceId) filter.workspaceId = workspaceId
      const payload = await getRunDrillDown(filter, runId)
      if (!payload) {
        res.status(404).json({ error: 'Run not found' })
        return
      }
      // Enrich with retrieved hints. Done in-place so the page makes
      // one fetch; the retrieval list is small per run (one row per
      // retrieval, typically ~5–20 per run) and hint hydration is one
      // `$in` query. Failure to load hints does NOT block the drill-down
      // — it just returns an empty list so the rest of the page renders.
      const hintsRetrieved = await loadHintsRetrievedForRun(runId).catch(() => [])
      // The run's cost in AI credits, for everyone, by the run log's rule.
      // The raw cents go only to a global admin, the rule the run status
      // route follows too. A coding agent's token never carries the flag,
      // so an agent always gets the customer view.
      const creditsUsed = runCreditsUsed(payload.runMetrics.totalCostCents, entitlement().creditsEnforced())
      const reply = { ...payload, hintsRetrieved, ...(creditsUsed === undefined ? {} : { creditsUsed }) }
      res.json(req.user?.isSuperadmin === true ? reply : toCustomerRunDrillDown(reply))
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load run drill-down',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })
}

/** Admin-tier mount — cross-org scope, no workspaceId predicate.
 * Mounted at `/api/admin/bi/*` upstream of `requireSuperadmin`. */
export function createAdminBiRouter(): Router {
  return createBiRouter(() => undefined)
}

/**
 * Workspace mount — one route, scoped to the caller's own workspace.
 *
 * The sibling to the admin-only mount. It is NOT `createBiRouter` with a
 * different resolver: that would expose every chart, and which charts a
 * customer sees is a separate product decision. This registers the run
 * drill-down and nothing else, so every other path 404s here.
 *
 * Scope comes from `req.workspaceId`, which the mounting middleware resolved
 * and verified membership for. Nothing the caller sends can widen it.
 */
export function createWorkspaceBiRouter(): Router {
  const router = Router({ mergeParams: true })
  registerRunDrillDown(router, req => (req as Request & { workspaceId?: string }).workspaceId)
  return router
}

/** Build the per-row hint-retrieval list for the run drill-down,
 * hydrating hint bodies in one round-trip across both rankings. */
async function loadHintsRetrievedForRun(runId: string) {
  const rows = await getHintRetrievalRepository().findForRun(runId)
  if (rows.length === 0) return []
  // Hydrate the union of all ids referenced across all rows.
  const allIds = new Set<string>()
  for (const r of rows) {
    for (const id of r.topkIds) allIds.add(id)
    for (const id of r.ragIds) allIds.add(id)
  }
  const hydrated = await hydrateHintsById(Array.from(allIds))
  const byId = new Map(hydrated.map(h => [h._id, h]))
  // Compact hint bodies — full IHint is heavier than the UI needs.
  return rows.map(r => ({
    id: r._id,
    agentPhase: r.agentPhase,
    queryText: r.queryText,
    overlap: r.overlap,
    ragSkipped: r.ragSkipped,
    ragFailed: r.ragFailed,
    ragFailureReason: r.ragFailureReason,
    createdAt: r.createdAt,
    topkHints: r.topkIds.map(id => hintRowForUi(id, byId.get(id))),
    ragHints: r.ragIds.map((id, idx) => ({
      ...hintRowForUi(id, byId.get(id)),
      score: r.ragScores[idx]?.finalScore,
      rank: r.ragScores[idx]?.rank,
    })),
  }))
}

function hintRowForUi(id: string, hint: { category?: string; element?: string; pattern?: string; antipattern?: string; selector?: string } | undefined) {
  return {
    id,
    category: hint?.category,
    element: hint?.element,
    pattern: hint?.pattern,
    antipattern: hint?.antipattern,
    selector: hint?.selector,
  }
}
