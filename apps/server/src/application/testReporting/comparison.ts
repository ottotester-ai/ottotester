/**
 * Comparison engine — diff test outcomes between two
 * "buckets" of runs so a user can answer "what changed between release
 * v2.2 and v2.3?" or "this week vs last week?" for a go/no-go call.
 *
 * ── What a bucket is ──────────────────────────────────────────────
 * A bucket is a *set* of runs, not a single run. The two buckets
 * differ on an `axis`:
 *   - `release` — bucket = every run on the variant tagged with a
 *     given `tags.release` value.
 *   - `date`    — bucket = every run on the variant whose `startedAt`
 *     falls in a date window.
 * `suite` is an optional FILTER applied equally to both buckets (one
 * `testSuiteId`), never an axis — see `types.ts`.
 *
 * Run resolution is delegated to `domain/testRuns/runRepository` —
 * `TestRun` (which owns both the tags and `startedAt`) belongs to that
 * module. Each finder returns the newest `COMPARISON_RUN_CAP` runs and
 * a `capped` flag.
 *
 * ── Test identity = `testScriptId` ────────────────────────────────
 * Tests are identified by `TestExecution.testScriptId` — the stable
 * per-test UUID stamped by the Playwright reporter. It survives
 * test renames and healer rewrites, and (unlike `testCaseId`) does not
 * couple the comparison to the AI planning lineage, so imported scripts
 * compare cleanly. `testName` is carried only for display;
 * `(testFile, testName)` is rejected outright — `testFile` is a
 * per-run worktree path that embeds the runId, useless across runs.
 *
 * This assumes one `test()` per `TestScript`, which holds for all
 * generated content. A multi-`test()` imported file would collapse its
 * inner tests onto one `testScriptId`; that is a known limit of imported
 * files, not this engine's to pre-solve.
 *
 * Legacy `TestExecution` rows with `testScriptId: null` (written before
 * the reporter stamped it, and un-backfillable) are excluded at the
 * `$match` — a release-tagged run is necessarily far newer than those
 * rows, so this excludes essentially nothing in practice.
 *
 * ── Per-bucket aggregation ────────────────────────────────────────
 * Within a bucket a `testScriptId` typically has one `TestExecution`
 * row per run. We collapse them:
 *   - `status` — LAST-RUN-WINS: the status from the newest run in the
 *     bucket that ran this test (newest by the run ordering the finder
 *     returns).
 *   - `flakeObserved` — true when the test was seen both passing and
 *     failing somewhere in the bucket's runs. Free from the same pass.
 *
 * ── The six-class diff ────────────────────────────────────────────
 * For each `testScriptId` in `A ∪ B`, "failing" is `isFailing(status)`
 * (shared with `regressionDelta` — `skipped` counts as not-failing):
 *
 *   in A   in B   failingA  failingB   class
 *   ────   ────   ────────  ────────   ─────
 *    ✓      ✓        no        yes      regressions
 *    ✓      ✓        yes       no       fixes
 *    ✓      ✓        no        no       stablePass
 *    ✓      ✓        yes       yes      stableFail
 *    ✗      ✓         –         –       added
 *    ✓      ✗         –         –       removed
 *
 * Each class is capped at `MAX_COMPARISON_ROWS_PER_CLASS` rows; the
 * `counts` map always reports the exact (uncapped) per-class total.
 *
 * ── Failure modes ─────────────────────────────────────────────────
 * An empty bucket (zero runs matched the release / window / suite)
 * throws `ComparisonEmptyBucketError`; the route maps it to HTTP 400.
 * A bucket with runs but zero comparable rows (e.g. all discovery, or
 * all legacy rows with no `testScriptId`) is NOT an error — it yields
 * a normal response where the other bucket's tests fall entirely into
 * `added`/`removed`.
 *
 * Runs are included regardless of `TestRun.status`: a `TestExecution`
 * row is written per-test at `onTestEnd`, so even a still-running run
 * contributes only finalized per-test outcomes — tests it has not yet
 * reached simply fall back to an older run in the bucket.
 *
 * ── Index usage ───────────────────────────────────────────────────
 *   - Run resolution: `TestRun {variantId, 'tags.release'}` (release)
 *     / `TestRun {variantId, startedAt}` (date) — see runRepository.
 *   - Row pull: `TestExecution {workspaceId, variantId, createdAt}`
 *     prefix prunes by workspace + variant; the `runId` $in (≤ 200
 *     ids) scans within.
 *
 * ── Workspace scoping ─────────────────────────────────────────────
 * `workspaceId` is threaded into the run finders and the row pull's
 * first `$match` — defense-in-depth, identical to the rest of the
 * testReporting module: a misconfigured route can never cross
 * workspaces even though the route middleware already gated entry.
 */

import {
  TestExecution,
  type TestExecutionStatus,
} from '@server/db/models/TestExecution.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'
import { FIRST_ROW_ONLY } from '@server/domain/testExecutions/index.js'
import {
  findRunsByReleaseTag,
  findRunsByDateWindow,
  type ComparisonBucketRuns,
} from '@server/domain/testRuns/runRepository.js'
import { isFailing } from './regressionDelta.js'
import {
  COMPARISON_CLASSES,
  COMPARISON_RUN_CAP,
  MAX_COMPARISON_ROWS_PER_CLASS,
  type ComparisonAxis,
  type ComparisonBucketMeta,
  type ComparisonClass,
  type ComparisonResponse,
  type ComparisonTestRow,
} from './types.js'

// ── Input ───────────────────────────────────────────────────────────

/** A `[from, to]` date window for the `date` axis. Inclusive both ends. */
export interface DateWindow {
  from: Date
  to: Date
}

/**
 * The axis-specific half of a comparison request — a discriminated
 * union on `axis`. `a` / `b` are the two buckets; `suiteId` (optional)
 * filters BOTH equally.
 */
export type ComparisonInput =
  | { axis: 'release'; a: string; b: string; suiteId?: string }
  | { axis: 'date'; a: DateWindow; b: DateWindow; suiteId?: string }

/** Full options for `getComparison` — workspace/variant scope plus the
 * axis-specific input. */
export type GetComparisonOptions = {
  workspaceId: string
  variantId: string
} & ComparisonInput

// ── Errors ──────────────────────────────────────────────────────────

/**
 * Thrown when a comparison bucket matched zero runs — the user picked
 * a release / date window / suite combination with no runs behind it.
 * The route handler maps this to HTTP 400 (it's a request the caller
 * can correct, not a server fault).
 */
export class ComparisonEmptyBucketError extends Error {
  readonly code = 'COMPARISON_EMPTY_BUCKET'
  /** Which bucket was empty — `'a'` is checked first. */
  readonly bucket: 'a' | 'b'
  constructor(bucket: 'a' | 'b', message: string) {
    super(message)
    this.bucket = bucket
    this.name = 'ComparisonEmptyBucketError'
  }
}

// ── Internal row + state shapes ─────────────────────────────────────

/** Lean projection of a `TestExecution` row used by the engine. The
 * `$match` guarantees `testScriptId` is non-null. */
interface ComparisonRow {
  runId: string
  testScriptId: string
  testName: string
  status: TestExecutionStatus
}

/** A `testScriptId`'s collapsed state within one bucket. */
interface BucketTestState {
  testScriptId: string
  /** From the last-run-wins row. */
  testName: string
  /** Last-run-wins status. */
  status: TestExecutionStatus
  /** `isFailing(status)` — precomputed for the diff. */
  failing: boolean
  /** Saw both a pass and a failure across the bucket's runs. */
  flakeObserved: boolean
}

// ── Engine ──────────────────────────────────────────────────────────

/**
 * Compute a release/date run comparison for a variant.
 *
 * Throws `ComparisonEmptyBucketError` when either bucket matched no
 * runs. Otherwise always returns a full `ComparisonResponse` — the six
 * classes are always present (possibly empty).
 */
export async function getComparison(
  opts: GetComparisonOptions,
): Promise<ComparisonResponse> {
  const { workspaceId, variantId, axis } = opts

  // 1. Resolve each bucket's run set — newest-first, capped.
  const [runsA, runsB] = await Promise.all([
    resolveBucketRuns(workspaceId, variantId, opts, 'a'),
    resolveBucketRuns(workspaceId, variantId, opts, 'b'),
  ])
  if (runsA.runs.length === 0) {
    throw new ComparisonEmptyBucketError('a', describeEmptyBucket(opts, 'a'))
  }
  if (runsB.runs.length === 0) {
    throw new ComparisonEmptyBucketError('b', describeEmptyBucket(opts, 'b'))
  }

  // 2. Pull every comparable TestExecution row for both buckets in one
  //    Mongo trip (the union of run ids — a run can be in both buckets
  //    only when two date windows overlap, which is allowed).
  const runIdsA = new Set(runsA.runs.map(r => r.runId))
  const runIdsB = new Set(runsB.runs.map(r => r.runId))
  const allRunIds = [...new Set([...runIdsA, ...runIdsB])]
  const rows = await fetchComparisonRows(workspaceId, variantId, allRunIds)

  // 3. Collapse each bucket to one state per testScriptId.
  const stateA = aggregateBucket(rows, runIdsA, runOrderIndex(runsA))
  const stateB = aggregateBucket(rows, runIdsB, runOrderIndex(runsB))

  // 4. Diff into the six classes.
  const { counts, rows: classRows } = diffBuckets(stateA, stateB)

  return {
    variantId,
    axis,
    suiteId: opts.suiteId ?? null,
    a: buildBucketMeta(opts, 'a', runsA, stateA.size),
    b: buildBucketMeta(opts, 'b', runsB, stateB.size),
    counts,
    rows: classRows,
  }
}

// ── Run resolution ──────────────────────────────────────────────────

/** Resolve one bucket's run set via the appropriate runRepository
 * finder for the request's axis. */
function resolveBucketRuns(
  workspaceId: string,
  variantId: string,
  opts: GetComparisonOptions,
  side: 'a' | 'b',
): Promise<ComparisonBucketRuns> {
  if (opts.axis === 'release') {
    return findRunsByReleaseTag({
      workspaceId,
      variantId,
      release: side === 'a' ? opts.a : opts.b,
      ...(opts.suiteId ? { suiteId: opts.suiteId } : {}),
      cap: COMPARISON_RUN_CAP,
    })
  }
  const window = side === 'a' ? opts.a : opts.b
  return findRunsByDateWindow({
    workspaceId,
    variantId,
    from: window.from,
    to: window.to,
    ...(opts.suiteId ? { suiteId: opts.suiteId } : {}),
    cap: COMPARISON_RUN_CAP,
  })
}

/** `runId → index` map (0 = newest) from a finder's newest-first list.
 * Drives last-run-wins: the smallest index for a testScriptId wins. */
function runOrderIndex(runs: ComparisonBucketRuns): Map<string, number> {
  const index = new Map<string, number>()
  runs.runs.forEach((r, i) => index.set(r.runId, i))
  return index
}

// ── Row pull ────────────────────────────────────────────────────────

/** Pull the `{runId, testScriptId, testName, status}` projection of
 * every comparable TestExecution row for the given runs. Excludes
 * discovery runs, fixture rows, and legacy null-`testScriptId` rows. */
async function fetchComparisonRows(
  workspaceId: string,
  variantId: string,
  runIds: string[],
): Promise<ComparisonRow[]> {
  if (runIds.length === 0) return []
  return TestExecution.aggregate<ComparisonRow>([
    {
      $match: {
        workspaceId,
        variantId,
        runId: { $in: runIds },
        // Comparison is a regression tool — only replay runs have a
        // stable test set. Discovery runs plan a fresh set each time.
        runType: 'replay',
        // Identity is testScriptId; require an actual string so a
        // legacy row whose testScriptId is null OR absent is excluded
        // ($type is unambiguous where $ne/$eq null semantics are not).
        // See the file header.
        testScriptId: { $type: 'string' },
        // Defense-in-depth — the post-fix reporter never writes fixture
        // rows, but legacy data might carry one.
        testFile: { $not: FIXTURE_PATH_REGEX },
        // Release against release, so each test's first data row only.
        ...FIRST_ROW_ONLY,
      },
    },
    {
      $project: {
        _id: 0,
        runId: 1,
        testScriptId: 1,
        testName: 1,
        status: 1,
      },
    },
  ])
}

// ── Per-bucket aggregation ──────────────────────────────────────────

/**
 * Collapse a bucket's rows to one `BucketTestState` per testScriptId:
 * last-run-wins status + `flakeObserved`. Rows whose runId is not in
 * this bucket are skipped (the row pool is the union of both buckets).
 */
function aggregateBucket(
  rows: ComparisonRow[],
  bucketRunIds: Set<string>,
  runIndex: Map<string, number>,
): Map<string, BucketTestState> {
  interface Acc {
    bestIndex: number
    bestRow: ComparisonRow
    sawPass: boolean
    sawFail: boolean
  }
  const acc = new Map<string, Acc>()

  for (const row of rows) {
    if (!bucketRunIds.has(row.runId)) continue
    const index = runIndex.get(row.runId)
    if (index === undefined) continue // defensive — bucketRunIds ⊆ runIndex

    const passing = row.status === 'passed'
    const failing = isFailing(row.status)
    const existing = acc.get(row.testScriptId)
    if (!existing) {
      acc.set(row.testScriptId, {
        bestIndex: index,
        bestRow: row,
        sawPass: passing,
        sawFail: failing,
      })
      continue
    }
    // Smaller index = newer run = last-run-wins for the display status.
    if (index < existing.bestIndex) {
      existing.bestIndex = index
      existing.bestRow = row
    }
    existing.sawPass ||= passing
    existing.sawFail ||= failing
  }

  const out = new Map<string, BucketTestState>()
  for (const [testScriptId, a] of acc) {
    out.set(testScriptId, {
      testScriptId,
      testName: a.bestRow.testName,
      status: a.bestRow.status,
      failing: isFailing(a.bestRow.status),
      flakeObserved: a.sawPass && a.sawFail,
    })
  }
  return out
}

// ── Diff ────────────────────────────────────────────────────────────

/** Classify a single testScriptId's `(A, B)` state pair. */
function classify(
  a: BucketTestState | undefined,
  b: BucketTestState | undefined,
): ComparisonClass {
  if (a && b) {
    if (!a.failing && b.failing) return 'regressions'
    if (a.failing && !b.failing) return 'fixes'
    if (a.failing && b.failing) return 'stableFail'
    return 'stablePass'
  }
  return a ? 'removed' : 'added'
}

/** Diff the two bucket states into the six classes — exact `counts`
 * plus per-class `rows` capped at `MAX_COMPARISON_ROWS_PER_CLASS`. */
function diffBuckets(
  stateA: Map<string, BucketTestState>,
  stateB: Map<string, BucketTestState>,
): {
  counts: Record<ComparisonClass, number>
  rows: Record<ComparisonClass, ComparisonTestRow[]>
} {
  const full: Record<ComparisonClass, ComparisonTestRow[]> = {
    regressions: [],
    fixes: [],
    stablePass: [],
    stableFail: [],
    added: [],
    removed: [],
  }

  const allIds = new Set<string>([...stateA.keys(), ...stateB.keys()])
  for (const testScriptId of allIds) {
    const a = stateA.get(testScriptId)
    const b = stateB.get(testScriptId)
    // At least one side is defined — testScriptId came from a ∪ b.
    const display = (b ?? a) as BucketTestState
    full[classify(a, b)].push({
      testScriptId,
      testName: display.testName,
      aStatus: a?.status ?? null,
      bStatus: b?.status ?? null,
      flakeA: a?.flakeObserved ?? false,
      flakeB: b?.flakeObserved ?? false,
    })
  }

  const counts = {} as Record<ComparisonClass, number>
  const rows = {} as Record<ComparisonClass, ComparisonTestRow[]>
  for (const cls of COMPARISON_CLASSES) {
    const list = full[cls]
    // Deterministic order — name, then testScriptId as a stable
    // tiebreak for two tests sharing a display name.
    list.sort(
      (x, y) =>
        x.testName.localeCompare(y.testName) ||
        x.testScriptId.localeCompare(y.testScriptId),
    )
    counts[cls] = list.length
    rows[cls] = list.slice(0, MAX_COMPARISON_ROWS_PER_CLASS)
  }
  return { counts, rows }
}

// ── Metadata ────────────────────────────────────────────────────────

/** Build one bucket's response metadata from its resolved run set. The
 * run list is non-empty here — `getComparison` already threw on empty. */
function buildBucketMeta(
  opts: GetComparisonOptions,
  side: 'a' | 'b',
  runs: ComparisonBucketRuns,
  testCount: number,
): ComparisonBucketMeta {
  const list = runs.runs // newest-first, non-empty
  const newest = list[0] as ComparisonBucketRuns['runs'][number]
  const oldest = list[list.length - 1] as ComparisonBucketRuns['runs'][number]
  const base: ComparisonBucketMeta = {
    runCount: list.length,
    testCount,
    capped: runs.capped,
    limit: COMPARISON_RUN_CAP,
    oldestIncludedAt: oldest.startedAt.toISOString(),
    newestIncludedAt: newest.startedAt.toISOString(),
  }
  if (opts.axis === 'release') {
    return { ...base, release: side === 'a' ? opts.a : opts.b }
  }
  const window = side === 'a' ? opts.a : opts.b
  return {
    ...base,
    windowFrom: window.from.toISOString(),
    windowTo: window.to.toISOString(),
  }
}

/** Human-readable detail for an empty-bucket error. */
function describeEmptyBucket(opts: GetComparisonOptions, side: 'a' | 'b'): string {
  const label = side.toUpperCase()
  const suiteSuffix = opts.suiteId ? ` (suite ${opts.suiteId})` : ''
  if (opts.axis === 'release') {
    const release = side === 'a' ? opts.a : opts.b
    return `Comparison bucket ${label} matched no runs — no runs on this variant are tagged release='${release}'${suiteSuffix}.`
  }
  const window = side === 'a' ? opts.a : opts.b
  return `Comparison bucket ${label} matched no runs between ${window.from.toISOString()} and ${window.to.toISOString()}${suiteSuffix}.`
}

// Re-export so route/consumers get the axis type from one place.
export type { ComparisonAxis }
