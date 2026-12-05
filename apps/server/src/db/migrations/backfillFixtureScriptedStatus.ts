/**
 * Reconcile sign-in helpers (fixture plans) stuck at status='planned'
 * back to 'scripted' when they have a usable script.
 *
 * Context
 * ───────
 * `upsertFixturePlanByRole` used to reset an already-scripted
 * fixture to 'planned' whenever the planner's freshly-captured sign-in
 * steps drifted from the saved ones. The generator only regenerates
 * scripts whose health is 'failing', so a passing fixture reset this
 * way was never rebuilt and never returned to 'scripted'. The fixtures
 * menu (status='scripted' only) then hid it, blocking every dependent
 * test with "fixture dependency unavailable". A repository fix
 * stops creating the state going forward; this migration corrects the
 * rows already stuck in it.
 *
 * Strategy
 * ────────
 * Find every fixture plan at status='planned' that carries a
 * `testScriptId`, keep those whose linked TestScript is NOT failing
 * (mirrors the generator's "non-failing ⇒ don't regenerate" rule — if
 * the generator won't rebuild it, leaving it 'planned' strands it), and
 * flip those to 'scripted' in one `updateMany`. A planned fixture whose
 * script is failing is left alone: the generator legitimately wants to
 * rebuild it.
 *
 * Idempotency
 * ───────────
 * The `status: 'planned'` filter excludes already-corrected rows, so
 * re-runs after the first successful pass are no-ops. This is a
 * reconciliation, not a destructive migration — no snapshot/rollback
 * artifact is written (per the codebase's reconciliation discipline:
 * an idempotent migration does not snapshot).
 *
 * Performance
 * ───────────
 * Two small finds (scoped to fixture rows) plus one bulk update. The
 * fixture population is tiny relative to regular tests.
 */
import mongoose from 'mongoose'

interface BackfillResult {
  /** Planned fixture plans with a testScriptId that were examined. */
  scanned: number
  /** How many were promoted planned → scripted (non-failing script).
   * On the first boot after that fix this matches the count of
   * stranded fixtures; every boot thereafter it's 0. */
  promoted: number
}

export async function backfillFixtureScriptedStatus(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<BackfillResult> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[backfillFixtureScriptedStatus] mongoose.connection.db is undefined')

  // Typed so the driver accepts our string (UUID) `_id`s in `$in`
  // filters — the default `Document` schema types `_id` as ObjectId.
  interface FixtureTcDoc { _id: string; type: string; status: string; testScriptId?: string | null }
  interface ScriptDoc { _id: string; healthStatus?: string }
  const testcases = db.collection<FixtureTcDoc>('testcases')
  const testscripts = db.collection<ScriptDoc>('testscripts')

  // Planned fixture plans that point at a script. A missing/blank
  // testScriptId can't be promoted (nothing to back the 'scripted'
  // status), so it's excluded up front.
  const planned = await testcases
    .find({
      type: 'fixture',
      status: 'planned',
      testScriptId: { $exists: true, $nin: [null, ''] },
    })
    .project({ _id: 1, testScriptId: 1 })
    .toArray()

  if (planned.length === 0) return { scanned: 0, promoted: 0 }

  // Of those, which scripts are usable (exist and not failing). A
  // dangling testScriptId (script row gone) won't appear here, so its
  // fixture stays 'planned' — correct, there's no spec to promote to.
  const scriptIds = [...new Set(planned.map(p => p.testScriptId as string))]
  const usableScripts = await testscripts
    .find({ _id: { $in: scriptIds }, healthStatus: { $ne: 'failing' } })
    .project({ _id: 1 })
    .toArray()
  const usableScriptIds = new Set(usableScripts.map(s => s._id as string))

  const toPromote = planned
    .filter(p => usableScriptIds.has(p.testScriptId as string))
    .map(p => p._id as string)

  if (toPromote.length === 0) return { scanned: planned.length, promoted: 0 }

  // The `status: 'planned'` guard keeps the write idempotent even under
  // a concurrent boot — a row already flipped won't match.
  const res = await testcases.updateMany(
    { _id: { $in: toPromote }, status: 'planned' },
    { $set: { status: 'scripted' } },
  )

  if (res.modifiedCount > 0) {
    log('info', `promoted ${res.modifiedCount} stranded fixture plan(s) planned → scripted`)
  }
  return { scanned: planned.length, promoted: res.modifiedCount }
}
