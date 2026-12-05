/**
 * Take the run-only pause off saved tests.
 *
 * ## Why
 *
 * A paced run adds a pause after every test to its own copy of each spec
 * (`injectInterTestPause`). Until the healer and the agents' shared save
 * step took it back off (`removeRunOnlyCode`), a heal on a paced run saved
 * that pause into the stored test. A saved pause then outlives the setting:
 * a run skips a spec that already has the marker, so changing or removing
 * the variant's pause did nothing for those tests, and a downloaded copy of
 * the tests carried it too. This pass takes it off the tests saved before.
 *
 * It removes only the exact two-line hook (`removeInterTestPause`), in any
 * wording an older release wrote. A hook someone edited is left alone and
 * counted, because nothing says what else changed with it.
 *
 * Each app whose tests changed has its downloadable copy written again
 * (`syncApplicationToMain`), as `flattenTestFilePaths` does, so the download
 * loses the hook too. A crash between the writes and that step, or a write
 * that fails, leaves the download behind until a run next writes the app's
 * tests there: a failed or canceled run writes the whole app again, and
 * any run writes the tests it touched. Nothing records it to try again,
 * which a one-time cleanup doesn't need.
 *
 * ## Rolling back
 *
 * Nothing changes format: an older release reads a test without the hook
 * like any other and adds the pause at run time. So this does not move
 * `OLDEST_COMPATIBLE_VERSION`, as in `raiseLegacyTemplateTimeouts`. No
 * rollback copy is kept either: the removed text is what every paced run
 * adds back.
 *
 * ## Safety
 *
 * Idempotent: a second run finds no hook it can remove, so it writes
 * nothing. A normal start writes nothing, but it does search every saved
 * script's code for the marker, since code has no index; after this fix
 * nothing saves the hook, so that search finds nothing. Skipping it would
 * need a record that the pass has run, which no startup pass keeps today.
 * Best-effort, like the passes beside it: a failure is logged and does not
 * stop the server, since a stale pause slows a run rather than breaks it.
 * Logs counts only, never script code, which can carry user data.
 */
import { Application } from '@server/db/models/Application.js'
import { TestScript } from '@server/db/models/TestScript.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import { syncApplicationToMain } from '@server/infrastructure/git/appRepo.js'
import { INTER_TEST_PAUSE_MARKER, removeInterTestPause } from '@server/infrastructure/playwright/interTestPause.js'

// Shown in each app's history and download, so plain and with no issue
// number.
const COMMIT_MESSAGE = 'Remove the pause between tests from saved tests'

export interface RemoveSavedInterTestPauseResult {
  /** Saved scripts holding the marker. */
  scriptsWithHook: number
  /** Scripts the hook was taken off. */
  scriptsCleaned: number
  /** Scripts whose hook was edited, so it was left alone. */
  leftEdited: number
  /** Changed apps whose downloadable copy was written again. */
  appsResynced: number
  /** Changed apps whose downloadable copy failed to write (logged). */
  appsResyncErrored: number
}

type Log = (level: 'info' | 'warn' | 'error', msg: string) => void

export async function removeSavedInterTestPause(log: Log = () => {}): Promise<RemoveSavedInterTestPauseResult> {
  const result: RemoveSavedInterTestPauseResult = {
    scriptsWithHook: 0,
    scriptsCleaned: 0,
    leftEdited: 0,
    appsResynced: 0,
    appsResyncErrored: 0,
  }
  try {
    const marker = INTER_TEST_PAUSE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const scripts = await TestScript.find({ scriptCode: { $regex: marker } })
      .select('_id scriptCode applicationId')
      .lean<Array<{ _id: string; scriptCode: string; applicationId: string }>>()
    result.scriptsWithHook = scripts.length
    if (scripts.length === 0) return result

    const changedAppIds = new Set<string>()
    for (const s of scripts) {
      const code = removeInterTestPause(s.scriptCode)
      if (code.includes(INTER_TEST_PAUSE_MARKER)) result.leftEdited++
      if (code === s.scriptCode) continue
      // Through the script repository's writer, which stamps `updatedAt`
      // as every other code write does.
      await testScriptRepo.setScriptCode(s._id, code)
      result.scriptsCleaned++
      changedAppIds.add(s.applicationId)
    }

    const apps = await Application.find({ _id: { $in: [...changedAppIds] } })
      .select('_id name workspaceId')
      .lean<Array<{ _id: string; name: string; workspaceId: string }>>()
    for (const app of apps) {
      try {
        const r = await syncApplicationToMain(app, COMMIT_MESSAGE, 'system')
        if (r.committed) result.appsResynced++
      } catch (err) {
        result.appsResyncErrored++
        log('warn', `[${app.name}] writing the downloadable copy again failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    log(
      'info',
      `took the pause off ${result.scriptsCleaned} of ${result.scriptsWithHook} saved script(s), ` +
        `left ${result.leftEdited} edited one(s) alone, wrote ${result.appsResynced} app download(s) again`,
    )
  } catch (err) {
    log('error', `failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  return result
}
