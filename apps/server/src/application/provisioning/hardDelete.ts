/**
 * hardDelete — remove an organization or a workspace for good: its
 * stored files first, then its records.
 *
 * The domain cascades (`hardDeleteOrgCascade`, `hardDeleteWorkspaceCascade`)
 * remove records only. Domain code may not reach the file stores, which
 * live in `infrastructure/`, so the files are removed here, one layer up.
 * Every path that hard-deletes goes through these two functions: the
 * deleted-data cleanup job, the immediate delete on the org and workspace
 * routes (used when there is no recovery window, the default), permanent
 * account deletion, and reclaiming an expired personal org.
 *
 * Files go before records on purpose. The records are what say which
 * files belong to the entity (the workspace's organization, its data
 * sets). If a file delete fails, this throws before any record is
 * touched, so the next attempt still knows what to delete. The deletes
 * are no-ops on files already gone, so a retry is safe.
 *
 * Then the files are deleted a second time, after the records. A run that
 * was still going when the delete started uploads its files when it
 * finishes, which can be after the first pass. If that upload finishes
 * before the second pass, the second pass removes it. If it finishes
 * after, the upload itself sees the run's record is gone and removes
 * what it wrote (`uploadRunArtifacts`'s `runStillExists`). Either way
 * nothing is left behind. A failure in the second pass is logged, not
 * thrown: the records are already gone, so a retry could not find them.
 *
 * Covers both stores that hold an entity's files: run files
 * (`runs/<org>/…`) and files uploaded to data sets (`sharedSets/<org>/…`).
 */
import { hardDeleteOrgCascade } from '@server/domain/orgs/orgRepository.js'
import {
  getOrgIdForWorkspace,
  hardDeleteWorkspaceCascade,
} from '@server/domain/workspaces/workspaceRepository.js'
import { listSetIdsForWorkspace } from '@server/domain/testDataSets/index.js'
import {
  getRunArtifactStore,
  getSharedSetFileStore,
} from '@server/infrastructure/runArtifacts/index.js'

type Log = (level: 'info' | 'warn', msg: string) => void

/** Delete every file of the organization, then cascade its records. */
export async function hardDeleteOrg(
  orgId: string,
  log: Log = () => {},
): Promise<Awaited<ReturnType<typeof hardDeleteOrgCascade>>> {
  const deleteFiles = async () => {
    await getRunArtifactStore().deleteOrg(orgId)
    await getSharedSetFileStore().deleteOrg(orgId)
  }
  await deleteFiles()
  log('info', `files: removed run files and data set files of org ${orgId}`)
  const result = await hardDeleteOrgCascade(orgId, log)
  await deleteFilesAgain(deleteFiles, `org ${orgId}`, log)
  return result
}

/** Delete every file of the workspace (its runs, and the uploaded files
 * of each of its data sets), then cascade its records. A workspace that
 * is already gone, or has no organization, has no files to locate, so
 * only the record cascade runs (a no-op when the workspace is gone). */
export async function hardDeleteWorkspace(
  workspaceId: string,
  log: Log = () => {},
): Promise<Awaited<ReturnType<typeof hardDeleteWorkspaceCascade>>> {
  const orgId = await getOrgIdForWorkspace(workspaceId)
  if (!orgId) return hardDeleteWorkspaceCascade(workspaceId, log)
  // Read before the records go, so the second pass still has them.
  const setIds = await listSetIdsForWorkspace(workspaceId)
  const deleteFiles = async () => {
    await getRunArtifactStore().deleteWorkspace(orgId, workspaceId)
    const files = getSharedSetFileStore()
    for (const setId of setIds) {
      await files.deleteSet(orgId, setId)
    }
  }
  await deleteFiles()
  log('info', `files: removed run files and ${setIds.length} data set(s)' files of workspace ${workspaceId}`)
  const result = await hardDeleteWorkspaceCascade(workspaceId, log)
  await deleteFilesAgain(deleteFiles, `workspace ${workspaceId}`, log)
  return result
}

/** The second file pass, after the records are gone. Logged on failure
 * rather than thrown, because the records it would need to retry are
 * already deleted; the delete itself has succeeded. */
async function deleteFilesAgain(deleteFiles: () => Promise<void>, what: string, log: Log): Promise<void> {
  try {
    await deleteFiles()
  } catch (err) {
    log('warn', `files: second pass for ${what} failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}
