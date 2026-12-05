/**
 * Rename the plan audit's weak-check count from `flags.vacuousExpect` to
 * `flags.weakExpect` on every saved plan score.
 *
 * Context
 * ───────
 * The screens and the CSV already called this count "weak expectation",
 * while the stored field kept an older word. The code and the stored field
 * now use the screen's word. ADR 0014, which owns the plan audit's flags,
 * records the rename.
 *
 * Strategy
 * ────────
 * Runs on the analytics database (the BI connection), on `runPlanScore`.
 * Two `updateMany` calls on the raw collection, because the Mongoose schema
 * no longer knows the old field and would drop it on read:
 *   1. A row that has both fields keeps `weakExpect` and loses the old one,
 *      even when `weakExpect` is 0. Only a half-finished earlier run, or a
 *      write from new code before this step ran, can produce that, and the
 *      new field is the newer one.
 *   2. A row with only the old field has it moved with `$rename`, one
 *      atomic write per row.
 *
 * Startup awaits this before the server listens and before telemetry
 * starts, and a failure stops startup: nothing reads both names, so a
 * half-renamed database would show wrong counts.
 *
 * Idempotency
 * ───────────
 * Both filters need the old field to exist, so after one pass nothing
 * matches and a re-run writes nothing. No rollback copy is written: a
 * rename keeps every value, and a step with nothing to do writes nothing.
 */
import { getBiConnection } from '../biConnection.js'

/** The field's name before the rename. Only this step and its test use it. */
const OLD_FIELD = 'flags.vacuousExpect'
const NEW_FIELD = 'flags.weakExpect'

interface RenameResult {
  /** Plan scores whose count was moved to the new name. */
  renamed: number
  /** Plan scores that already had the new name and only lost the old one. */
  droppedDuplicate: number
}

export async function renamePlanWeakExpectFlag(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RenameResult> {
  const db = getBiConnection().db
  if (!db) throw new Error('[renamePlanWeakExpectFlag] BI connection has no database')
  const col = db.collection('runPlanScore')

  const dropped = await col.updateMany(
    { [OLD_FIELD]: { $exists: true }, [NEW_FIELD]: { $exists: true } },
    { $unset: { [OLD_FIELD]: '' } },
  )
  const renamed = await col.updateMany(
    { [OLD_FIELD]: { $exists: true }, [NEW_FIELD]: { $exists: false } },
    { $rename: { [OLD_FIELD]: NEW_FIELD } },
  )

  if (renamed.modifiedCount > 0) {
    log('info', `renamed the weak-check count on ${renamed.modifiedCount} plan score(s)`)
  }
  if (dropped.modifiedCount > 0) {
    log('warn', `dropped the old weak-check count from ${dropped.modifiedCount} plan score(s) that already had the new one`)
  }
  return { renamed: renamed.modifiedCount, droppedDuplicate: dropped.modifiedCount }
}
