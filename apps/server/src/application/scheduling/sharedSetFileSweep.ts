/**
 * sharedSetFileSweep — the daily cleanup of files uploaded to shared data
 * sets that nothing uses any more.
 *
 * A stored file belongs to one data set's column and may be used by
 * several of its rows. Clearing a cell, removing a column or changing a
 * row only drops the reference; the bytes stay, because another row may
 * still use them. This sweep deletes the bytes once no row does. Nothing
 * else owns that job for the unified data set model: the cleanup the old
 * embedded model had was retired with it.
 *
 * Per run:
 *   1. Finish any file an earlier run claimed but did not get to delete
 *      (it stopped partway): delete the bytes, drop the claim.
 *   2. List every stored file.
 *   3. For a set that no longer exists, delete all its files, whatever
 *      their age.
 *   4. For a file of a living set written more than a day ago (so an
 *      upload whose reference is not saved yet is never caught): claim
 *      it, which succeeds only if no row references it; then delete the
 *      bytes and drop the claim.
 *
 * Why a claim and not just a check: an upload of bytes already stored
 * reuses the file without writing it, so a file's age says nothing about
 * whether an upload is about to point at it. The claim and the upload's
 * `setFileCell` are each one update on the set's record, so exactly one
 * of them wins. A losing upload is asked to try again.
 *
 * A per-file failure is logged and the run goes on; the file is retried
 * on the next run (a claim left behind is finished by step 1). A failure
 * setting up the run is thrown, so the job runner records a failed run.
 *
 * Layer: application/ — orchestrates the data set repository over the
 * shared-set file store. Sits beside `hardDeleteSweep.ts`, the other
 * daily data cleanup.
 */
import {
  claimUnusedFileForDelete,
  listFilesBeingDeleted,
  releaseFileDelete,
  setExists,
} from '@server/domain/testDataSets/index.js'
import { getOrgIdForWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import { getSharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'

type SweepLog = (level: 'info' | 'warn', msg: string) => void

/** Files written more recently than this are kept, so an upload whose
 * reference has not been saved yet is never deleted. */
export const UNUSED_FILE_GRACE_MS = 24 * 60 * 60 * 1000

export interface SharedSetFileSweepResult {
  /** Claims left by an earlier run that this run finished. */
  leftoversFinished: number
  /** Stored files this run looked at. */
  filesScanned: number
  /** Unused files of living sets this run deleted. */
  filesDeleted: number
  /** Sets that no longer exist whose files this run deleted. */
  setsRemoved: number
}

export async function runSharedSetFileSweep(
  log: SweepLog,
  now: Date = new Date(),
): Promise<SharedSetFileSweepResult> {
  const store = getSharedSetFileStore()
  const result: SharedSetFileSweepResult = {
    leftoversFinished: 0,
    filesScanned: 0,
    filesDeleted: 0,
    setsRemoved: 0,
  }

  // 1. Claims an earlier run left behind.
  const orgIdByWorkspace = new Map<string, string | null>()
  for (const claim of await listFilesBeingDeleted()) {
    try {
      let orgId = orgIdByWorkspace.get(claim.workspaceId)
      if (orgId === undefined) {
        orgId = await getOrgIdForWorkspace(claim.workspaceId)
        orgIdByWorkspace.set(claim.workspaceId, orgId)
      }
      if (orgId) await store.delete(orgId, claim.setId, claim.columnId, claim.sha256)
      await releaseFileDelete(claim.setId, claim.columnId, claim.sha256)
      result.leftoversFinished += 1
    } catch (err) {
      log('warn', `set ${claim.setId}: finishing an earlier delete failed: ${message(err)}`)
    }
  }

  // 2–4. Every stored file.
  const cutoff = now.getTime() - UNUSED_FILE_GRACE_MS
  const exists = new Map<string, boolean>()
  const removedSets = new Set<string>()
  for await (const file of store.listFiles()) {
    result.filesScanned += 1
    if (removedSets.has(file.setId)) continue
    try {
      let setIsLive = exists.get(file.setId)
      if (setIsLive === undefined) {
        setIsLive = await setExists(file.setId)
        exists.set(file.setId, setIsLive)
      }
      // A deleted set's files go whatever their age: an upload cannot
      // save a reference to a set that is gone.
      if (!setIsLive) {
        await store.deleteSet(file.orgId, file.setId)
        removedSets.add(file.setId)
        result.setsRemoved += 1
        continue
      }
      // In a living set, the grace applies.
      if (!file.lastModified || file.lastModified.getTime() > cutoff) continue
      if (!(await claimUnusedFileForDelete(file.setId, file.columnId, file.sha, now))) continue
      await store.delete(file.orgId, file.setId, file.columnId, file.sha)
      await releaseFileDelete(file.setId, file.columnId, file.sha)
      result.filesDeleted += 1
    } catch (err) {
      log('warn', `set ${file.setId}: unused file cleanup failed: ${message(err)}`)
    }
  }

  log(
    'info',
    `Unused data set file sweep: scanned ${result.filesScanned}, deleted ${result.filesDeleted}, ` +
      `removed ${result.setsRemoved} deleted set(s), finished ${result.leftoversFinished} earlier delete(s)`,
  )
  return result
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
