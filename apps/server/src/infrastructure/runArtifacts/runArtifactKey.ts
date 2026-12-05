/**
 * runArtifactKey — the one place the run-artifact key structure is
 * defined. Both the disk and S3 implementations derive their physical
 * location from these helpers, so the layout
 *
 *   runs/<orgId>/<workspaceId>/<applicationId>/<variantId>/<runId>/<relPath>
 *
 * lives in exactly one spot and the two stores can't drift apart.
 * `orgId` leads so a per-org retention rule can filter on the
 * `runs/<orgId>/` prefix. All segments are validated here — a ref id
 * that isn't id-shaped (hex digits + hyphens) or a relPath that
 * escapes the run throws before any key is built.
 */
import { assertSafePathSegment, assertSafeRelPath } from '../pathSafety.js'
import type { RunArtifactRef } from './runArtifactStore.js'

/**
 * Forward-slash key prefix for one run's artifacts, with a trailing
 * slash: `runs/<org>/<ws>/<app>/<variant>/<run>/`. Suitable as an S3
 * ListObjects prefix or, split on `/`, as disk path segments. `orgId`
 * leads so a per-org retention rule can filter on `runs/<orgId>/`.
 */
export function runArtifactPrefix(ref: RunArtifactRef): string {
  assertSafePathSegment(ref.orgId, 'orgId')
  assertSafePathSegment(ref.workspaceId, 'workspaceId')
  assertSafePathSegment(ref.applicationId, 'applicationId')
  assertSafePathSegment(ref.variantId, 'variantId')
  assertSafePathSegment(ref.runId, 'runId')
  return `runs/${ref.orgId}/${ref.workspaceId}/${ref.applicationId}/${ref.variantId}/${ref.runId}/`
}

/** Key prefix holding every run of one organization: `runs/<org>/`.
 * Used when a deleted organization's files are removed. */
export function runArtifactOrgPrefix(orgId: string): string {
  assertSafePathSegment(orgId, 'orgId')
  return `runs/${orgId}/`
}

/** Key prefix holding every run of one workspace: `runs/<org>/<ws>/`.
 * Used when a deleted workspace's files are removed. */
export function runArtifactWorkspacePrefix(orgId: string, workspaceId: string): string {
  assertSafePathSegment(workspaceId, 'workspaceId')
  return `${runArtifactOrgPrefix(orgId)}${workspaceId}/`
}

/** Forward-slash object key for one artifact file within a run. */
export function runArtifactObjectKey(ref: RunArtifactRef, relPath: string): string {
  assertSafeRelPath(relPath)
  return runArtifactPrefix(ref) + relPath
}

/**
 * Is this artifact path one of the heavy Playwright trace files?
 * (Used by traces-only retention.) True for anything under a `traces/`
 * directory and any `trace*.zip` (the per-test `trace.zip` that lives at
 * `test-results/<slug>/trace.zip`). False for the html-report, screenshots,
 * `error-context.md`, etc. — those stay so an aged run's report still opens;
 * only the deep trace-viewer drill-down is lost.
 *
 * Accepts either a run-relative path (disk) or a full S3 object key — it
 * inspects path SEGMENTS, so a leading `runs/<org>/…/` prefix is harmless.
 * The single source of truth both stores filter on, so they can't diverge.
 */
export function isTraceArtifactKey(pathOrKey: string): boolean {
  const segments = pathOrKey.split('/').filter(Boolean)
  const base = segments[segments.length - 1] ?? ''
  return segments.includes('traces') || /^trace.*\.zip$/i.test(base)
}

/**
 * Best-effort Content-Type for an artifact file, by extension. The
 * Playwright html-report tree is a small fixed set of types; anything
 * unrecognized falls back to `application/octet-stream`. Used by the
 * S3 store on upload and by the reader route on response.
 */
export function runArtifactContentType(relPath: string): string {
  const ext = relPath.slice(relPath.lastIndexOf('.')).toLowerCase()
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8'
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8'
    case '.css':
      return 'text/css; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.svg':
      return 'image/svg+xml'
    case '.webm':
      return 'video/webm'
    case '.zip':
      return 'application/zip'
    case '.txt':
    case '.log':
      return 'text/plain; charset=utf-8'
    default:
      return 'application/octet-stream'
  }
}
