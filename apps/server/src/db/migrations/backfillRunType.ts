/**
 * Backfill `runType` on TestExecution + RunExecutionSummary docs.
 *
 * The schema has a required `runType: 'discovery' | 'replay'`
 * discriminator on the dashboard data plane. Existing docs (written by
 * the v1 reporter) lack the field. Mongoose strict-required validation
 * would reject any future write that tries to upsert with $set only and
 * relies on schema defaults — but more importantly, the dashboard's new
 * default filter would silently drop every older row from the
 * regression view (the $match on `runType: 'replay'` wouldn't hit them).
 *
 * Strategy
 * ────────
 * For every TestExecution / RunExecutionSummary missing `runType`, look
 * up the parent TestRun by runId and derive runType from the persisted
 * shape:
 *
 *   - `testSuiteId` present  → 'replay'  (explicit suite/replay path)
 *   - `testSuiteId` absent   → 'replay'  (conservative fallback per
 *                                          the issue brief — at worst a
 *                                          historical discovery run lands
 *                                          in the regression view, which
 *                                          beats hiding a real regression)
 *   - TestRun missing entirely (orphaned execution) → 'replay'
 *
 * NB: the brief proposes deriving from `TestRun.request.phases` (`'plan'`
 * → discovery), but that field is **not persisted** on the TestRun doc
 * — the request is the in-memory shape passed into the orchestrator at
 * run start. The only persisted discriminator on a completed run is
 * `testSuiteId`. Using it captures the load-bearing distinction (suite
 * mode is always replay); discovery vs other-replay distinctions in
 * legacy data are sacrificed for the conservative default. New runs
 * are stamped accurately at write time by the reporter.
 *
 * Idempotency
 * ───────────
 * Filter is `{ runType: { $exists: false } }`. Re-running after the
 * first pass reprocesses zero docs. `schemaVersion` is also bumped to 2
 * (was 1) for docs we touch; docs that already had the field — written
 * by the new reporter — already carry `schemaVersion: 2` and are
 * skipped.
 *
 * Logging
 * ───────
 * Logs once at start, once at end, plus per-collection counts. Operators
 * scanning boot logs can confirm what got migrated.
 */
import mongoose from 'mongoose'
import type { RunType } from '@server/db/models/TestExecution.js'

interface BackfillResult {
  testExecutionsStamped: number
  runSummariesStamped: number
}

/**
 * Look up `runType` for a given runId by inspecting the parent TestRun.
 *
 * Today every legacy doc lands in `'replay'` per the brief's fallback
 * rule: TestRun.request.phases isn't persisted, and the persisted
 * fields don't carry an unambiguous discovery marker. `testSuiteId`
 * presence positively confirms replay (suite mode); its absence could
 * be discovery OR another flavor of replay (resume-execute,
 * library-replay), so we default to `'replay'`.
 *
 * The function structure (cached, run-scoped lookup) is kept so a
 * follow-up that adds a persisted discriminator can branch here
 * without restructuring the migration. New runs are stamped
 * accurately by the reporter at write time.
 */
interface DeriveResult {
  runType: RunType
  /** True when no TestRun matched this runId (orphan TestExecution / summary). */
  orphan: boolean
}

async function deriveRunTypeForRun(
  testRunsCol: ReturnType<NonNullable<typeof mongoose.connection.db>['collection']>,
  runId: string,
  cache: Map<string, DeriveResult>,
): Promise<DeriveResult> {
  const cached = cache.get(runId)
  if (cached) return cached

  const run = await testRunsCol.findOne(
    { _id: runId as unknown as never },
    { projection: { _id: 0, testSuiteId: 1 } },
  )

  // Conservative bucket — see file header. Orphaned executions
  // (TestRun deleted) land here too: better the doc surface in the
  // regression view than hide a real regression behind a discovery
  // filter. `run.testSuiteId` is a positive replay signal but the
  // negation is not a positive discovery signal, so both branches
  // currently produce `'replay'`. The structure is kept so a
  // follow-up that adds a positive discovery marker (e.g. persisted
  // `request.phases`) can branch here.
  const result: DeriveResult = { runType: 'replay', orphan: !run }

  cache.set(runId, result)
  return result
}

export async function backfillRunType(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillRunType] mongoose.connection.db is undefined')

  const testExecutions = db.collection('testexecutions')
  const runSummaries = db.collection('runexecutionsummaries')
  const testRuns = db.collection('testruns')

  // Per-runId cache so we don't re-query the TestRun for each of the
  // dozens-to-hundreds of TestExecution rows in a single run.
  const runTypeCache = new Map<string, DeriveResult>()
  const orphanRunIds = new Set<string>()

  // ── TestExecutions ──────────────────────────────────────────────
  let testExecutionsStamped = 0
  const teCursor = testExecutions.find(
    { runType: { $exists: false } },
    { projection: { _id: 1, runId: 1 } },
  )
  for await (const doc of teCursor) {
    const runId = doc.runId as string
    const { runType, orphan } = await deriveRunTypeForRun(testRuns, runId, runTypeCache)
    if (orphan) orphanRunIds.add(runId)
    await testExecutions.updateOne(
      { _id: doc._id },
      { $set: { runType, schemaVersion: 2 } },
    )
    testExecutionsStamped++
  }
  if (testExecutionsStamped > 0) {
    log('info', `Stamped runType on ${testExecutionsStamped} TestExecution doc(s)`)
  }

  // ── RunExecutionSummaries ───────────────────────────────────────
  let runSummariesStamped = 0
  const rsCursor = runSummaries.find(
    { runType: { $exists: false } },
    { projection: { _id: 1, runId: 1 } },
  )
  for await (const doc of rsCursor) {
    const runId = doc.runId as string
    const { runType, orphan } = await deriveRunTypeForRun(testRuns, runId, runTypeCache)
    if (orphan) orphanRunIds.add(runId)
    await runSummaries.updateOne(
      { _id: doc._id },
      { $set: { runType, schemaVersion: 2 } },
    )
    runSummariesStamped++
  }
  if (runSummariesStamped > 0) {
    log('info', `Stamped runType on ${runSummariesStamped} RunExecutionSummary doc(s)`)
  }

  if (orphanRunIds.size > 0) {
    log('warn', `${orphanRunIds.size} unique runId(s) had no TestRun doc — defaulted to runType='replay'`)
  }

  return { testExecutionsStamped, runSummariesStamped }
}
