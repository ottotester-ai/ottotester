/**
 * Backfill `testScriptCount` on older `RunMetrics` docs.
 *
 * The field has existed on the rollup from the start but was
 * hardcoded to `0` there — a documented deferral. It is now populated at
 * materialization time from the count of scripts the run's generator
 * persisted. Every rollup written before that carries a zero.
 *
 * Why it matters: the Model Leaderboard reports cost PER TEST, and the
 * only denominator available was `testCaseCount` — which, despite the
 * name, counts tests that actually RAN. A generate-only run never starts
 * Playwright, so that count is 0 and the leaderboard discarded the run's
 * cost entirely, reporting "no model has both a quality score and a
 * cost" while quality scores displayed normally beside it. Those runs are
 * exactly what an operator produces when comparing generators, so the
 * chart was blind to its own main use case.
 *
 * Strategy
 * ────────
 * `TestRun.generatedCount` is the authoritative per-run count (the
 * orchestrator stamps it after generation). For each RunMetrics doc that
 * has no usable script count, resolve the run and stamp it:
 *
 *   - run found, generatedCount > 0  → stamp it
 *   - run found, generatedCount 0/absent/non-finite → left alone. For a
 *     plan-only or execute-only run zero is the correct value, not a gap,
 *     and cost-per-test falls back to executions. An absent count is
 *     indistinguishable from a genuine zero at this point, so both are
 *     left as-is rather than guessed at — see `noGeneratedCount`.
 *   - run missing (hard-deleted)     → skipped, counted, logged
 *
 * Idempotency
 * ───────────
 * The cursor filters on `testScriptCount` absent or `0`. A stamped doc
 * has a positive value, so a second pass skips it. Note the filter
 * CANNOT be `{ $exists: false }`: the field is `required: true` with
 * `default: 0`, so every existing doc already has a readable zero and an
 * existence filter would match nothing at all.
 *
 * A doc that already carries a positive count is never overwritten — the
 * materializer is the source of truth for newer runs, and
 * this pass exists only to repair history.
 *
 * Cross-database: `runMetrics` lives on the BI connection, `testruns` on
 * the OLTP connection. Both are open by the time boot migrations run.
 * Raw-collection access on both, consistent with the sibling migrations.
 */
import mongoose from 'mongoose'
import { getBiConnection } from '@server/db/biConnection.js'

export interface BackfillRunMetricsTestScriptCountResult {
  /** Docs that had no usable count and got a positive one stamped. */
  stamped: number
  /** Docs left at zero because the run has no POSITIVE generated count.
   * Deliberately not named "generated nothing": a missing or non-finite
   * `generatedCount` is coerced to 0 and counted here too, and that is a
   * different situation from a run that genuinely produced no scripts
   * (a plan-only run). Both are correctly left at zero, but an operator
   * reading this number should not conclude every one of them ran a
   * generator that produced nothing. */
  noGeneratedCount: number
  /** Docs whose `runId` resolved to no run — left alone and logged. */
  orphaned: number
}

export async function backfillRunMetricsTestScriptCount(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillRunMetricsTestScriptCountResult> {
  const oltpDb = mongoose.connection.db
  if (!oltpDb) throw new Error('[backfillRunMetricsTestScriptCount] mongoose.connection.db is undefined')

  // `getBiConnection()` throws if the boot path ordered this migration
  // before `connectBiDB()`, which would be a boot-ordering bug.
  const biDb = getBiConnection().db
  if (!biDb) throw new Error('[backfillRunMetricsTestScriptCount] BI connection has no db handle')

  const runMetrics = biDb.collection('runMetrics')
  const testRuns = oltpDb.collection('testruns')

  let stamped = 0
  let noGeneratedCount = 0
  let orphaned = 0

  const cursor = runMetrics.find(
    { $or: [{ testScriptCount: { $exists: false } }, { testScriptCount: 0 }] },
    { projection: { _id: 1, runId: 1 } },
  )
  for await (const doc of cursor) {
    const runId = doc.runId as string
    const run = await testRuns.findOne(
      { _id: runId as unknown as never },
      { projection: { _id: 0, generatedCount: 1 } },
    )
    if (!run) {
      orphaned++
      continue
    }
    const generated = typeof run.generatedCount === 'number' && Number.isFinite(run.generatedCount)
      ? run.generatedCount
      : 0
    if (generated <= 0) {
      noGeneratedCount++
      continue
    }
    await runMetrics.updateOne({ _id: doc._id }, { $set: { testScriptCount: generated } })
    stamped++
  }

  // Counts and ids only — never cost cents, `byAgent` contents, pricing
  // rows, or token detail. The finalize path deliberately withholds its
  // logger from the materializer for the same reason.
  if (stamped > 0) {
    log('info', `Stamped testScriptCount on ${stamped} RunMetrics doc(s)`)
  }
  if (orphaned > 0) {
    log('warn', `${orphaned} RunMetrics doc(s) had no resolvable run — left unchanged`)
  }

  return { stamped, noGeneratedCount, orphaned }
}
