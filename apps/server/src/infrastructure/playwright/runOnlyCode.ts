/**
 * The code a run adds to its own copy of each spec, taken back off.
 *
 * Every run adds the download watcher (`downloadWatch.ts`), and a paced run
 * adds a pause after every test (`interTestPause.ts`). Both belong to that
 * run's copy, never to a saved test. This is the one place that takes them
 * off, so whatever saves a spec from a run folder (the healer, and the
 * agents' shared save step, `applySourceRewrites`) gets the spec as stored,
 * and the next addition of this kind has one place to join.
 *
 * Its own file because `index.ts` only re-exports, and neither addition's
 * file should know about the other. Lives in `infrastructure/playwright`
 * beside the two, so the application layer imports downward.
 */
import { removeDownloadWatch } from './downloadWatch.js'
import { removeInterTestPause } from './interTestPause.js'

/**
 * Take every run-only addition off a spec, in the reverse of the order the
 * executor adds them: the watcher first, because its removal needs its
 * check at the very end, where it sits after the pause; then the pause. A
 * spec with neither comes back unchanged.
 */
export function removeRunOnlyCode(code: string): string {
  return removeInterTestPause(removeDownloadWatch(code))
}
