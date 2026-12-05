/**
 * Variant-quality report orchestrator.
 *
 * Pulls data through the existing `application/testReporting/`
 * functions — the SAME source of truth the dashboard hits, just from
 * a server-side entry point — assembles the typed view model the
 * print route renders, and is the single place report semantics live.
 *
 * The route layer authenticates and shells out to this function; the
 * print route renders only what this function returns. No Mongo
 * queries from the print layer, no recomputation, no drift between
 * "what the dashboard shows" and "what the PDF shows".
 *
 * Headline / health logic mirrors the dashboard's `SummaryCards` +
 * `computeHealthBadge` so the PDF and the live page agree on numbers
 * for the same filters. The duplicated computation is the price of
 * not making the dashboard depend on the server-side orchestrator in
 * this slice — the dashboard's client-side compute stays; this
 * orchestrator IS the canonical version going forward.
 */
import {
  getRunTrends,
  getTriage,
  getDetailedRunTests,
  type RunTypeFilter,
  type TrendsResponse,
  type TriageEntry,
} from '@server/application/testReporting/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import {
  VARIANT_QUALITY_REPORT,
  type VariantQualityViewModel,
  type VqAttentionRow,
  type VqHeadlineMetric,
  type VqHealthVerdict,
  type VqSuiteTest,
  type VqTrendPoint,
} from './types.js'

/** Cold-start threshold — fewer than this many runs in window → the
 * report flags it explicitly. Matches the dashboard. */
const COLD_START_THRESHOLD = 5

/** Per-bucket cap on the triage section. Each bucket renders as its
 * own subsection, so the cap applies independently to each.
 * 50 keeps the PDF bounded on pathological variants with hundreds
 * of flaky tests; rows beyond the cap are silently truncated (no
 * "+N more" marker in the view model today — the dashboard isn't
 * yet asking for that level of fidelity, and adding it would mean
 * a view-model shape change with a version bump). */
const ATTENTION_ROWS_PER_BUCKET = 50

export interface BuildVariantQualityReportOptions {
  workspaceId: string
  variantId: string
  /** Filter context — same shapes the variant dashboard's URL params
   * carry. The orchestrator parses `window` once and uses it for
   * both the data fetch and the report's display label. */
  window?: string
  runType?: RunTypeFilter
  suiteId?: string
  /** URL the PDF footer links back to — the route resolves the
   * caller's origin and constructs the dashboard URL. */
  liveViewUrl: string
  /** IANA zone the report prints its times in. The routes pass the
   * reader's zone; the run-finished email passes UTC. */
  timeZone: string
  /** Optional `now` for deterministic test rendering. */
  now?: Date
}

/**
 * Compute the variant-quality view model. Pure data-assembly — no
 * Playwright, no snapshot store, no HTTP.
 */
export async function buildVariantQualityReport(
  opts: BuildVariantQualityReportOptions,
): Promise<VariantQualityViewModel> {
  const { workspaceId, variantId } = opts
  const now = opts.now ?? new Date()
  const window = parseWindow(opts.window)

  // Names for the context header. All three are best-effort — fall
  // back to '—' so the report still renders if a lookup fails.
  // Workspace-scoped lookups for defense-in-depth tenancy (these
  // entities all belong to the request's workspace by construction;
  // the scoped variant catches any data anomaly that would otherwise
  // leak a cross-workspace name into the report).
  const variant = await variantRepo.findOneByIdInWorkspace(variantId, workspaceId)
  const variantName = variant?.name ?? '—'
  const application = variant?.applicationId
    ? await applicationRepo.findOneByIdInWorkspace(
        variant.applicationId,
        workspaceId,
      )
    : null
  const appName = application?.name ?? '—'
  const suite = opts.suiteId
    ? await suiteRepo.findOneByIdInWorkspace(opts.suiteId, workspaceId)
    : null
  const suiteName = suite?.name ?? null

  // Pull through the same functions the dashboard's hooks call.
  const runTypeFilter: RunTypeFilter = opts.runType ?? 'replay'
  const [trends, triage] = await Promise.all([
    getRunTrends({
      workspaceId,
      variantId,
      windowMs: window.ms,
      runType: runTypeFilter,
      ...(opts.suiteId ? { suiteId: opts.suiteId } : {}),
      now,
    }),
    getTriage({
      workspaceId,
      variantId,
      windowMs: window.ms,
      runType: runTypeFilter,
      ...(opts.suiteId ? { suiteId: opts.suiteId } : {}),
      now,
    }),
  ])

  const runsInWindow = trends.runs.length
  const coldStart = runsInWindow < COLD_START_THRESHOLD

  // Suite-scoped test inventory — the user asked
  // for the suite-filtered dashboard download to list every test
  // in the suite, not just the failures triage surfaces. Pull the
  // tests from the SUITE'S most recent run in the window (which is
  // `trends.runs[0]` since `getRunTrends` orders newest-first and
  // is already suite-filtered above). Variant-wide reports (no
  // suite filter) skip this — that's not what the variant-quality
  // PDF is for; the user navigates to a specific run for the full
  // detail view there.
  let suiteTests: VqSuiteTest[] | null = null
  if (opts.suiteId) {
    const latestRunId = trends.runs[0]?.runId
    if (latestRunId) {
      const detail = await getDetailedRunTests({
        workspaceId,
        runId: latestRunId,
      })
      suiteTests = detail.tests.map((t) => ({
        testName: t.testName,
        status: t.status,
        durationMs: t.durationMs,
      }))
    } else {
      // Suite is filtered but no runs in window → empty inventory.
      // Distinct from `null` (variant-wide) so the layout can render
      // a "no runs" placeholder rather than hiding the section.
      suiteTests = []
    }
  }

  return {
    definition: VARIANT_QUALITY_REPORT,
    generatedAt: now.toISOString(),
    timeZone: opts.timeZone,
    context: {
      appName,
      variantName,
      windowLabel: window.label,
      suiteName,
      runTypeLabel: runTypeLabel(runTypeFilter),
    },
    liveViewUrl: opts.liveViewUrl,
    health: computeHealth(trends),
    headline: computeHeadline(
      trends,
      triage.bucketMeta.flaky.total,
      triage.bucketMeta.newFailures.total,
    ),
    trend: projectTrend(trends),
    attention: pickAttention(triage),
    coldStart,
    suiteTests,
  }
}

// ── Helpers (parallels of the dashboard's client-side compute) ──────

interface ParsedWindow {
  ms: number
  label: string
}

/** Parse a `?window=` string into ms + a human label. Same vocabulary
 * the dashboard accepts; defaults to 30 days. Exported for unit testing. */
export function parseWindow(raw: string | undefined): ParsedWindow {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ms: 30 * 86_400_000, label: 'Last 30 days' }
  }
  const m = /^(\d+)\s*(ms|s|m|h|d|w)?$/i.exec(raw.trim())
  if (!m) return { ms: 30 * 86_400_000, label: 'Last 30 days' }
  const value = parseInt(m[1] as string, 10)
  const unit = (m[2] || 'ms').toLowerCase()
  const unitMs: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 7 * 86_400_000,
  }
  const ms = value * (unitMs[unit] ?? 1)
  const label =
    unit === 'd' ? `Last ${value} ${value === 1 ? 'day' : 'days'}`
    : unit === 'w' ? `Last ${value} ${value === 1 ? 'week' : 'weeks'}`
    : unit === 'h' ? `Last ${value} ${value === 1 ? 'hour' : 'hours'}`
    : `Last ${value}${unit}`
  return { ms, label }
}

/** The run kinds the report covers, for its header line. The words
 * match the screens' ("Generation", "Replay"); the server can't import
 * the frontend's `runTypeDisplayLabel`, so they are written here.
 * Exported for unit testing. */
export function runTypeLabel(rt: RunTypeFilter): string {
  if (rt === 'replay') return 'Replay runs'
  if (rt === 'discovery') return 'Generation runs'
  return 'All runs'
}

/** Mirror of `VariantDashboard.computeHealthBadge`. Exported for unit testing. */
export function computeHealth(trends: TrendsResponse): VqHealthVerdict | null {
  if (trends.runs.length === 0) return null
  const recent = trends.runs.slice(0, Math.min(5, trends.runs.length))
  const allPassing = recent.every((r) => r.failed === 0)
  if (allPassing) return { label: 'Healthy', tone: 'success' }
  const avgPassRate =
    recent.reduce((a, r) => a + r.passRate, 0) / recent.length
  if (avgPassRate < 0.5) return { label: 'Critical', tone: 'destructive' }
  return { label: 'Attention needed', tone: 'warning' }
}

/** Mirror of `SummaryCards.computeCards`. Pass rate carries a Δ vs
 * the older half of the window; the three count tiles (Runs, Flaky,
 * Newly failing) don't — Runs is the window itself (no inner
 * baseline), and the bucket counts are already window-scoped, so
 * splitting the window would compare the same number against itself.
 *
 * "Newly failing" replaced "Mean duration" on the dashboard and here:
 * mean run duration tracked suite size + infra parallelism, not
 * quality, and was the odd-one-out among three quality / stability
 * metrics. Newly failing pairs naturally with Pass rate (aggregate)
 * + Flaky (inconsistent) and lines up with the dashboard's
 * Newly failing triage tab.
 *
 * Flaky and Newly failing are both the triage list's bucket totals for
 * the report's window, the counts its tabs show on screen, so the
 * report, the tiles and the tabs agree. */
export function computeHeadline(
  trends: TrendsResponse,
  flakyCount: number,
  newlyFailingCount: number,
): VqHeadlineMetric[] {
  const runs = trends.runs
  if (runs.length === 0) {
    return [
      { label: 'Pass rate', value: '—' },
      { label: 'Runs', value: '0' },
      { label: 'Flaky', value: String(flakyCount) },
      { label: 'Newly failing', value: String(newlyFailingCount) },
    ]
  }
  const midpoint = Math.floor(runs.length / 2)
  const recent = runs.slice(0, midpoint > 0 ? midpoint : runs.length)
  const prior = runs.slice(midpoint > 0 ? midpoint : runs.length)

  const passRate = avg(recent.map((r) => r.passRate))
  const priorPassRate = prior.length > 0 ? avg(prior.map((r) => r.passRate)) : null

  return [
    {
      label: 'Pass rate',
      value: `${Math.round(passRate * 100)}%`,
      ...((d) => (d ? { delta: d } : {}))(deltaPercent(passRate, priorPassRate)),
    },
    { label: 'Runs', value: String(runs.length) },
    { label: 'Flaky', value: String(flakyCount) },
    { label: 'Newly failing', value: String(newlyFailingCount) },
  ]
}

/** Newest-LAST trend points for the report's pass-rate line. */
function projectTrend(trends: TrendsResponse): VqTrendPoint[] {
  return [...trends.runs]
    .reverse()
    .map((r) => ({
      runId: r.runId,
      createdAt: r.createdAt,
      passRate: r.passRate,
    }))
}

/** Take every triage bucket the dashboard surfaces — new failures,
 * persistent failures, AND flaky tests — capped per-bucket. The PDF
 * used to surface only `new + persistent` capped at 10 total, which
 * left the flaky bucket entirely missing and read as "anemic" vs
 * the dashboard. Per-bucket cap means a variant heavy in one
 * bucket type doesn't starve the others.
 *
 * Rows arrive in bucket-priority order (new → persistent → flaky)
 * so the layout renders the most actionable signal first when
 * laying out subsections. */
function pickAttention(triage: {
  buckets: {
    newFailures: TriageEntry[]
    persistentFailures: TriageEntry[]
    flaky: TriageEntry[]
  }
}): VqAttentionRow[] {
  const rows: VqAttentionRow[] = []
  for (const e of triage.buckets.newFailures.slice(0, ATTENTION_ROWS_PER_BUCKET)) {
    rows.push({
      testName: e.testName,
      kind: 'new',
      ...(e.errorType ? { errorType: e.errorType } : {}),
    })
  }
  for (const e of triage.buckets.persistentFailures.slice(0, ATTENTION_ROWS_PER_BUCKET)) {
    rows.push({
      testName: e.testName,
      kind: 'persistent',
      ...(e.streakLength > 0 ? { streak: e.streakLength } : {}),
      ...(e.errorType ? { errorType: e.errorType } : {}),
    })
  }
  for (const e of triage.buckets.flaky.slice(0, ATTENTION_ROWS_PER_BUCKET)) {
    rows.push({
      testName: e.testName,
      kind: 'flaky',
      ...(e.errorType ? { errorType: e.errorType } : {}),
    })
  }
  return rows
}

function avg(xs: number[]): number {
  if (xs.length === 0) return 0
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

function deltaPercent(
  current: number,
  prior: number | null,
): VqHeadlineMetric['delta'] | undefined {
  if (prior === null || !isFinite(prior)) return undefined
  const diff = (current - prior) * 100
  if (Math.abs(diff) < 0.5) return { direction: 'flat', text: 'no change' }
  const arrow = diff > 0 ? '▲' : '▼'
  const direction = diff > 0 ? 'up' : 'down'
  return { direction, text: `${arrow} ${Math.abs(diff).toFixed(1)} pts` }
}

