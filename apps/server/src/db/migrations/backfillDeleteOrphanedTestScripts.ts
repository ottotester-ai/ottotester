/**
 * Boot migration: delete orphaned TestScripts — scripts whose TestCase was
 * deleted but which were not themselves deleted.
 *
 * An orphaned script's spec carries a dead `testCaseId` in its provenance
 * header and `readData(...)`. Left in place, the run-materialize step
 * resurrects it onto the worktree, and the run then fails at `readData` with
 * "test not found". The case repository now cascades script deletes so new
 * orphans can't form; this clears any that already exist.
 *
 * Idempotent: it only deletes scripts with no live TestCase, so a re-run after
 * convergence deletes nothing (boot work only when there is actual work). This
 * is reconciliation of an invalid state — a script with no owning test is
 * unusable — so, per the schema-change discipline, it writes no rollback
 * artifact; the removed ids are logged instead.
 *
 * Runs at boot via the migration suite in `apps/server/src/index.ts`.
 */
import { TestCase } from '@server/db/models/TestCase.js'
import * as scriptRepo from '@server/domain/testScripts/scriptRepository.js'

export async function backfillDeleteOrphanedTestScripts(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<{ scriptTestCaseIds: number; orphanTestCaseIds: number; scriptsDeleted: number }> {
  const scriptTestCaseIds = await scriptRepo.getDistinctTestCaseIds()
  if (scriptTestCaseIds.length === 0) {
    return { scriptTestCaseIds: 0, orphanTestCaseIds: 0, scriptsDeleted: 0 }
  }

  // Which of those test cases still exist? A script whose testCaseId is not in
  // the live set is an orphan.
  const live = await TestCase.find(
    { _id: { $in: scriptTestCaseIds } },
    { _id: 1 },
  ).lean<Array<{ _id: string }>>()
  const liveIds = new Set(live.map((t) => t._id))
  const orphanTestCaseIds = scriptTestCaseIds.filter((id) => !liveIds.has(id))

  if (orphanTestCaseIds.length === 0) {
    return { scriptTestCaseIds: scriptTestCaseIds.length, orphanTestCaseIds: 0, scriptsDeleted: 0 }
  }

  const { deletedCount } = await scriptRepo.deleteByTestCaseIds(orphanTestCaseIds)
  const shown = orphanTestCaseIds.slice(0, 20).join(', ')
  log(
    'info',
    `Deleted ${deletedCount} orphaned TestScript(s) whose TestCase is gone ` +
      `(dead testCaseIds: ${shown}${orphanTestCaseIds.length > 20 ? `, …and ${orphanTestCaseIds.length - 20} more` : ''}).`,
  )

  return {
    scriptTestCaseIds: scriptTestCaseIds.length,
    orphanTestCaseIds: orphanTestCaseIds.length,
    scriptsDeleted: deletedCount,
  }
}
