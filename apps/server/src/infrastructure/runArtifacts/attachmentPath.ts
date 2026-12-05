/**
 * `attachmentRelPath` — extract the run-relative path from a
 * Playwright attachment's absolute filesystem path.
 *
 * Playwright writes `result.attachments[].path` as an absolute
 * filesystem path (typically Docker-absolute like
 * `/app/tmp/runs/<runId>/test-results/<spec>/<test>/screenshot.png`).
 * To stream the bytes via the `RunArtifactStore` (or to build a
 * URL served by `/api/runs/:runId/artifacts/*`), callers need the
 * path RELATIVE to the run's artifact prefix.
 *
 * The anchor is the `runId` string itself — every run's artifacts
 * live under a directory bearing its uuid, so the segment of the
 * absolute path after `<runId>` is the run-relative locator. Same
 * heuristic the legacy `toArtifactUrl` helper in
 * `application/pipeline/postProcessor.ts` uses; lifted here so the
 * new PDF orchestrator can share it without depending on the
 * pipeline module.
 *
 * Returns `null` when the runId can't be located in the path. The
 * caller's contract is "give me the relative path or skip this
 * attachment" — null is the skip signal, no thrown error to
 * propagate up the orchestrator chain.
 *
 * Pure string transform. No I/O. Tested directly.
 */
import { RUN_OUTPUT_FOLDER } from '../playwright/runFolderNames.js'

/**
 * Given an absolute attachment path and the owning runId, return
 * the path relative to the run's artifact root (e.g.
 * `'test-results/spec-name/test-name/screenshot.png'`). Returns
 * `null` if the runId isn't a substring of the path.
 *
 * Handles both POSIX (`/`) and Windows (`\`) separators by
 * normalizing to forward-slash up front.
 */
export function attachmentRelPath(
  runId: string,
  absPath: string,
): string | null {
  const normalized = absPath.replace(/\\/g, '/')
  const idx = normalized.indexOf(runId)
  if (idx === -1) return null
  // Strip the runId + any leading separator so the result is
  // anchor-free ('test-results/...', not '/test-results/...').
  // Callers building URLs / S3 keys prepend their own anchor.
  // A run's outputs sit in its output folder (`runOutputDir`); the
  // artifact keys start below it.
  return normalized.slice(idx + runId.length).replace(/^\/+/, '').replace(new RegExp(`^${RUN_OUTPUT_FOLDER}/`), '')
}
