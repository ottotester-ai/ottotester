/**
 * Runs the server restart cut off. At startup, each run still marked
 * running was interrupted: it is marked failed with a saved reason, and its
 * run log gets a last line saying so and to run it again, so a tester sees
 * why it stopped and what to do.
 */
import { reapOrphanedRunningRuns } from '@server/domain/testRuns/runRepository.js'
import { testRunLogRepo } from '@server/domain/testRuns/runLogRepository.js'
import { restartReason, restartStoppedParts, runLogLine, runLogWordsFor } from '@server/application/pipeline/runLogLines.js'

/** Mark each run the restart cut off, and write its last line. Returns how
 * many there were. A run whose line can't be written keeps its reason. */
export async function reapRunsCutOffByRestart(
  warn: (message: string) => void = message => console.warn(message),
): Promise<number> {
  const reaped = await reapOrphanedRunningRuns(restartReason)
  for (const run of reaped) {
    const parts = restartStoppedParts(run.currentPhase)
    try {
      await testRunLogRepo.append(run.runId, run.workspaceId, 'warn', runLogLine(parts), undefined, 'system', undefined, runLogWordsFor(parts))
    } catch (err) {
      warn(`Couldn't write the last line of run ${run.runId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return reaped.length
}
