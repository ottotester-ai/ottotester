/**
 * Backfill `source` on TestRun docs.
 *
 * The Pipeline Integration slice introduces a `source` discriminator on
 * TestRun so reporting surfaces can group / filter runs by trigger
 * origin (`'manual'` vs. `'github_deployment_status'` vs. `'pipeline'`).
 * The schema default `'manual'` only applies to new writes; legacy rows
 * have the field absent and would surface as "unknown source" in any
 * downstream filter.
 *
 * Strategy
 * ────────
 * One bulk update: every legacy row missing `source` gets stamped
 * `'manual'`. The conservative choice — `'manual'` is the in-app
 * fallback, which is overwhelmingly the
 * trigger origin in the historical corpus (the deployment_status webhook
 * landed only weeks before this migration and was off by default; the
 * Pipeline Integration endpoint did not exist yet). A small
 * number of legacy webhook-triggered runs land in `'manual'` rather
 * than `'github_deployment_status'` — acceptable: the reporting surface
 * treats unknown vs. `'manual'` identically as "not a CI-origin run",
 * and the alternative (parsing `buildMetadata` for each legacy row to
 * try to recover provenance) is brittle and expensive.
 *
 * Idempotency
 * ───────────
 * Filter is `{ source: { $exists: false } }`. Re-running after the
 * first pass reprocesses zero docs. New writes after the migration
 * carry `source` from the schema default or an explicit value at the
 * call site (the dispatcher stamps `'github_deployment_status'`;
 * the new public route stamps `'pipeline'`).
 */
import mongoose from 'mongoose'

interface BackfillResult {
  stamped: number
}

export async function backfillTestRunSource(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillTestRunSource] mongoose.connection.db is undefined')
  const testRuns = db.collection('testruns')
  const res = await testRuns.updateMany(
    { source: { $exists: false } },
    { $set: { source: 'manual' } },
  )
  if (res.modifiedCount > 0) {
    log('info', `Stamped source='manual' on ${res.modifiedCount} legacy TestRun doc(s)`)
  }
  return { stamped: res.modifiedCount }
}
