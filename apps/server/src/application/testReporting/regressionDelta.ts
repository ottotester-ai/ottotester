/**
 * Regression-delta query — compare a run to the immediately prior
 * run on the same variant, classifying each test by status transition.
 *
 * ── "Prior run" definition ────────────────────────────────────────
 * The prior run is the **most recent `RunExecutionSummary` for the
 * same `(workspaceId, variantId)` whose `createdAt` is strictly less
 * than the current run's `createdAt`**. We do NOT filter by success —
 * the brief calls it "prior successful run" in one paragraph and
 * "the prior run" in the next, and the `persistentlyFailing` bucket
 * is only computable when the prior run had failures. Filtering to
 * "prior successful" would make `persistentlyFailing` always empty,
 * which can't be the intent.
 *
 * Build-tag-filtered comparison ("compare against last run with same
 * buildTag") is intentionally out-of-scope for v1 — the dashboard
 * doesn't show buildTag selectors yet. A follow-up
 * issue can add `?priorBuildTag=...` to this endpoint.
 *
 * ── Status transition matrix ──────────────────────────────────────
 * Each test present in either the current OR prior run is classified:
 *
 *   prior      current      bucket
 *   ─────      ───────      ──────
 *   passed     passed       (omitted — no regression signal)
 *   passed     failed/*     newlyFailing
 *   failed/*   passed       newlyPassing
 *   failed/*   failed/*     persistentlyFailing
 *   any        any (other)  flipped (catch-all for skipped↔passed etc.)
 *   absent     any failing  newlyFailing (treat-as-prior-passed)
 *   absent     passed       (omitted — first appearance, not a regression)
 *   any        absent       (omitted — test deleted, surfaces elsewhere)
 *
 * "failed/*" means any of `failed | timedOut | interrupted` —
 * Playwright distinguishes these but for regression-delta purposes a
 * timeout is still a failure transition. "skipped" is treated as
 * neither failing nor passing — transitions involving skipped land
 * in `flipped`.
 *
 * ── `runsFailedInARow` computation ────────────────────────────────
 * For each test in `persistentlyFailing`, we walk back from the
 * current run inclusive over the variant's last `PERSISTENT_FAILURE_
 * LOOKBACK` (20) runs, counting consecutive failing executions until
 * we hit a non-failure (passed/skipped) or run out of history.
 *
 * Single Mongo trip after the two run lookups: aggregate over
 * `TestExecution` matching `(variantId, testName ∈ persistentSet,
 * runId ∈ recentRunIds)`, then group by testName + bucket by run.
 *
 * ── Index usage ───────────────────────────────────────────────────
 *   - Prior-run lookup: `RunExecutionSummary { workspaceId: 1,
 *     variantId: 1, createdAt: -1 }` — same compound index trends use.
 *   - Current/prior run tests: `TestExecution { runId: 1, testFile: 1, testName: 1 }`
 *     (the unique guard index doubles as a query covering index for
 *     `runId`-only matches).
 *   - Lookback runs (for runsFailedInARow): same trend index on
 *     RunExecutionSummary, returns the last N runIds.
 *   - Lookback test rows: `TestExecution { runId: 1, testFile: 1, testName: 1 }`
 *     — Mongo's $in expansion uses the index for each runId.
 *
 * ── Workspace scoping ─────────────────────────────────────────────
 * Every Mongo call's first `$match` includes `workspaceId`. The
 * current run lookup also guards via `workspaceId` (defense-in-depth —
 * the route handler already verified workspace membership for this
 * runId, but the query enforces it again so a misconfigured caller
 * can't cross workspaces).
 */

import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import {
  TestExecution,
  type TestExecutionStatus,
  type RunType,
} from '@server/db/models/TestExecution.js'
import { FIXTURE_PATH_REGEX } from '@server/infrastructure/playwright/fixtureFilter.js'
import { FIRST_ROW_ONLY } from '@server/domain/testExecutions/index.js'
import {
  PERSISTENT_FAILURE_LOOKBACK,
  type FlippedTest,
  type NewlyFailingTest,
  type NewlyPassingTest,
  type PersistentlyFailingTest,
  type RegressionDeltaResponse,
} from './types.js'

export interface GetRegressionDeltaOptions {
  workspaceId: string
  runId: string
}

/**
 * Typed error thrown when the caller asks for a regression delta on a
 * discovery run. Route handlers catch this and return HTTP 400.
 * Discovery runs cannot have a meaningful regression-delta — the
 * planner emits different test sets each run, so a `(prior, current)`
 * status transition is ill-defined.
 */
export class RegressionDeltaNotApplicableError extends Error {
  readonly code = 'REGRESSION_DELTA_NOT_APPLICABLE'
  readonly runId: string
  readonly runType: RunType
  constructor(runId: string, runType: RunType) {
    super(`Regression delta is not meaningful for ${runType} runs (runId=${runId})`)
    this.runId = runId
    this.runType = runType
    this.name = 'RegressionDeltaNotApplicableError'
  }
}

/**
 * Set of statuses we treat as "failing" for transition purposes.
 * Exported so tests can reference the same set the production code
 * uses (no drift).
 */
export const FAILING_STATUSES: ReadonlySet<TestExecutionStatus> = new Set([
  'failed',
  'timedOut',
  'interrupted',
])

export function isFailing(s: TestExecutionStatus): boolean {
  return FAILING_STATUSES.has(s)
}

/** Lean projection of a TestExecution row used for delta comparison. */
interface DeltaTestRow {
  testName: string
  testScriptId?: string
  status: TestExecutionStatus
  errorType?: string
}

/** One test's place in both runs: its script and its title. Two files can
 * hold tests with one title, so the title alone would let one replace the
 * other. The spec file can't be used instead: it's saved as a full path,
 * and each run has its own folder. */
function deltaKeyOf(r: DeltaTestRow): string {
  return `${r.testScriptId ?? ''}\u0000${r.testName}`
}

interface PriorRunMeta {
  runId: string
  createdAt: Date
}

/**
 * Compute the regression delta for a run.
 *
 * Returns empty buckets (and `priorRunId: null`) when this is the
 * first run on the variant — same shape as the brief's "no prior"
 * edge case. Returns `null` when the run itself is not found in the
 * workspace (caller should 404).
 *
 * Throws `RegressionDeltaNotApplicableError` when the target run is a
 * discovery run — the route handler converts that to HTTP 400.
 * Discovery runs cannot have a meaningful regression-delta because the
 * planner emits a different test set on each run.
 */
export async function getRegressionDelta(
  opts: GetRegressionDeltaOptions,
): Promise<RegressionDeltaResponse | null> {
  const { workspaceId, runId } = opts

  // 1. Look up the current run's summary doc (for its createdAt and
  //    to confirm workspace membership at the query layer).
  const currentSummary = await RunExecutionSummary.findOne(
    { workspaceId, runId },
    { _id: 0, runId: 1, variantId: 1, createdAt: 1, runType: 1 },
  ).lean<{ runId: string; variantId: string; createdAt: Date; runType: RunType } | null>()

  if (!currentSummary) return null

  // 1a. Discovery runs can't have a meaningful regression delta —
  //     each discovery run plans a fresh test set, so cross-run
  //     classification ("newly failing" vs "newly passing") is
  //     ill-defined. Route handler maps the typed error to 400.
  if (currentSummary.runType === 'discovery') {
    throw new RegressionDeltaNotApplicableError(runId, 'discovery')
  }

  // 2. Find the immediately prior run on this variant by createdAt.
  //    Uses the {workspaceId, variantId, createdAt: -1} index.
  //
  //    Filter the prior-run lookup to `runType: 'replay'` so a
  //    discovery run between two replays doesn't get used as the
  //    comparison baseline. The current run is also replay
  //    (we just rejected discovery above), and the comparison only
  //    makes sense between same-kind runs.
  const priorRunDoc = await RunExecutionSummary.findOne(
    {
      workspaceId,
      variantId: currentSummary.variantId,
      runType: 'replay',
      createdAt: { $lt: currentSummary.createdAt },
    },
    { _id: 0, runId: 1, createdAt: 1 },
  )
    .sort({ createdAt: -1 })
    .lean<PriorRunMeta | null>()

  // No prior run — first run on this variant. Return empty buckets
  // per the brief's edge case.
  if (!priorRunDoc) {
    return {
      runId,
      runType: currentSummary.runType,
      priorRunId: null,
      newlyFailing: [],
      newlyPassing: [],
      persistentlyFailing: [],
      flipped: [],
    }
  }

  // 3. Pull both runs' TestExecution rows in parallel — one query per
  //    run, on the unique index's leading `runId`. Both queries also include
  //    `workspaceId` at the $match for defense-in-depth.
  const [currentRows, priorRows] = await Promise.all([
    fetchDeltaRows(workspaceId, runId),
    fetchDeltaRows(workspaceId, priorRunDoc.runId),
  ])

  // 4. Build {script and title → row} maps (`deltaKeyOf`). Two passes so we don't conflate
  //    iteration of one map with mutation of the other.
  const currentByName = new Map<string, DeltaTestRow>()
  for (const r of currentRows) currentByName.set(deltaKeyOf(r), r)
  const priorByName = new Map<string, DeltaTestRow>()
  for (const r of priorRows) priorByName.set(deltaKeyOf(r), r)

  // 5. Classify each test present in either map.
  const newlyFailing: NewlyFailingTest[] = []
  const newlyPassing: NewlyPassingTest[] = []
  const persistentlyFailingNames: Array<{ testName: string; errorType?: string }> = []
  const flipped: FlippedTest[] = []

  const seen = new Set<string>()
  for (const [key, cur] of currentByName) {
    seen.add(key)
    const prior = priorByName.get(key)
    classifyTransition(cur.testName, cur, prior, {
      newlyFailing,
      newlyPassing,
      persistentlyFailingNames,
      flipped,
    })
  }
  for (const [name, prior] of priorByName) {
    if (seen.has(name)) continue
    // Test absent in current — we don't surface "removed" here. The
    // dashboard's catalog-diff view (not in v1) is where deletes belong.
    void prior
  }

  // 6. For persistently-failing tests, compute `runsFailedInARow` by
  //    walking back over the variant's recent runs.
  const persistentlyFailing = await annotateRunsFailedInARow(
    workspaceId,
    currentSummary.variantId,
    currentSummary.createdAt,
    persistentlyFailingNames,
  )

  return {
    runId,
    runType: currentSummary.runType,
    priorRunId: priorRunDoc.runId,
    newlyFailing,
    newlyPassing,
    persistentlyFailing,
    flipped,
  }
}

/**
 * Fetch the `{testName, status, errorType}` projection of every
 * TestExecution for a run. Workspace-scoped at the first $match for
 * defense-in-depth.
 *
 * Index: `TestExecution { runId: 1, testFile: 1, testName: 1 }` (the unique guard
 * doubles as a covering index for this projection — only one IXSCAN,
 * no FETCH).
 */
async function fetchDeltaRows(
  workspaceId: string,
  runId: string,
): Promise<DeltaTestRow[]> {
  return TestExecution.aggregate<DeltaTestRow>([
    {
      $match: {
        workspaceId,
        runId,
        // Defense-in-depth — see ResultsReporter for the write-time fix.
        testFile: { $not: FIXTURE_PATH_REGEX },
        // Run against run, so each test's first data row only.
        ...FIRST_ROW_ONLY,
      },
    },
    {
      $project: {
        _id: 0,
        testName: 1,
        testScriptId: 1,
        status: 1,
        errorType: 1,
      },
    },
  ])
}

/**
 * Categorize a single test's `(prior, current)` status pair into the
 * right bucket. Pure function — mutates the bucket arrays passed in.
 * Exported only via the classifier so the calling loop reads clean.
 */
function classifyTransition(
  testName: string,
  current: DeltaTestRow,
  prior: DeltaTestRow | undefined,
  buckets: {
    newlyFailing: NewlyFailingTest[]
    newlyPassing: NewlyPassingTest[]
    persistentlyFailingNames: Array<{ testName: string; errorType?: string }>
    flipped: FlippedTest[]
  },
): void {
  const curFailing = isFailing(current.status)
  const curPassing = current.status === 'passed'

  // No prior — first appearance of this test name.
  if (!prior) {
    if (curFailing) {
      buckets.newlyFailing.push({
        testName,
        currentStatus: current.status,
        ...(current.errorType ? { errorType: current.errorType } : {}),
        priorStatus: 'passed',
      })
    }
    // First-appearance passes / skips are not "regressions" — omit.
    return
  }

  const priorFailing = isFailing(prior.status)
  const priorPassing = prior.status === 'passed'

  // passed → passed: no signal.
  if (priorPassing && curPassing) return

  // passed → failed/timedOut/interrupted: newlyFailing.
  if (priorPassing && curFailing) {
    buckets.newlyFailing.push({
      testName,
      currentStatus: current.status,
      ...(current.errorType ? { errorType: current.errorType } : {}),
      priorStatus: 'passed',
    })
    return
  }

  // failed/* → passed: newlyPassing.
  if (priorFailing && curPassing) {
    buckets.newlyPassing.push({
      testName,
      currentStatus: 'passed',
      priorStatus: prior.status,
      ...(prior.errorType ? { priorErrorType: prior.errorType } : {}),
    })
    return
  }

  // failed/* → failed/*: persistentlyFailing.
  if (priorFailing && curFailing) {
    buckets.persistentlyFailingNames.push({
      testName,
      ...(current.errorType ? { errorType: current.errorType } : {}),
    })
    return
  }

  // Everything else (skipped↔passed, skipped↔failed, etc.) — flipped.
  buckets.flipped.push({
    testName,
    currentStatus: current.status,
    priorStatus: prior.status,
  })
}

/**
 * For each persistently-failing test, walk back over the variant's
 * recent runs and count the streak of consecutive failures.
 *
 * Two queries:
 *   - Pull the last `PERSISTENT_FAILURE_LOOKBACK` runIds in descending
 *     `createdAt` order (uses the trend index).
 *   - Pull all `TestExecution { runId ∈ recentRunIds, testName ∈
 *     persistentNames }` rows (uses `{ runId: 1, testFile: 1, testName: 1 }`).
 *
 * Then in-process: for each testName, walk the runIds newest-first,
 * incrementing the streak while the status is failing, stopping on
 * the first non-failure or missing entry.
 */
async function annotateRunsFailedInARow(
  workspaceId: string,
  variantId: string,
  upToCreatedAt: Date,
  names: Array<{ testName: string; errorType?: string }>,
): Promise<PersistentlyFailingTest[]> {
  if (names.length === 0) return []

  // 1. Last N runIds for the variant, newest-first (including the
  //    current run, since `upToCreatedAt` is inclusive via $lte).
  //    `runType: 'replay'` filter — the streak walk is meaningful
  //    only over same-kind runs. A discovery run mixed into the walk
  //    would either be missing the test name (breaks the streak by
  //    accident) or have it with a different intent (planner asserting
  //    something else); either way the streak count would lie.
  const recentRuns = await RunExecutionSummary.aggregate<{ runId: string }>([
    {
      $match: {
        workspaceId,
        variantId,
        runType: 'replay',
        createdAt: { $lte: upToCreatedAt },
      },
    },
    { $sort: { createdAt: -1 } },
    { $limit: PERSISTENT_FAILURE_LOOKBACK },
    { $project: { _id: 0, runId: 1 } },
  ])
  const recentRunIds = recentRuns.map(r => r.runId)

  // 2. All test rows for those runs matching the persistent names.
  const persistentNames = names.map(n => n.testName)
  const rows = await TestExecution.aggregate<{
    runId: string
    testName: string
    status: TestExecutionStatus
  }>([
    {
      $match: {
        workspaceId,
        runId: { $in: recentRunIds },
        testName: { $in: persistentNames },
        // Defense-in-depth — same as fetchDeltaRows above. Legacy
        // data (pre-ResultsReporter-fix) could carry a fixture row
        // that shares a `testName` with a real test across runs;
        // excluding fixture file paths here keeps the streak count
        // honest.
        testFile: { $not: FIXTURE_PATH_REGEX },
        // A streak counts runs, so each test's first data row only.
        ...FIRST_ROW_ONLY,
      },
    },
    { $project: { _id: 0, runId: 1, testName: 1, status: 1 } },
  ])

  // Index by {runId, testName} so the streak walk is O(1) per step.
  const statusByRunAndName = new Map<string, TestExecutionStatus>()
  for (const r of rows) {
    statusByRunAndName.set(`${r.runId}\x00${r.testName}`, r.status)
  }

  // 3. Walk back from newest run, counting consecutive failures.
  return names.map(n => {
    let streak = 0
    for (const runId of recentRunIds) {
      const status = statusByRunAndName.get(`${runId}\x00${n.testName}`)
      if (status && isFailing(status)) {
        streak++
      } else {
        // First non-failure (passed/skipped) or missing entry breaks
        // the streak. We could argue "missing means we should keep
        // looking back" but that's a different definition — v1 treats
        // missing as a stop signal because the test wasn't in that run.
        break
      }
    }
    return {
      testName: n.testName,
      ...(n.errorType ? { errorType: n.errorType } : {}),
      runsFailedInARow: streak,
    }
  })
}
