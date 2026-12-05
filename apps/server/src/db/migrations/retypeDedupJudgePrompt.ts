/**
 * Re-type the `dedup.judge` prompt from `planner` to its own `dedupJudge`
 * PromptType.
 *
 * The dedup judge's prompt was originally registered under the `planner`
 * PromptType (it fires during the planner phase and the enum had no dedup
 * value). The Deduper now has its own type so its prompt groups under
 * "Deduper" in Admin → Prompts instead of under Planner.
 *
 * A migration is required because `seedDefaults` / `maybeReseed` find an
 * existing prompt row by name and only ever compare or republish its BODY —
 * they never rewrite the row's `type`. So an already-seeded `dedup.judge` row
 * keeps `type: 'planner'` forever without this pass.
 *
 * Idempotent: the filter pins the OLD type, so a re-run — or a fresh DB that
 * seeded the row directly under `dedupJudge` — matches nothing.
 */
import mongoose from 'mongoose'

export async function retypeDedupJudgePrompt(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ retyped: number }> {
  const db = mongoose.connection.db
  if (!db) throw new Error('[retypeDedupJudgePrompt] mongoose.connection.db is undefined')
  const res = await db.collection('prompts').updateOne(
    { name: 'dedup.judge', type: 'planner' },
    { $set: { type: 'dedupJudge' } },
  )
  if (res.modifiedCount > 0) {
    log('info', "Re-typed the 'dedup.judge' prompt from 'planner' to 'dedupJudge'")
  }
  return { retyped: res.modifiedCount }
}
