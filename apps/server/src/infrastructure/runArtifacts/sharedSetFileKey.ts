/**
 * sharedSetFileKey — derives the canonical S3 key for a shared-set
 * file cell.
 *
 * Co-located with `runArtifactKey.ts` because both helpers produce
 * keys into the same artifact bucket (the deploy config supplies one
 * `RUN_ARTIFACT_BUCKET` and the entire app shares it). Keeping them
 * in the same directory means an operator scanning the bucket layout
 * sees both prefixes in one file listing without grepping across the
 * tree.
 *
 * Key shape:
 *
 *   sharedSets/<orgId>/<setId>/<columnId>/<sha>
 *
 * `orgId` leads the key — same scheme as the run-artifact layout,
 * so a future per-org retention or per-org access-control
 * rule can be expressed as an S3 lifecycle filter on the
 * `sharedSets/<orgId>/` prefix without a re-key migration.
 *
 * Why `<columnId>` instead of `<columnName>`. Column display names
 * are renameable; the cell-storage key must NOT be — old runs
 * snapshotting an earlier cell must still resolve the bytes after a
 * column rename. The column's stable id (`ISharedSetColumnDef.id`)
 * is the path segment, NOT the display name. The frontend renders
 * the display name; the backend dereferences via id.
 *
 * Why `<sha>` as the leaf. Hash-keyed storage gives free dedup within
 * a cell location: two uploads of identical bytes to the SAME
 * `(orgId, setId, columnId)` collapse to one S3 object. Identical bytes
 * in a different set or column are stored separately — the key is
 * scoped to the cell, not the org, so dedup does not span cells. (The
 * legacy orphaned-file GC that swept these was retired with the embedded
 * shared-set subsystem. The unified model's cleanup is the
 * daily unused data-set file sweep, `application/scheduling/sharedSetFileSweep.ts`.)
 *
 * Every segment is validated through `assertSafePathSegment` — same
 * primitive `runArtifactKey.ts` uses — so a malformed id (corrupted
 * Mongo field, attacker-controlled path traversal) throws before any
 * S3 call. The sha is a separate predicate (lowercase hex, 64 chars).
 */
import { assertSafePathSegment } from '../pathSafety.js'

const SHA256_HEX_RE = /^[a-f0-9]{64}$/

/** Throws unless `sha` is a valid SHA-256 hex digest. The cell
 * orchestrator computes the digest itself, so the only way an
 * invalid value reaches this helper is via corrupted Mongo state or
 * an attacker-controlled cell pointer — the validation is the
 * defense-in-depth that catches both. */
export function assertSafeSha256Hex(sha: string): void {
  if (typeof sha !== 'string' || !SHA256_HEX_RE.test(sha)) {
    throw new Error('Invalid sha256: must be 64 lowercase hex chars')
  }
}

/** The parts of one stored file's key, as read back from a listing. */
export interface SharedSetFileKeyParts {
  orgId: string
  setId: string
  columnId: string
  sha: string
}

/** The prefix every shared-set file key starts with. */
export const SHARED_SET_FILES_PREFIX = 'sharedSets/'

/** Read a key from a listing back into its parts. Returns null for any
 * key that is not exactly `sharedSets/<org>/<set>/<column>/<sha>` with
 * valid parts, so a stray object is skipped rather than acted on. */
export function parseSharedSetFileKey(key: string): SharedSetFileKeyParts | null {
  const parts = key.split('/')
  if (parts.length !== 5 || `${parts[0]}/` !== SHARED_SET_FILES_PREFIX) return null
  const [, orgId, setId, columnId, sha] = parts as [string, string, string, string, string]
  try {
    sharedSetFileKey(orgId, setId, columnId, sha)
  } catch {
    return null
  }
  return { orgId, setId, columnId, sha }
}

/** Key prefix holding every uploaded file of one organization:
 * `sharedSets/<org>/`. Used when a deleted organization's files go. */
export function sharedSetOrgPrefix(orgId: string): string {
  assertSafePathSegment(orgId, 'orgId')
  return `sharedSets/${orgId}/`
}

/** Key prefix holding every uploaded file of one data set:
 * `sharedSets/<org>/<set>/`. Used when the set's files are removed. */
export function sharedSetPrefix(orgId: string, setId: string): string {
  assertSafePathSegment(setId, 'setId')
  return `${sharedSetOrgPrefix(orgId)}${setId}/`
}

/** Forward-slash S3 object key for one shared-set file cell.
 * See file-header doc for the layout rationale. */
export function sharedSetFileKey(
  orgId: string,
  setId: string,
  columnId: string,
  sha: string,
): string {
  assertSafePathSegment(orgId, 'orgId')
  assertSafePathSegment(setId, 'setId')
  assertSafePathSegment(columnId, 'columnId')
  assertSafeSha256Hex(sha)
  return `sharedSets/${orgId}/${setId}/${columnId}/${sha}`
}
