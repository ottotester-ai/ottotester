/**
 * uploadRunArtifacts — persist a finished run's artifact tree.
 *
 * Playwright writes its outputs as directory trees into the run's git
 * worktree. After a run finishes, the orchestrator calls this to copy
 * those trees into the RunArtifactStore (disk locally, S3 in cloud)
 * so they outlive the worktree, which is cleaned up by the retention
 * sweeper.
 */
import path from 'node:path'

import type { RunArtifactRef, RunArtifactStore } from './runArtifactStore.js'

/**
 * Worktree subdirectories Playwright produces that are persisted as
 * artifacts. Mirrors the artifact entries in appRepo's run-worktree
 * `.gitignore` — these are deliberately not committed to the git
 * mirror, only stored as artifacts.
 */
const ARTIFACT_SUBDIRS = ['html-report', 'test-results', 'traces', 'rows'] as const

/** The folder, in the run folder, that keeps the reports of a run's later
 * data rows, one sub-folder each (`dataRowReportDir`). Uploaded with the
 * others, so a saved file path inside it resolves as any other does. */
export const DATA_ROWS_DIR: (typeof ARTIFACT_SUBDIRS)[number] = 'rows'

/** Where a later data row's pass keeps its reports, relative to the run
 * folder: its results file, HTML report, screenshots, videos and traces.
 * `row` counts from 1, as the run's results name rows. The first row's
 * reports stay where every run's are. */
export function dataRowReportDir(row: number): string {
  return `${DATA_ROWS_DIR}/row-${row}`
}

/** The stored path of a file in a run's HTML report: the run's own report,
 * or, with `row`, a later data row's (`dataRowReportDir`). `row` is the
 * raw route value, so anything but a whole number from 2 up, written
 * plainly (no leading zero, no sign), is refused with `null`: row 1's
 * report is the run's own. A Set has no row limit, so neither does this.
 * Pure. */
export function reportFileRelPath(within: string, row?: string): string | null {
  if (row === undefined) return `html-report/${within}`
  const n = Number(row)
  if (!/^[1-9][0-9]*$/.test(row) || !Number.isSafeInteger(n) || n < 2) return null
  return `${dataRowReportDir(n)}/html-report/${within}`
}

/**
 * Upload a finished run's artifact subdirectories from `sourceDir`
 * (the run's output folder, `runOutputDir`) into the store. Each subdir keeps its name as
 * the key prefix, so the reader requests e.g. `html-report/index.html`
 * or `traces/<id>.zip`. A subdir that the run didn't produce is
 * skipped — `putTree` no-ops on a missing source.
 *
 * `runStillExists`, when given, is asked once the upload is done. If the
 * run's record is gone (its workspace or organization was deleted while
 * the run was still going), the files just written are removed again:
 * with no record left, the daily cleanup could never find them. Asking
 * after the upload, not before, is what closes the gap. The delete side
 * removes files a second time after the records go (see
 * `application/provisioning/hardDelete.ts`), so an upload that finishes
 * before that second pass is caught there, and one that finishes after it
 * sees the record gone here.
 */
export async function uploadRunArtifacts(
  store: RunArtifactStore,
  ref: RunArtifactRef,
  sourceDir: string,
  runStillExists?: () => Promise<boolean>,
): Promise<void> {
  for (const sub of ARTIFACT_SUBDIRS) {
    await store.putTree(ref, path.join(sourceDir, sub), sub)
  }
  if (runStillExists && !(await runStillExists())) {
    await store.deleteRun(ref)
  }
}
