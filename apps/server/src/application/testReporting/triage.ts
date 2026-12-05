/**
 * Triage query — partition tests into Sentry-style triage buckets
 * (New Failures / Persistent / Flaky / Skipped / Resolved / All) for
 * the customer dashboard.
 *
 * ── Group key (`testCaseId`) ──────────────────────────────────────
 * Tests are grouped by **`TestExecution.testScriptId → TestScript
 * .testCaseId`** — the stable logical identity that survives healer
 * rewrites and file renames. We $lookup `testscripts` once per
 * TestExecution row rather than denormalize `testCaseId` onto every
 * TestExecution document (deferred to keep the schema lean). Index
 * coverage: `_id` on TestScript covers the join.
 *
 * Legacy docs where the `testScriptId` backfill couldn't resolve it
 * (null) fall back to `(testFile, testName)` as the identity key
 * and carry `identityFallback: 'name'` on the response entry. Same
 * conservative fallback we use elsewhere — never quietly merge
 * two tests that *might* be the same.
 *
 * ── Two-stage query (`limit` is N runs, not N rows) ──────────────
 * `limit` bounds the number of *distinct runIds* in the window, not
 * the number of TestExecution documents — for a variant with 200
 * tests × 100 runs, a row-level $limit would truncate to the latest
 * run's tests and produce wildly wrong bucket placement. We resolve
 * this with two round-trips:
 *
 *   Stage 1 — Aggregate distinct runIds within the window, sort
 *             newest-first, slice to `limit`. One $group + $sort +
 *             $limit, all index-friendly.
 *   Stage 2 — Pull ALL TestExecution rows for those runIds (no row
 *             cap), $lookup testCaseId per row. Bounded by
 *             `limit × tests-per-run`, which at our caps (limit=500,
 *             ~hundreds of tests per run) stays well under the
 *             "should be in the DB" threshold.
 *
 * Approach A from the PR review — two queries each index-friendly,
 * vs a single `$facet` pipeline that's harder to read and tune.
 *
 * ── Partition logic ───────────────────────────────────────────────
 * Run ordering is GLOBAL across the variant, not per-test. `run[0]`
 * is the row matching `latestRunId` (the most-recent runId in
 * window); `run[1]` is the row matching `priorRunId` (the second-
 * most-recent). For each test group, either can be `undefined` —
 * the test may have been absent from the latest or prior run.
 *
 * A test is eligible for the active buckets (New / Persistent /
 * Flaky / Skipped / Resolved) only when it has a row in
 * `latestRunId`. A test absent from the latest run lands in `all`
 * only — anchoring against the per-test newest row (which may be
 * from an older global run) would silently misplace absent tests.
 *
 * Precedence when eligible:
 *
 *   1. Skipped               — `run[0].status === 'skipped'`
 *   2. New Failures          — `run[0]` failing AND (`run[1]`
 *                              passing OR `run[1]` absent)
 *   3. Persistent Failures   — `run[0]` failing AND `run[1]` failing
 *   4. Flaky                 — `run[0]` passing AND flakeRate ≥ 5%
 *                              over the window
 *   5. Resolved              — at least one failure in window AND
 *                              last K=3 runs all pass
 *
 * Tests with no failures in window AND not skipped only appear in
 * `all`. "Failing" means `status ∈ {failed, timedOut, interrupted}`
 * — same definition the rest of the reporting module uses.
 *
 * ── Pagination ────────────────────────────────────────────────────
 * Each bucket is opaque-cursor paginated. When `bucket` is set,
 * apply the cursor to that bucket only. When `bucket` is omitted
 * we return every bucket truncated to `bucketLimit`; `cursor` is
 * not meaningful in the all-buckets mode (the route handler 400s).
 *
 * Cursors encode an unambiguous identity for the last returned
 * entry, base64-encoded:
 *
 *   { kind: 'id',   testCaseId }                  — stable testCaseId
 *   { kind: 'name', testFile, testName }          — fallback identity
 *
 * Two cursor shapes — not one — because legacy fallback entries
 * share `testCaseId: null` and a single `{testCaseId}` cursor can't
 * disambiguate them under pagination.
 *
 * ── Index usage ───────────────────────────────────────────────────
 *   Stage 1: TestExecution `{workspaceId: 1, variantId: 1,
 *           createdAt: -1}` covers the $match + $sort.
 *   Stage 2: same index for the $match on workspaceId/variantId;
 *           the `runId` $in is small (≤ limit) so we tolerate the
 *           runId scan within the already-pruned variant docs.
 *   The $lookup to `testscripts` rides the `_id` index.
 *
 * ── Workspace scoping ─────────────────────────────────────────────
 * Both stages' first `$match` include `workspaceId`. Defense-in-
 * depth — the route middleware already verified workspace
 * membership, but the queries enforce it again so a bug in the
 * route can't cross workspaces.
 */

import {
  TestExecution,
  type TestExecutionStatus,
  type RunType,
} from '@server/db/models/TestExecution.js'
import { truncateString } from '@server/infrastructure/playwright/index.js'
import type { ErrorType } from '@server/infrastructure/playwright/failureCategorizer.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'
import { FIRST_ROW_ONLY } from '@server/domain/testExecutions/index.js'
import { findRunIdsBySuite } from '@server/domain/testRuns/runRepository.js'
import {
  DEFAULT_RUN_TYPE_FILTER,
  DEFAULT_TRIAGE_BUCKET_LIMIT,
  DEFAULT_TRIAGE_RUN_LIMIT,
  DEFAULT_TRIAGE_WINDOW_MS,
  FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS,
  MAX_TRIAGE_BUCKET_LIMIT,
  MAX_TRIAGE_RUN_LIMIT,
  TRIAGE_FLAKE_RATE_FLOOR,
  TRIAGE_RESOLVED_STREAK_K,
  VALID_TRIAGE_BUCKETS,
  type RunTypeFilter,
  type TriageBucketKey,
  type TriageBucketMeta,
  type TriageBuckets,
  type TriageEntry,
  type TriageResponse,
} from './types.js'
import { stripAnsi } from '@server/application/pipeline/ansi.js'

export interface GetTriageOptions {
  workspaceId: string
  variantId: string
  /** Time window in milliseconds. Defaults to 30 days. */
  windowMs?: number
  /** Discovery vs replay filter. Defaults to `'replay'` —
   * discovery runs emit a different test set each run so the
   * partition's semantics are fuzzy (informational only when used). */
  runType?: RunTypeFilter
  /** Optional suite filter — restrict the
   * partition to runs that replayed this `testSuiteId`. */
  suiteId?: string
  /** Maximum number of distinct runIds to examine. Defaults to 200,
   * capped at 500. Bounds the partition window — a variant with
   * thousands of historical runs reports against the most-recent
   * `limit` runs. Note: bounds RUN COUNT, not row count; all
   * TestExecution rows belonging to those N runs are pulled. */
  limit?: number
  /** When set, the response includes only this bucket's entries.
   * Used by the frontend to fetch one tab at a time. */
  bucket?: TriageBucketKey
  /** Opaque base64 cursor for pagination. Only meaningful when
   * `bucket` is set — see file header. */
  cursor?: string
  /** Per-bucket page size. Defaults to 100, capped at 500. */
  bucketLimit?: number
  /** Optional `Date` override for "now" — tests use this to make
   * the `windowStart` calculation deterministic. */
  now?: Date
}

/**
 * Typed error thrown when the caller supplies a malformed `cursor`
 * (not base64, not JSON, missing required fields). Route handler
 * maps this to HTTP 400.
 */
export class TriageInvalidCursorError extends Error {
  readonly code = 'TRIAGE_INVALID_CURSOR'
  constructor(message: string) {
    super(message)
    this.name = 'TriageInvalidCursorError'
  }
}

/**
 * Typed error thrown when the caller supplies a `bucket` value that
 * isn't one of `VALID_TRIAGE_BUCKETS`. Sibling of
 * `TriageInvalidCursorError` — split out so callers (and the route
 * handler) can distinguish "bad cursor" from "bad bucket" without
 * inspecting the error message. Route handler maps this to HTTP 400.
 */
export class TriageInvalidBucketError extends Error {
  readonly code = 'TRIAGE_INVALID_BUCKET'
  constructor(message: string) {
    super(message)
    this.name = 'TriageInvalidBucketError'
  }
}

/** Statuses we treat as "failing" for the partition. Same set
 * the rest of the reporting module uses. */
const FAILING: ReadonlySet<TestExecutionStatus> = new Set([
  'failed',
  'timedOut',
  'interrupted',
])

/** Number of recent outcomes echoed back on each entry. Frontend
 * uses these for the sparkline column. */
const LAST_OUTCOMES_LIMIT = 12

/** Reduced status used in the `last12Outcomes` sparkline. */
type Outcome = 'pass' | 'fail' | 'skip'

function reduceStatus(s: TestExecutionStatus): Outcome {
  if (FAILING.has(s)) return 'fail'
  if (s === 'skipped') return 'skip'
  return 'pass'
}

/**
 * The shape we read off each row from the aggregation. The $lookup
 * stamps `testCaseId` (or leaves it `null` when the script doesn't
 * resolve — for legacy docs whose `testScriptId` is null, OR for
 * runtime rows where the script doc was deleted between write and
 * query). Either way, we fall back to `(testFile, testName)` for
 * grouping.
 */
interface TriageRow {
  _id: string
  runId: string
  createdAt: Date
  testName: string
  testFile?: string
  status: TestExecutionStatus
  errorType?: ErrorType
  errorMessage?: string
  testScriptId: string | null
  testCaseId: string | null
}

/**
 * Pull the triage partition for a variant.
 *
 * Returns an empty response (all buckets empty, `latestRunId: null`,
 * `runsConsidered: 0`) when:
 *   - The variant has no runs in window.
 *   - No tests survived the runType / window filters.
 *
 * Throws `TriageInvalidCursorError` on malformed `cursor`.
 */
export async function getTriage(
  opts: GetTriageOptions,
): Promise<TriageResponse> {
  const { workspaceId, variantId } = opts
  const now = opts.now ?? new Date()
  const windowMs = opts.windowMs && opts.windowMs > 0
    ? opts.windowMs
    : DEFAULT_TRIAGE_WINDOW_MS
  const windowStart = new Date(now.getTime() - windowMs)

  const runLimit = Math.min(
    Math.max(1, Math.floor(opts.limit ?? DEFAULT_TRIAGE_RUN_LIMIT)),
    MAX_TRIAGE_RUN_LIMIT,
  )
  const bucketLimit = Math.min(
    Math.max(1, Math.floor(opts.bucketLimit ?? DEFAULT_TRIAGE_BUCKET_LIMIT)),
    MAX_TRIAGE_BUCKET_LIMIT,
  )

  const runTypeFilter: RunTypeFilter = opts.runType ?? DEFAULT_RUN_TYPE_FILTER

  // Validate `bucket` if supplied. Route layer also validates, but
  // defense-in-depth — a programmatic caller shouldn't be able to
  // sneak an unknown key in.
  if (opts.bucket !== undefined && !VALID_TRIAGE_BUCKETS.has(opts.bucket)) {
    throw new TriageInvalidBucketError(
      `Invalid bucket '${opts.bucket}' — must be one of ${[...VALID_TRIAGE_BUCKETS].join(' | ')}`,
    )
  }

  // Decode cursor early so we can fail fast on malformed input
  // rather than after the (potentially expensive) aggregation.
  const decodedCursor = opts.cursor ? decodeCursor(opts.cursor) : null

  // ── 1a. Identify the N most-recent distinct runIds in window. ────
  //
  // `limit` bounds RUN COUNT, not row count — see the file header.
  // We $group by `runId` (collapsing the per-test rows), capture the
  // newest createdAt per run, sort newest-first, and slice to
  // `runLimit`. This pipeline is cheap: one pass over the indexed
  // {workspaceId, variantId, createdAt: -1} range, then an in-memory
  // group with at most a few thousand keys.
  // Suite filter — resolve the suite's runIds and
  // constrain Stage 1 on `runId ∈ {…}`. Stage 2 inherits the scoping
  // for free (it matches the runIds Stage 1 produced). An empty set
  // means the suite has no runs — same shape as no-runs-in-window.
  let suiteRunIds: string[] | null = null
  if (opts.suiteId) {
    suiteRunIds = await findRunIdsBySuite(workspaceId, variantId, opts.suiteId, runLimit)
    if (suiteRunIds.length === 0) {
      return emptyResponse(variantId, windowMs, runTypeFilter)
    }
  }

  const baseMatch: Record<string, unknown> = {
    workspaceId,
    variantId,
    createdAt: { $gte: windowStart, $lte: now },
    // Defensive: ResultsReporter (post-fix) skips fixture writes
    // entirely, so this matches nothing for new data. Catches any
    // legacy rows from before the reporter fix landed.
    testFile: { $not: FIXTURE_PATH_REGEX },
  }
  if (runTypeFilter !== 'all') {
    baseMatch.runType = runTypeFilter
  }
  if (suiteRunIds) {
    baseMatch.runId = { $in: suiteRunIds }
  }

  const runIdEntries = await TestExecution.aggregate<{
    _id: string
    latestCreatedAt: Date
  }>(
    [
      { $match: baseMatch },
      {
        $group: {
          _id: '$runId',
          latestCreatedAt: { $max: '$createdAt' },
        },
      },
      { $sort: { latestCreatedAt: -1 } },
      { $limit: runLimit },
    ],
    { allowDiskUse: true },
  )

  // Early exit — no runs in window.
  if (runIdEntries.length === 0) {
    return emptyResponse(variantId, windowMs, runTypeFilter)
  }

  // Global run ordering: newest-first. The partition's `run[0]` is
  // `runOrder[0]`; `run[1]` is `runOrder[1]` — both indexed across
  // the variant, not per-test.
  const runOrder: string[] = runIdEntries.map(e => e._id)
  const runIndexById = new Map<string, number>(
    runOrder.map((id, idx) => [id, idx] as const),
  )
  const latestRunId = runOrder[0] ?? null
  const priorRunId = runOrder[1] ?? null

  // ── 1b. Pull ALL TestExecution rows for those runIds. ────────────
  //
  // `$match` rides the same index as Stage 1 to prune by workspace
  // + variant + createdAt, then filters to the runId allow-list.
  // No row-level $limit — the allow-list already bounds the result
  // set (limit × tests-per-run). $lookup joins TestScript._id →
  // testScriptId. `let` + `$expr` so the join handles
  // `testScriptId: null` cleanly (no spurious match against null).
  //
  // We deliberately don't $group in Mongo — the partition logic is
  // easier to read in JS, and the row count is bounded by the
  // Stage 1 allow-list.
  const runRowMatch: Record<string, unknown> = {
    workspaceId,
    variantId,
    runId: { $in: runOrder },
  }
  // Echo the createdAt window and runType filter on Stage 2 too —
  // belt-and-suspenders: the runIds came from Stage 1's filtered
  // set, but enforcing here again means an unexpected runId
  // collision (very unlikely; runIds are UUIDs) can't smuggle in
  // out-of-window rows.
  runRowMatch.createdAt = { $gte: windowStart, $lte: now }
  runRowMatch.testFile = { $not: FIXTURE_PATH_REGEX }
  // Triage follows each test across runs, so its first data row only.
  Object.assign(runRowMatch, FIRST_ROW_ONLY)
  if (runTypeFilter !== 'all') {
    runRowMatch.runType = runTypeFilter
  }

  const rows = await TestExecution.aggregate<TriageRow>(
    [
      { $match: runRowMatch },
      { $sort: { createdAt: -1 } },
      {
        $lookup: {
          from: 'testscripts',
          let: { sid: '$testScriptId' },
          pipeline: [
            { $match: { $expr: { $eq: ['$_id', '$$sid'] } } },
            { $project: { _id: 0, testCaseId: 1 } },
          ],
          as: 'script',
        },
      },
      {
        $addFields: {
          testCaseId: {
            $ifNull: [{ $arrayElemAt: ['$script.testCaseId', 0] }, null],
          },
        },
      },
      {
        $project: {
          _id: 1,
          runId: 1,
          createdAt: 1,
          testName: 1,
          testFile: 1,
          status: 1,
          errorType: 1,
          errorMessage: 1,
          testScriptId: 1,
          testCaseId: 1,
        },
      },
    ],
    { allowDiskUse: true },
  )

  // Defense-in-depth: rows could conceivably be empty if every run
  // in the allow-list was deleted between Stage 1 and Stage 2.
  // Same shape as the no-runs branch above.
  if (rows.length === 0) {
    return emptyResponse(variantId, windowMs, runTypeFilter)
  }

  // ── 3. Group rows by identity key. ───────────────────────────────
  //
  // Identity key:
  //   - `testCaseId` (joined from TestScript) when present
  //   - `(testFile ?? '', testName)` fallback when null
  //
  // The fallback uses a delimiter that can't appear in either part
  // (`\x00`) so two tests with the same name in different files
  // don't collide.
  const groups = new Map<string, TriageRow[]>()
  for (const r of rows) {
    const key = identityKey(r)
    let group = groups.get(key)
    if (!group) {
      group = []
      groups.set(key, group)
    }
    group.push(r)
  }

  // ── 4. Classify each group into a bucket. ────────────────────────
  //
  // Each group is already newest-first because the rows themselves
  // are sorted newest-first and grouping is order-preserving.
  const entriesByBucket: TriageBuckets = {
    newFailures: [],
    persistentFailures: [],
    flaky: [],
    skipped: [],
    resolved: [],
    all: [],
  }

  for (const groupRows of groups.values()) {
    const entry = classifyGroup(groupRows, runIndexById, latestRunId, priorRunId)
    if (entry.activeBucket) {
      entriesByBucket[entry.activeBucket].push(entry.entry)
    }
    entriesByBucket.all.push(entry.entry)
  }

  // ── 5. Sort each bucket per the spec. ────────────────────────────
  sortBucket(entriesByBucket.newFailures, 'firstFailedRunIndex')
  sortBucket(entriesByBucket.persistentFailures, 'firstFailedRunIndex')
  sortBucket(entriesByBucket.flaky, 'firstFailedRunIndex')
  entriesByBucket.skipped.sort((a, b) => a.testName.localeCompare(b.testName))
  entriesByBucket.resolved.sort((a, b) => a.streakLength - b.streakLength)
  entriesByBucket.all.sort((a, b) => a.testName.localeCompare(b.testName))

  // ── 6. Paginate. ─────────────────────────────────────────────────
  const buckets: TriageBuckets = {
    newFailures: [],
    persistentFailures: [],
    flaky: [],
    skipped: [],
    resolved: [],
    all: [],
  }
  const bucketMeta: Record<TriageBucketKey, TriageBucketMeta> = {
    newFailures: { total: 0, returned: 0 },
    persistentFailures: { total: 0, returned: 0 },
    flaky: { total: 0, returned: 0 },
    skipped: { total: 0, returned: 0 },
    resolved: { total: 0, returned: 0 },
    all: { total: 0, returned: 0 },
  }

  for (const bk of VALID_TRIAGE_BUCKETS) {
    const full = entriesByBucket[bk]
    bucketMeta[bk].total = full.length
    if (opts.bucket !== undefined && opts.bucket !== bk) {
      // When a specific bucket is requested, leave the others
      // empty and report `total` only — the frontend already
      // has the other buckets' totals from a prior call.
      continue
    }
    const start = opts.bucket === bk && decodedCursor
      ? findCursorStart(full, decodedCursor)
      : 0
    const slice = full.slice(start, start + bucketLimit)
    buckets[bk] = slice
    bucketMeta[bk].returned = slice.length
    if (start + slice.length < full.length) {
      const last = slice[slice.length - 1]
      if (last) {
        bucketMeta[bk].nextCursor = encodeCursor(cursorPayloadFor(last))
      }
    }
  }

  return {
    variantId,
    windowMs,
    runType: runTypeFilter,
    runsConsidered: runOrder.length,
    latestRunId,
    buckets,
    bucketMeta,
  }
}

// ── Identity key + classifier ───────────────────────────────────────

function identityKey(r: TriageRow): string {
  if (r.testCaseId) return `c:${r.testCaseId}`
  // testFile may be undefined for very old docs; use empty string
  // so the delimiter still parses unambiguously. Two tests with
  // the same name in different files won't collide; two tests
  // with the same name and no testFile *will* — but that's a
  // pre-existing data shape we can't disambiguate.
  return `n:${r.testFile ?? ''}\x00${r.testName}`
}

interface ClassificationResult {
  entry: TriageEntry
  /** Which active bucket this entry lands in (`null` when it's
   * only in `all`). */
  activeBucket: Exclude<TriageBucketKey, 'all'> | null
}

function classifyGroup(
  rows: TriageRow[],
  runIndexById: Map<string, number>,
  latestRunId: string | null,
  priorRunId: string | null,
): ClassificationResult {
  const newestRow = rows[0]
  if (!newestRow) {
    // Should be impossible — groups are seeded from rows — but
    // TypeScript can't prove it.
    throw new Error('classifyGroup called with empty group')
  }

  // ── Anchor against the GLOBAL latest/prior run, not the test's
  // per-group rows[0]/rows[1]. A test absent from `latestRunId` is
  // ineligible for active buckets (it lands in `all` only) —
  // anchoring against the test's newest row would mistakenly place
  // tests-from-older-runs into the active panels.
  const run0 = latestRunId
    ? rows.find(r => r.runId === latestRunId)
    : undefined
  const run1 = priorRunId
    ? rows.find(r => r.runId === priorRunId)
    : undefined

  // The entry's display fields (status, errorPreview, testScriptId,
  // testFile, etc.) come from `run0` when the test is in the latest
  // run, falling back to `newestRow` so we still surface the test's
  // last-known state when it's absent from `latestRunId`.
  const display = run0 ?? newestRow

  const usedFallback = display.testCaseId === null
  const groupKey = identityKey(display)

  // Count failures / passes (skips excluded from flakeRate denom).
  let failures = 0
  let passes = 0
  let skips = 0
  let firstFailedRunIndex: number | undefined
  let firstFailedRunId: string | undefined
  const scriptIds = new Set<string>()

  for (const r of rows) {
    if (r.testScriptId) scriptIds.add(r.testScriptId)
    if (FAILING.has(r.status)) {
      failures++
      const idx = runIndexById.get(r.runId)
      if (idx !== undefined && (firstFailedRunIndex === undefined || idx < firstFailedRunIndex)) {
        firstFailedRunIndex = idx
        firstFailedRunId = r.runId
      }
    } else if (r.status === 'passed') {
      passes++
    } else if (r.status === 'skipped') {
      skips++
    }
  }

  // last12Outcomes + last12RunIds: oldest-first slice of the newest
  // 12 outcomes. Source rows are newest-first; reverse the leading
  // slice once to get newest-last per the spec, then derive both
  // arrays from the same slice so they stay strictly aligned 1:1.
  const recent = rows.slice(0, LAST_OUTCOMES_LIMIT).reverse()
  const last12Outcomes: Outcome[] = recent.map(r => reduceStatus(r.status))
  const last12RunIds: string[] = recent.map(r => r.runId)

  // Streaks from latest backward. We compute these over the test's
  // per-group rows (newest-first) — a test absent from a global run
  // is "no signal" for streak purposes, not an automatic break.
  // Persistent / Resolved gating already requires `run0`/`run1`
  // presence above, so streak misreads on the inactive-buckets path
  // don't leak into placement.
  let failingStreak = 0
  for (const r of rows) {
    if (FAILING.has(r.status)) failingStreak++
    else break
  }
  let passingStreak = 0
  for (const r of rows) {
    if (r.status === 'passed') passingStreak++
    else break
  }

  // Precedence:
  //   1. Skipped — run[0] is skipped
  //   2. New Failures — run[0] failing, run[1] passing or absent
  //   3. Persistent — run[0] failing, run[1] failing
  //   4. Flaky — run[0] passing, flakeRate ≥ 5%, not in Resolved
  //   5. Resolved — at least one failure in window, last K=3 pass
  //
  // Eligibility for any active bucket requires a row in
  // `latestRunId` (`run0` defined). Tests absent from the latest
  // run fall through to `all` only.
  let activeBucket: Exclude<TriageBucketKey, 'all'> | null = null
  let streakLength = 0
  let flakeRate: number | undefined

  const denom = failures + passes
  const computedFlakeRate = denom > 0 ? failures / denom : 0

  if (run0 !== undefined) {
    if (run0.status === 'skipped') {
      activeBucket = 'skipped'
    } else if (FAILING.has(run0.status)) {
      const priorFailing = run1 ? FAILING.has(run1.status) : false
      if (priorFailing) {
        activeBucket = 'persistentFailures'
        streakLength = failingStreak
      } else {
        // run1 passing OR absent — both count as "new".
        activeBucket = 'newFailures'
        streakLength = failingStreak // 1 by definition, but echo it
      }
    } else if (run0.status === 'passed') {
      // Resolved gates: at least one failure in window AND the most
      // recent K runs all pass. We check Resolved BEFORE Flaky per
      // the precedence rule ("not already in Resolved").
      if (failures > 0 && passingStreak >= TRIAGE_RESOLVED_STREAK_K) {
        activeBucket = 'resolved'
        streakLength = passingStreak
      } else if (computedFlakeRate >= TRIAGE_FLAKE_RATE_FLOOR) {
        activeBucket = 'flaky'
        flakeRate = computedFlakeRate
      }
    }
  }

  // errorPreview: truncated errorMessage from the displayed row
  // when it's failing. For tests in the latest run this is `run0`;
  // for tests absent from latest run this is the test's most-recent
  // (older) row — same row that supplies `status` so the surfaces
  // stay consistent.
  //
  // Strip ANSI on read (defense in depth): historical TestExecution
  // rows persisted before the write-side strip landed still carry
  // raw Playwright color/cursor escapes; without this the preview
  // renders as unreadable noise in the customer-facing Triage list.
  const errorPreview = FAILING.has(display.status) && display.errorMessage
    ? truncateString(stripAnsi(display.errorMessage), FAILURE_SUMMARY_MESSAGE_PREVIEW_CHARS)
    : undefined

  const entry: TriageEntry = {
    testCaseId: display.testCaseId,
    testName: display.testName,
    status: display.status,
    streakLength,
    last12Outcomes,
    last12RunIds,
    scriptRewrites: scriptIds.size,
    ...(display.testScriptId ? { testScriptId: display.testScriptId } : {}),
    ...(display.testFile ? { testFile: display.testFile } : {}),
    ...(usedFallback ? { identityFallback: 'name' as const } : {}),
    ...(display.errorType ? { errorType: display.errorType } : {}),
    ...(errorPreview ? { errorPreview } : {}),
    ...(firstFailedRunIndex !== undefined ? { firstFailedRunIndex } : {}),
    ...(firstFailedRunId !== undefined ? { firstFailedRunId } : {}),
    ...(flakeRate !== undefined ? { flakeRate } : {}),
  }
  // Reference groupKey to silence lint — we intentionally don't
  // serialize it (it's an in-process derived key, not part of the
  // wire contract — clients reconstruct from testCaseId or the
  // identity fallback).
  void groupKey

  return { entry, activeBucket }
}

// ── Sort + paginate ─────────────────────────────────────────────────

/**
 * Sort by `firstFailedRunIndex` ascending — most recently broken
 * first. Entries without a `firstFailedRunIndex` (shouldn't happen
 * in the failure-related buckets, but defensive) sort to the end.
 */
function sortBucket(arr: TriageEntry[], _key: 'firstFailedRunIndex'): void {
  arr.sort((a, b) => {
    const ai = a.firstFailedRunIndex ?? Number.MAX_SAFE_INTEGER
    const bi = b.firstFailedRunIndex ?? Number.MAX_SAFE_INTEGER
    if (ai !== bi) return ai - bi
    return a.testName.localeCompare(b.testName)
  })
}

/**
 * Cursor payload — discriminated union so legacy fallback entries
 * (`testCaseId: null`) carry an unambiguous identity. Without the
 * `(testFile, testName)` shape, two fallback entries with
 * `testCaseId: null` would collide under pagination — page 2's
 * starting position would match the FIRST such entry, skipping or
 * duplicating one.
 */
type CursorPayload =
  | { kind: 'id'; testCaseId: string }
  | { kind: 'name'; testFile: string | null; testName: string }

function cursorPayloadFor(entry: TriageEntry): CursorPayload {
  if (entry.testCaseId !== null) {
    return { kind: 'id', testCaseId: entry.testCaseId }
  }
  return {
    kind: 'name',
    testFile: entry.testFile ?? null,
    testName: entry.testName,
  }
}

function encodeCursor(p: CursorPayload): string {
  return Buffer.from(JSON.stringify(p), 'utf8').toString('base64')
}

function decodeCursor(raw: string): CursorPayload {
  try {
    const json = Buffer.from(raw, 'base64').toString('utf8')
    const parsed = JSON.parse(json) as { kind?: unknown } & Record<string, unknown>
    if (parsed.kind === 'id') {
      if (typeof parsed.testCaseId !== 'string') {
        throw new TriageInvalidCursorError(
          `Cursor of kind 'id' missing required 'testCaseId'`,
        )
      }
      return { kind: 'id', testCaseId: parsed.testCaseId }
    }
    if (parsed.kind === 'name') {
      if (typeof parsed.testName !== 'string') {
        throw new TriageInvalidCursorError(
          `Cursor of kind 'name' missing required 'testName'`,
        )
      }
      if (parsed.testFile !== null && typeof parsed.testFile !== 'string') {
        throw new TriageInvalidCursorError(
          `Cursor of kind 'name' has invalid 'testFile' (must be string or null)`,
        )
      }
      return {
        kind: 'name',
        testFile: parsed.testFile as string | null,
        testName: parsed.testName,
      }
    }
    throw new TriageInvalidCursorError(
      `Cursor has unknown kind '${String(parsed.kind)}' — must be 'id' or 'name'`,
    )
  } catch (err) {
    if (err instanceof TriageInvalidCursorError) throw err
    throw new TriageInvalidCursorError(
      `Could not decode cursor: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/**
 * Find the index AFTER the entry the cursor points at. Matches on
 * whichever identity shape the cursor carries:
 *
 *   - kind: 'id'   → `testCaseId` equality.
 *   - kind: 'name' → `(testFile, testName)` equality (testFile
 *                    normalized to `null` so undefined/null match).
 *
 * Returns `0` when the cursor doesn't match — degrades to "start
 * from the beginning" rather than 400ing. This matches the
 * semantic that a cursor is a *hint*, not a strict pointer; if the
 * underlying data shifted out from under the cursor (the entry
 * scrolled out of window) the client can still get the rest.
 */
function findCursorStart(
  entries: TriageEntry[],
  cursor: CursorPayload,
): number {
  const idx = entries.findIndex(e => {
    if (cursor.kind === 'id') {
      return e.testCaseId === cursor.testCaseId
    }
    // kind: 'name' — match a fallback entry by its identity tuple.
    if (e.testCaseId !== null) return false
    const entryFile = e.testFile ?? null
    return entryFile === cursor.testFile && e.testName === cursor.testName
  })
  if (idx === -1) return 0
  return idx + 1
}

// ── Empty-response helper ───────────────────────────────────────────

function emptyResponse(
  variantId: string,
  windowMs: number,
  runType: RunTypeFilter,
): TriageResponse {
  return {
    variantId,
    windowMs,
    runType,
    runsConsidered: 0,
    latestRunId: null,
    buckets: {
      newFailures: [],
      persistentFailures: [],
      flaky: [],
      skipped: [],
      resolved: [],
      all: [],
    },
    bucketMeta: {
      newFailures: { total: 0, returned: 0 },
      persistentFailures: { total: 0, returned: 0 },
      flaky: { total: 0, returned: 0 },
      skipped: { total: 0, returned: 0 },
      resolved: { total: 0, returned: 0 },
      all: { total: 0, returned: 0 },
    },
  }
}

// Re-export the RunType type so consumers don't need a second import
// path. Mirrors what the other reporting modules do.
export type { RunType }
