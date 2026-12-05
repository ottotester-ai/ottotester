/**
 * Run-detail report orchestrator.
 *
 * Pulls data through existing `application/testReporting/` queries
 * (regression-delta + failure-summary) plus a few domain repos for
 * names, and assembles the typed view model the print route renders.
 *
 * Same architectural shape as variant-quality (Slice 1):
 * orchestrator-as-single-source-of-truth, presentation-only print
 * route. The platform's "adding a new report" cost is here: one
 * orchestrator, one new layout in the print dispatcher, one endpoint —
 * that's the test of whether Slice 1's seams are genuinely generic.
 *
 * Defect classification (product / broken / uncategorized) mirrors
 * the frontend's `DefectTypeSplit` classifier — same `errorType`
 * dichotomy, replicated server-side to keep the report self-contained.
 * If a third consumer wants this rollup, it's worth extracting to a
 * shared module; for two consumers, the 10-line duplication is
 * cheaper than the indirection.
 */
import {
  getRegressionDelta,
  RegressionDeltaNotApplicableError,
  getFailureSummary,
  getRunIssueEntries,
  type RunIssueTest,
} from '@server/application/testReporting/index.js'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { frontendBaseUrl } from '@server/infrastructure/web/frontendUrl.js'
import {
  RUN_DETAIL_REPORT,
  type RunDetailViewModel,
  type RdRegressionSummary,
  type RdFailingTest,
  type RdDefectTypeCounts,
  type RdIssuesSummary,
} from './types.js'

/** Maximum failing tests included in the report's table. */
const TOP_FAILURES_LIMIT = 10

/** Maximum affected tests listed in the summary PDF's Issues section.
 * Past this the section shows "…and N more" — the detailed PDF + the
 * app carry the full list. */
const ISSUES_TESTS_LIMIT = 15

/** Roll the per-test captured events into the summary-PDF Issues
 * section (counts + a capped affected-test list). Returns undefined
 * when the run captured nothing, so the layout omits the whole
 * section. `getRunIssueEntries` already returns only tests with events,
 * fail-first sorted. */
export function buildIssuesSummary(
  tests: readonly RunIssueTest[],
): RdIssuesSummary | undefined {
  if (tests.length === 0) return undefined
  const capped = tests.slice(0, ISSUES_TESTS_LIMIT)
  return {
    consoleCount: tests.reduce((s, t) => s + t.console.length, 0),
    networkCount: tests.reduce((s, t) => s + t.network.length, 0),
    testCount: tests.length,
    tests: capped.map((t) => ({
      testName: t.testName,
      status: t.status,
      consoleCount: t.console.length,
      networkCount: t.network.length,
    })),
    more: tests.length - capped.length,
  }
}

/** Typed error for a missing run — the route maps this to 404 so the
 * client distinguishes "not yours" from "render broke". */
export class RunNotFoundError extends Error {
  readonly code = 'RUN_NOT_FOUND'
  readonly runId: string
  constructor(runId: string) {
    super(`Run not found in workspace: ${runId}`)
    this.runId = runId
    this.name = 'RunNotFoundError'
  }
}

export interface BuildRunDetailReportOptions {
  workspaceId: string
  runId: string
  /** IANA zone the report prints its times in. The routes pass the
   * reader's zone; the run-finished email passes UTC. */
  timeZone: string
  /** Optional `now` for deterministic test rendering. */
  now?: Date
}

/** Compute the run-detail view model. Pure data-assembly — no
 * Playwright, no snapshot store, no HTTP. */
export async function buildRunDetailReport(
  opts: BuildRunDetailReportOptions,
): Promise<RunDetailViewModel> {
  const { workspaceId, runId } = opts
  const now = opts.now ?? new Date()

  const run = await runRepo.findOneByIdInWorkspace(runId, workspaceId)
  if (!run) throw new RunNotFoundError(runId)

  // Names for the context header. Best-effort — fall back to '—'.
  // Workspace-scoped lookups for defense-in-depth tenancy: by
  // construction these all belong to the run's workspace, but if a
  // data anomaly says otherwise we'd rather render '—' than leak a
  // cross-workspace name into the report.
  const variant = await variantRepo.findOneByIdInWorkspace(
    run.variantId,
    workspaceId,
  )
  const variantName = variant?.name ?? '—'
  const application = variant?.applicationId
    ? await applicationRepo.findOneByIdInWorkspace(
        variant.applicationId,
        workspaceId,
      )
    : null
  const appName = application?.name ?? '—'
  const suite = run.testSuiteId
    ? await suiteRepo.findOneByIdInWorkspace(run.testSuiteId, workspaceId)
    : null
  const suiteName = suite?.name ?? null

  // Tags: Mongoose Map → plain object for the serialized view model.
  // Handles both Map (live doc) and plain object (lean) shapes.
  const tags: Record<string, string> = tagsFromRun(run.tags)

  // Regression delta. `getRegressionDelta` throws
  // `RegressionDeltaNotApplicableError` for discovery runs (and that
  // error carries `runType`, so we get the run kind from the same
  // round-trip); returns `null` if the run was deleted between the
  // earlier findOne and now; returns empty buckets for the first run
  // on a variant.
  let runType: 'discovery' | 'replay' = 'replay'
  let regression: RdRegressionSummary | null = null
  try {
    const delta = await getRegressionDelta({ workspaceId, runId })
    if (delta) {
      runType = delta.runType
      regression = {
        priorRunId: delta.priorRunId,
        newlyFailing: delta.newlyFailing.length,
        newlyPassing: delta.newlyPassing.length,
        persistentlyFailing: delta.persistentlyFailing.length,
        flipped: delta.flipped.length,
      }
    }
  } catch (err) {
    if (err instanceof RegressionDeltaNotApplicableError) {
      runType = err.runType
      regression = null
    } else {
      throw err
    }
  }

  // Failure summary + defect classification.
  const failureSummary = await getFailureSummary({ workspaceId, runId })
  const byDefectType = classifyDefects(failureSummary.byCategory)
  // Deterministic ordering for the top-N selection so the same
  // snapshot picks the same tests on re-render (stable artifact). The
  // category order from getFailureSummary is preserved (most-impactful
  // categories first); within each category we sort by testName.
  const topFailures: RdFailingTest[] = []
  for (const cat of failureSummary.byCategory) {
    const sortedTests = [...cat.tests].sort((a, b) =>
      a.testName.localeCompare(b.testName),
    )
    for (const test of sortedTests) {
      if (topFailures.length >= TOP_FAILURES_LIMIT) break
      topFailures.push({
        testName: test.testName,
        errorType: cat.errorType,
        errorPreview: test.errorMessage,
      })
    }
    if (topFailures.length >= TOP_FAILURES_LIMIT) break
  }

  // Captured console/network issues roll-up.
  const issues = buildIssuesSummary(
    (await getRunIssueEntries({ workspaceId, runId })).tests,
  )

  return {
    definition: RUN_DETAIL_REPORT,
    generatedAt: now.toISOString(),
    timeZone: opts.timeZone,
    context: {
      appName,
      variantName,
      suiteName,
      runId,
      runType,
      status: run.status,
      startedAt: run.startedAt.toISOString(),
      completedAt: run.completedAt ? run.completedAt.toISOString() : null,
      durationMs: typeof run.duration === 'number' ? run.duration : null,
      tags,
    },
    summary: {
      total: run.summary?.total ?? 0,
      passed: run.summary?.passed ?? 0,
      failed: run.summary?.failed ?? 0,
      skipped: run.summary?.skipped ?? 0,
    },
    regression,
    failures: {
      total: failureSummary.totalFailures,
      byDefectType,
      byCategory: failureSummary.byCategory.map((c) => ({
        errorType: c.errorType,
        count: c.count,
      })),
      topFailures,
    },
    ...(issues ? { issues } : {}),
    // Use the PUBLIC frontend URL for liveViewUrl. The print page's
    // address (`printSnapshotUrl`) is the INTERNAL URL the headless
    // browser navigates to (often an internal hostname like
    // `host.docker.internal:8090` in dev, or a private loopback in prod). Customers clicking the link
    // inside the PDF need the customer-facing public URL — same
    // resolver everything else uses for outbound links (emails,
    // notifications). `frontendBaseUrl()` reads `FRONTEND_URL` →
    // CORS-origin fallback → `localhost:8090`.
    liveViewUrl: `${frontendBaseUrl()}/workspaces/${workspaceId}/variants/${run.variantId}/runs/${runId}`,
  }
}

// ── Defect classifier (mirror of frontend `DefectTypeSplit`) ────────

/** `errorType` values that mean the test couldn't complete (test /
 * infra defect, not a real product bug). Mirrors `BROKEN_ERROR_TYPES`
 * in `apps/frontend/src/pages/dashboard/components/DefectTypeSplit.tsx`. */
const BROKEN_ERROR_TYPES: ReadonlySet<string> = new Set([
  'selector-not-found',
  'timeout',
  'navigation-error',
  'network-error',
])

/** Sum per-category counts into the product / broken / uncategorized
 * dichotomy. Exported for unit testing. `'assertion-failure'` is the
 * only product-defect signal today; everything else falls into broken
 * or uncategorized. */
export function classifyDefects(
  byCategory: ReadonlyArray<{ errorType: string; count: number }>,
): RdDefectTypeCounts {
  const counts: RdDefectTypeCounts = { product: 0, broken: 0, uncategorized: 0 }
  for (const cat of byCategory) {
    if (cat.errorType === 'assertion-failure') counts.product += cat.count
    else if (BROKEN_ERROR_TYPES.has(cat.errorType)) counts.broken += cat.count
    else counts.uncategorized += cat.count
  }
  return counts
}

/** Coerce the run's tag field (Mongoose Map OR lean plain object OR
 * undefined) into a plain `Record<string, string>` for serialization. */
function tagsFromRun(tags: unknown): Record<string, string> {
  if (!tags) return {}
  if (tags instanceof Map) {
    return Object.fromEntries(tags as Map<string, string>)
  }
  if (typeof tags === 'object') {
    return tags as Record<string, string>
  }
  return {}
}
