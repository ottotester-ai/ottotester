/**
 * Test-reporting routes — the read-only HTTP surface behind the
 * customer "Reports" menu (the variant regression dashboard).
 *
 * Seven endpoints, all mounted under `/api/runs` by `index.ts`:
 *
 *   GET /:variantId/trends         — pass-rate + duration trend
 *   GET /:variantId/triage         — per-test Sentry-style buckets
 *   GET /:variantId/comparison     — release/date run-bucket diff
 *   GET /:variantId/releases       — distinct release-tag values
 *   GET /:runId/regression-delta   — this run vs the immediately prior run
 *   GET /:runId/failure-summary    — categorized failure breakdown
 *   GET /:runId/issues             — per-test console/network event lists
 *
 * The variant-keyed and run-keyed routes coexist under the same
 * `/api/runs` prefix because Express matches by the literal path
 * suffix (`/trends` vs `/regression-delta` vs `/failure-summary`), not
 * by the semantics of the `:param` segment in front. Each route picks
 * the workspace resolver matching its param — `resolveVariantWorkspace`
 * for variant-keyed routes, `resolveRunWorkspace` for run-keyed.
 *
 * Handlers stay thin: parse query params, delegate to
 * `application/testReporting/`, ship JSON. All aggregation lives in
 * that module — see its file headers for index usage per query.
 *
 * Extracted verbatim from `index.ts` so new test-reporting
 * endpoints land in a focused file rather than growing the bootstrap.
 */
import { Router } from 'express'
import {
  requireSession,
  requireWorkspaceMember,
  requireWorkspacePermission,
  resolveRunWorkspace,
  resolveVariantWorkspace,
} from '@server/infrastructure/auth/middleware.js'
import {
  getRunTrends,
  getRegressionDelta,
  getFailureSummary,
  getTriage,
  getComparison,
  getDetailedRunTests,
  getRunIssueEntries,
  RegressionDeltaNotApplicableError,
  RunTypeIndeterminateError,
  TriageInvalidBucketError,
  TriageInvalidCursorError,
  ComparisonEmptyBucketError,
  VALID_RUN_TYPE_FILTERS,
  VALID_TRIAGE_BUCKETS,
  VALID_COMPARISON_AXES,
  type RunTypeFilter,
  type TriageBucketKey,
  type ComparisonAxis,
  type ComparisonInput,
} from '@server/application/testReporting/index.js'
import { findDistinctReleaseTags } from '@server/domain/testRuns/runRepository.js'
import { getCoverageTrend } from '@server/application/testReporting/coverage/candidateCoverageSnapshot.js'
import { getRecountedIssueCoverageTrend } from '@server/application/testReporting/coverage/issueCoverageSnapshot.js'

const router = Router()

/** Default trend window when the caller omits `?window=` — matches the
 * dashboard's 30d default. */
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

// ── Query-param parsers ─────────────────────────────────────────────

/** Parse a `?window=` query value into milliseconds.
 *
 * Accepts:
 *   - `'30d'`, `'7d'`, `'24h'`, `'2w'`, `'1m'` — suffix + integer
 *   - bare integer string — interpreted as raw milliseconds
 *   - undefined / empty / malformed — returns `undefined` so the
 *     query function applies its default
 *
 * Negative / zero results are treated as undefined (the query
 * function clamps to its default).
 */
function parseWindowDuration(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const m = /^(\d+)\s*(ms|s|m|h|d|w)?$/i.exec(raw.trim())
  if (!m) return undefined
  const value = parseInt(m[1] as string, 10)
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = (m[2] || 'ms').toLowerCase()
  const unitMs: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    w: 7 * 24 * 60 * 60 * 1000,
  }
  const multiplier = unitMs[unit]
  if (!multiplier) return undefined
  return value * multiplier
}

/** Parse a numeric query param into an integer or undefined.
 *
 * Returns `undefined` on missing / non-numeric / negative input so
 * the query function applies its default + clamps to its cap.
 */
function parseIntegerQuery(raw: unknown): number | undefined {
  // Digits-only guard — bare `parseInt` would accept `"10abc"` as
  // `10`, contradicting the "non-numeric → undefined" contract above.
  // Trim first so surrounding whitespace,
  // which `parseInt` itself tolerates, stays accepted.
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return undefined
  const n = parseInt(raw.trim(), 10)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n
}

/** Parse a `?runType=` query value into a `RunTypeFilter`.
 *
 * Returns `{ value: undefined }` only when the param is omitted from the
 * query string (caller uses the query function's default of `'replay'`).
 * An explicit empty value (`?runType=`) is rejected with HTTP 400 — a
 * client that sent the param meant to filter, and silently substituting
 * the default would mask the bug. Anything else not in the enum is
 * rejected the same way. The default is `'replay'` because the
 * dashboard's homepage trend view is the customer-facing primary use
 * case; `'all'` is the operator escape hatch.
 */
function parseRunTypeFilter(raw: unknown): { value?: RunTypeFilter; error?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') {
    return { error: `Invalid runType: must be a string (got ${typeof raw})` }
  }
  if (raw === '') {
    return {
      error: `Invalid runType '' — must be one of ${[...VALID_RUN_TYPE_FILTERS].join(' | ')}`,
    }
  }
  if (!VALID_RUN_TYPE_FILTERS.has(raw as RunTypeFilter)) {
    return {
      error: `Invalid runType '${raw}' — must be one of ${[...VALID_RUN_TYPE_FILTERS].join(' | ')}`,
    }
  }
  return { value: raw as RunTypeFilter }
}

/** Parse a `?bucket=` query value into a `TriageBucketKey`.
 *
 * Returns `{ value: undefined }` when the param is omitted (caller
 * gets all buckets). An explicit empty value or a value not in the
 * enum is rejected with HTTP 400 — same shape as `parseRunTypeFilter`.
 */
function parseTriageBucket(raw: unknown): { value?: TriageBucketKey; error?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') {
    return { error: `Invalid bucket: must be a string (got ${typeof raw})` }
  }
  if (raw === '') {
    return {
      error: `Invalid bucket '' — must be one of ${[...VALID_TRIAGE_BUCKETS].join(' | ')}`,
    }
  }
  if (!VALID_TRIAGE_BUCKETS.has(raw as TriageBucketKey)) {
    return {
      error: `Invalid bucket '${raw}' — must be one of ${[...VALID_TRIAGE_BUCKETS].join(' | ')}`,
    }
  }
  return { value: raw as TriageBucketKey }
}

/** Parse a query value into a trimmed non-empty string, or `undefined`
 * when the param is missing / non-string / blank. */
function parseNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Parse an ISO 8601 date-time query value into a `Date`. Returns
 * `undefined` for missing / non-string / unparseable input so the
 * caller can 400 with a precise message. */
function parseIsoDate(raw: unknown): Date | undefined {
  const str = parseNonEmptyString(raw)
  if (str === undefined) return undefined
  const date = new Date(str)
  return Number.isNaN(date.getTime()) ? undefined : date
}

// ── Routes ──────────────────────────────────────────────────────────

// 1. Trends — pass-rate + duration over the last N runs.
//    Query params:
//      window   — duration string `30d` / `7d` / `24h` / `2w`
//                 (default 30d). Bare integer accepted as ms.
//      limit    — max runs returned (default 50, cap 200).
//      runType  — `discovery` | `replay` | `all` (default `replay`)
router.get('/:variantId/trends', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string
    const windowMs = parseWindowDuration(req.query.window)
    const limit = parseIntegerQuery(req.query.limit)
    const suiteId = parseNonEmptyString(req.query.suite)
    const runTypeParsed = parseRunTypeFilter(req.query.runType)
    if (runTypeParsed.error) {
      return res.status(400).json({ error: runTypeParsed.error })
    }
    const response = await getRunTrends({
      workspaceId,
      variantId,
      ...(windowMs !== undefined ? { windowMs } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(suiteId !== undefined ? { suiteId } : {}),
      ...(runTypeParsed.value !== undefined ? { runType: runTypeParsed.value } : {}),
    })
    res.json(response)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch run trends',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 1b. Test Coverage trend — Authored / Passing
//     coverage per finalized run, oldest-first, within a time window.
//     Reads the `candidateCoverageSnapshots` BI collection (one point
//     per run). Query params:
//       window — duration string `30d` / `7d` / `90d` (default 30d).
//                Bare integer accepted as ms. Converted to an absolute
//                `capturedAt >= now - window` lower bound.
router.get('/:variantId/coverage-trend', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string
    const windowMs = parseWindowDuration(req.query.window) ?? THIRTY_DAYS_MS
    const sinceMs = Date.now() - windowMs
    const points = await getCoverageTrend(workspaceId, variantId, sinceMs)
    res.json({ variantId, points })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch coverage trend',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// Requirements/defect coverage over time: one point per finalized run,
// oldest-first, within a `?window=` duration, recounted from each run's
// saved units with today's document kinds and issue-type mapping.
// `dimension` selects the series (`requirement` default, or `defect`).
router.get('/:variantId/issue-coverage-trend', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string
    const dimension = req.query.dimension === 'defect' ? 'defect' : 'requirement'
    const windowMs = parseWindowDuration(req.query.window) ?? THIRTY_DAYS_MS
    const sinceMs = Date.now() - windowMs
    const points = await getRecountedIssueCoverageTrend(workspaceId, variantId, dimension, sinceMs)
    res.json({ variantId, dimension, points })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch issue coverage trend',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 3. Regression delta — this run vs immediately prior run on the
//    same variant. Returns priorRunId: null with empty buckets when
//    this is the first run. Rejects discovery runs with HTTP 400
//    (regression delta is ill-defined when the test set changes
//    per run).
router.get('/:runId/regression-delta', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const runId = req.params.runId as string
    const workspaceId = req.workspaceId as string
    const response = await getRegressionDelta({ workspaceId, runId })
    if (response === null) {
      return res.status(404).json({ error: 'Run not found' })
    }
    res.json(response)
  } catch (err) {
    if (err instanceof RegressionDeltaNotApplicableError) {
      return res.status(400).json({
        error: 'Regression delta not applicable',
        message: err.message,
        code: err.code,
        runType: err.runType,
      })
    }
    res.status(500).json({
      error: 'Failed to compute regression delta',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 4. Failure summary — categorized failure breakdown for a single run.
router.get('/:runId/failure-summary', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const runId = req.params.runId as string
    const workspaceId = req.workspaceId as string
    const response = await getFailureSummary({ workspaceId, runId })
    res.json(response)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to compute failure summary',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 4b. Detailed per-test result list for a run, with `testCaseId`
//     resolved via a batched TestScript join. Powers the
//     run-detail page's workflow card (`<WorkflowCard>`) and any
//     other UI surface that needs to attribute test results to the
//     test cases they came from. The PDF orchestrator uses the same
//     `getDetailedRunTests` directly in-process; this route just
//     exposes the same data as JSON.
//
//     Returns 422 with code `RUN_TYPE_INDETERMINATE` when the run has
//     no RunExecutionSummary AND no TestExecution rows — same fail-
//     closed shape as the PDF orchestrator (see RunTypeIndeterminateError).
router.get('/:runId/detail', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const runId = req.params.runId as string
    const workspaceId = req.workspaceId as string
    const response = await getDetailedRunTests({ workspaceId, runId })
    res.json(response)
  } catch (err) {
    if (err instanceof RunTypeIndeterminateError) {
      res.status(422).json({
        error: 'RUN_TYPE_INDETERMINATE',
        message: err.message,
        runId: err.runId,
      })
      return
    }
    res.status(500).json({
      error: 'Failed to fetch detailed run',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 4c. Run Issues detail — the per-test console/network event lists
//     behind the run-report "Issues" count.
//     The aggregate counts already ride on `/detail`'s
//     `runIssuesSummary`; this is the drill-down, fetched only when
//     the in-app Issues card renders. Returns `{ runId, tests: [] }`
//     for a run that captured nothing — no run-type gate (unlike the
//     replay-only PDF), any run with issues can show them.
router.get('/:runId/issues', requireSession, resolveRunWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const runId = req.params.runId as string
    const workspaceId = req.workspaceId as string
    const response = await getRunIssueEntries({ workspaceId, runId })
    res.json(response)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch run issues',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 5. Triage — per-test partition into Sentry-style buckets (New /
//    Persistent / Flaky / Skipped / Resolved / All) for the
//    customer dashboard. Variant-keyed.
//
//    Query params:
//      window       — duration string (`30d` / `7d` / `24h` / `2w`)
//                     or bare integer ms (default 30d)
//      runType      — `discovery` | `replay` | `all` (default
//                     `replay`). NOTE: `discovery` is informational
//                     only — discovery runs emit a fresh test set
//                     each run so "Persistent" loses semantic
//                     weight; the partition still computes but
//                     callers should treat it as a debug view.
//      limit        — max TestExecution rows to examine (default
//                     200, cap 500). Bounds the partition window.
//      bucket       — `newFailures` | `persistentFailures` |
//                     `flaky` | `skipped` | `resolved` | `all`.
//                     When set, response includes only that
//                     bucket's entries. Used by the dashboard to
//                     fetch one tab at a time.
//      cursor       — opaque base64 pagination cursor; only valid
//                     when `bucket` is also set.
//      bucketLimit  — per-bucket page size (default 100, cap 500)
router.get('/:variantId/triage', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string
    const windowMs = parseWindowDuration(req.query.window)
    const limit = parseIntegerQuery(req.query.limit)
    const bucketLimit = parseIntegerQuery(req.query.bucketLimit)
    const runTypeParsed = parseRunTypeFilter(req.query.runType)
    if (runTypeParsed.error) {
      return res.status(400).json({ error: runTypeParsed.error })
    }
    const bucketParsed = parseTriageBucket(req.query.bucket)
    if (bucketParsed.error) {
      return res.status(400).json({ error: bucketParsed.error })
    }
    // Cursor only meaningful when a specific bucket is requested —
    // there's no clean way to apply a single cursor across six
    // bucket arrays. Reject early so clients don't silently get
    // surprising results.
    const rawCursor = req.query.cursor
    let cursor: string | undefined
    if (rawCursor !== undefined && rawCursor !== null && rawCursor !== '') {
      if (typeof rawCursor !== 'string') {
        return res.status(400).json({ error: 'cursor must be a string' })
      }
      if (bucketParsed.value === undefined) {
        return res.status(400).json({
          error: 'cursor is only valid when a specific bucket is requested',
        })
      }
      cursor = rawCursor
    }
    const suiteId = parseNonEmptyString(req.query.suite)
    const response = await getTriage({
      workspaceId,
      variantId,
      ...(windowMs !== undefined ? { windowMs } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(bucketLimit !== undefined ? { bucketLimit } : {}),
      ...(suiteId !== undefined ? { suiteId } : {}),
      ...(runTypeParsed.value !== undefined ? { runType: runTypeParsed.value } : {}),
      ...(bucketParsed.value !== undefined ? { bucket: bucketParsed.value } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    })
    res.json(response)
  } catch (err) {
    if (err instanceof TriageInvalidCursorError) {
      return res.status(400).json({
        error: 'Invalid cursor',
        message: err.message,
        code: err.code,
      })
    }
    if (err instanceof TriageInvalidBucketError) {
      return res.status(400).json({
        error: 'Invalid bucket',
        message: err.message,
        code: err.code,
      })
    }
    res.status(500).json({
      error: 'Failed to compute triage partition',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 6. Comparison — diff test outcomes between two buckets of runs.
//    The buckets differ on `axis`:
//      axis=release  — compare two `tags.release` values:
//                      ?axis=release&a=v2.2&b=v2.3
//      axis=date     — compare two date windows:
//                      ?axis=date&aFrom=<iso>&aTo=<iso>&bFrom=<iso>&bTo=<iso>
//    Optional ?suite=<testSuiteId> filters BOTH buckets to one suite.
//    Returns a six-class diff (regressions / fixes / stablePass /
//    stableFail / added / removed). An empty bucket → HTTP 400.
router.get('/:variantId/comparison', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string

    const axis = parseNonEmptyString(req.query.axis)
    if (axis === undefined || !VALID_COMPARISON_AXES.has(axis as ComparisonAxis)) {
      return res.status(400).json({
        error: `Invalid axis — must be one of ${[...VALID_COMPARISON_AXES].join(' | ')}`,
      })
    }
    const suiteId = parseNonEmptyString(req.query.suite)

    let input: ComparisonInput
    if (axis === 'release') {
      const a = parseNonEmptyString(req.query.a)
      const b = parseNonEmptyString(req.query.b)
      if (a === undefined || b === undefined) {
        return res.status(400).json({
          error: "axis=release requires non-empty 'a' and 'b' release values",
        })
      }
      if (a === b) {
        return res.status(400).json({
          error: "'a' and 'b' must be different releases",
        })
      }
      input = { axis: 'release', a, b, ...(suiteId !== undefined ? { suiteId } : {}) }
    } else {
      const aFrom = parseIsoDate(req.query.aFrom)
      const aTo = parseIsoDate(req.query.aTo)
      const bFrom = parseIsoDate(req.query.bFrom)
      const bTo = parseIsoDate(req.query.bTo)
      if (!aFrom || !aTo || !bFrom || !bTo) {
        return res.status(400).json({
          error: 'axis=date requires valid ISO 8601 aFrom, aTo, bFrom, bTo',
        })
      }
      if (aFrom.getTime() > aTo.getTime()) {
        return res.status(400).json({ error: 'aFrom must be on or before aTo' })
      }
      if (bFrom.getTime() > bTo.getTime()) {
        return res.status(400).json({ error: 'bFrom must be on or before bTo' })
      }
      input = {
        axis: 'date',
        a: { from: aFrom, to: aTo },
        b: { from: bFrom, to: bTo },
        ...(suiteId !== undefined ? { suiteId } : {}),
      }
    }

    const response = await getComparison({ workspaceId, variantId, ...input })
    res.json(response)
  } catch (err) {
    if (err instanceof ComparisonEmptyBucketError) {
      return res.status(400).json({
        error: 'Comparison bucket is empty',
        message: err.message,
        code: err.code,
        bucket: err.bucket,
      })
    }
    res.status(500).json({
      error: 'Failed to compute comparison',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// 7. Releases — distinct `tags.release` values for a variant.
//    Powers the Compare screen's release picker. Returns
//    `{ variantId, releases }` with `releases` sorted ascending.
router.get('/:variantId/releases', requireSession, resolveVariantWorkspace, requireWorkspaceMember, requireWorkspacePermission('testRuns.read'), async (req, res) => {
  try {
    const variantId = req.params.variantId as string
    const workspaceId = req.workspaceId as string
    const releases = await findDistinctReleaseTags(workspaceId, variantId)
    res.json({ variantId, releases })
  } catch (err) {
    res.status(500).json({
      error: 'Failed to fetch releases',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
