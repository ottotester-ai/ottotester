/**
 * Remove what was saved while OttoTester could run a team's Playwright
 * tests as they were.
 *
 * ## Why
 *
 * For a short time an Import Tests zip of a team's suite saved each test
 * file as a test marked `importedFrom`, with its code as a script marked
 * `source: 'imported'`, the suite's helper files in `testsupportfiles`,
 * and per-variant settings for that code on the credentials record. Those
 * tests ran only on the code built for them, which is gone, and most were
 * saved with no steps, so left in place they would sit on the Tests page
 * as tests that can't run. A suite now comes in on the Proposed tab, as
 * proposed tests made from each test, and is read, never run.
 *
 * No release shipped that code, so only a server that ran main in that
 * time can hold these rows.
 *
 * ## What it does
 *
 * - Deletes the marked tests through the test-case repository's own
 *   delete, so their scripts, suite places, the tests that needed them
 *   and the app's git copy are handled as for any delete.
 * - Deletes a script still marked imported whose test is already gone.
 * - Deletes the copy records that would put one back: an unfinished
 *   import's record, which startup recovery replays, and a finished one's,
 *   which Undo replays. A record counts when it added one of these tests,
 *   or saved one, or its script, as a test it replaced.
 * - Takes the `source` field off the remaining scripts. Every one is
 *   OttoTester's own now, and no code reads it.
 * - Drops the `testsupportfiles` collection.
 * - Takes saved settings off credentials records.
 *
 * Runs before the startup passes that rewrite saved tests and scripts
 * (`removeSavedInterTestPause`, `flattenTestFilePaths`,
 * `relativizeSavedAppAddresses`), which used to skip these rows and no
 * longer do.
 *
 * ## Safety
 *
 * Idempotent: every step matches only what it hasn't done yet, so a
 * second start does nothing. Best-effort, like the passes beside it: a
 * failure logs and startup goes on. Logs counts only. No rollback copy:
 * nothing it removes can run, and the suite can be added again on the
 * Proposed tab. The removed fields are gone from the schemas, so the
 * queries go to the collections directly, where Mongoose's strict mode
 * can't drop them.
 */
import mongoose from 'mongoose'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestScript } from '@server/db/models/TestScript.js'
import { TestData } from '@server/db/models/TestData.js'
import { TestCopy } from '@server/db/models/TestCopy.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'

/** The collection the run path kept a team's helper files in. */
export const SUPPORT_FILES_COLLECTION = 'testsupportfiles'

export interface RemoveAsIsImportedTestsResult {
  testsDeleted: number
  scriptsDeleted: number
  copyRecordsDeleted: number
  scriptsUnmarked: number
  supportFilesDropped: boolean
  settingsCleared: number
}

export async function removeAsIsImportedTests(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<RemoveAsIsImportedTestsResult> {
  const result: RemoveAsIsImportedTestsResult = {
    testsDeleted: 0, scriptsDeleted: 0, copyRecordsDeleted: 0, scriptsUnmarked: 0, supportFilesDropped: false, settingsCleared: 0,
  }
  try {
    // The tests: marked themselves, or holding a script marked imported.
    const scriptTests = await TestScript.collection
      .find({ source: 'imported' }, { projection: { testCaseId: 1 } })
      .toArray()
    const tests = await TestCase.collection
      .find(
        { $or: [{ importedFrom: { $exists: true } }, { _id: { $in: scriptTests.map(s => s.testCaseId) } }] },
        { projection: { _id: 1, workspaceId: 1 } },
      )
      .toArray()
    // First the records that could bring them back, so a failure partway
    // never leaves one to replay over what was deleted. A replaced test is
    // saved as Extended JSON text, which still names the old fields.
    const importedIds = tests.map(t => String(t._id))
    result.copyRecordsDeleted = (await TestCopy.collection.deleteMany({
      $or: [
        { addedTestCaseIds: { $in: importedIds } },
        { 'replaced.testCaseId': { $in: importedIds } },
        { 'replaced.testCase': { $regex: '"importedFrom"' } },
        { 'replaced.testScript': { $regex: '"source"\\s*:\\s*"imported"' } },
      ],
    } as never)).deletedCount ?? 0

    const byWorkspace = new Map<string, string[]>()
    for (const t of tests) {
      const ids = byWorkspace.get(String(t.workspaceId)) ?? []
      ids.push(String(t._id))
      byWorkspace.set(String(t.workspaceId), ids)
    }
    for (const [workspaceId, ids] of byWorkspace) {
      result.testsDeleted += await testCaseRepo.deleteByIds(ids, workspaceId)
    }

    // A marked script left without its test, if any.
    result.scriptsDeleted = (await TestScript.collection.deleteMany({ source: 'imported' })).deletedCount ?? 0
    result.scriptsUnmarked = (await TestScript.collection.updateMany(
      { source: { $exists: true } },
      { $unset: { source: '' } },
    )).modifiedCount ?? 0

    const db = mongoose.connection.db
    if (db && (await db.listCollections({ name: SUPPORT_FILES_COLLECTION }).toArray()).length > 0) {
      await db.collection(SUPPORT_FILES_COLLECTION).drop()
      result.supportFilesDropped = true
    }

    result.settingsCleared = (await TestData.collection.updateMany(
      { settings: { $exists: true } },
      { $unset: { settings: '' } },
    )).modifiedCount ?? 0

    if (result.testsDeleted + result.scriptsDeleted + result.copyRecordsDeleted + result.settingsCleared > 0 || result.supportFilesDropped) {
      log('info',
        `deleted ${result.testsDeleted} imported test(s), ${result.scriptsDeleted} script(s) left without one ` +
        `and ${result.copyRecordsDeleted} copy record(s) that would put them back, ` +
        `cleared settings on ${result.settingsCleared} credentials record(s)` +
        (result.supportFilesDropped ? `, dropped ${SUPPORT_FILES_COLLECTION}` : ''))
    }
  } catch (err) {
    log('warn', `skipped: ${(err as Error)?.message ?? String(err)}`)
  }
  return result
}
