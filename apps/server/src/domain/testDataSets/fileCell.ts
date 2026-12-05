/**
 * fileCell — domain orchestrator for the file-cell upload pipeline.
 *
 * Chains the security stack the file-cell design settled on:
 *
 *   1. Size cap (`MAX_SHARED_SET_FILE_MB`)            — cheap rejection
 *   2. Filename extension allowlist                    — cheap rejection
 *   3. Magic-byte sniff (`contentSniff`)              — authoritative MIME
 *   4. MIME allowlist applied to the DETECTED MIME    — gate
 *   5. Virus scan (`virusScanning`)                    — mandatory
 *   6. S3 write under the hash-keyed path             — persist
 *   7. Cell-ref persistence with sha-keyed per-org dedup
 *
 * Layer placement: domain — pure orchestration of infrastructure
 * primitives + the TestData repository. Per CLAUDE.md, domain may
 * import from infrastructure; the reverse is forbidden. The
 * orchestrator never imports a concrete scanner (`ClamAvScanner`,
 * `MockScanner`); it depends on the `VirusScanner` interface from
 * `infrastructure/virusScanning/`.
 *
 * Why orchestration lives here, not in the route. The route is the
 * HTTP shape (multipart parsing, status codes, auth gates). The
 * security stack is domain logic (the rules of what shape a valid
 * file cell must have). Splitting them lets the same stack run from
 * a CSV-import path or an API-token client later without
 * re-implementing the gates. The route just multipart-parses, calls
 * `uploadFileCell`, and translates the typed result to HTTP.
 *
 * Persistence note. v1 does NOT persist the cell to TestData inside
 * this orchestrator — the route does the write through the TestData
 * repository (which owns the model). The orchestrator returns the
 * stored `FileRef` shape so the route can write it in one update.
 * This split keeps the orchestrator pure: the security stack is
 * deterministic over its inputs, regardless of which cell receives
 * the result.
 */
import { createHash } from 'node:crypto'

import { sniffContent } from '@server/infrastructure/contentSniff/index.js'
import {
  getSharedSetFileStore,
  type SharedSetFileStore,
} from '@server/infrastructure/runArtifacts/index.js'
import {
  getVirusScanner,
  type VirusScanner,
} from '@server/infrastructure/virusScanning/index.js'
import { findById, getFileDeleteGeneration } from './testDataSetRepository.js'

// ── File-cell persisted shapes (relocated from the legacy
// `db/models/TestData` model when that model became
// credentials-only). These describe a stored file ref + cell +
// the file-column def; the unified TestDataSet materializer and
// repository type against them.
/** Persisted reference to one stored file.
 *
 * Shape mirrors the data we want to keep auditable + verifiable for
 * the lifetime of any run that referenced the bytes: sha256 keys the
 * S3 object; size + originalName + browser-supplied MIME are recorded
 * for operator UX; `detectedMime` (magic-byte sniff) is the
 * authoritative MIME signal — the allowlist gate validates against THIS,
 * not against `uploadedMime` (the browser-supplied value), as the
 * security stack design requires.
 *
 * The S3 object key is reconstructed from `sha256` + the cell's
 * `(orgId, sharedSetId, columnId)` rather than stored verbatim — keeping
 * the key derivation in `sharedSetFileKey()` means a future re-keying
 * is a one-line change.
 *
 * Audit-only fields (`uploadedMime`, `scanResult`, `scanProvider`) are
 * deliberately included even though only `sha256`/`size`/`originalName`/
 * `detectedMime` are needed to materialize at runtime — the security
 * trail is part of the resource, not a separate log to correlate. */
export interface IFileRef {
  /** Hex-encoded SHA-256 of the file bytes. Keys the S3 object;
   * verified by the materializer before the bytes are handed to the
   * spec. */
  sha256: string
  /** Byte length of the file. */
  size: number
  /** Operator-visible filename (sanitized upload time). */
  originalName: string
  /** Magic-byte-detected MIME — the authoritative signal that gated
   * the allowlist check. Used by the runtime materializer to set
   * `Content-Type` on local materialization, and surfaced in the
   * Shared Data Set editor so the operator can spot
   * uploaded/detected disagreement. */
  detectedMime: string
  /** Browser- or curl-supplied `Content-Type` of the multipart part.
   * Recorded for audit; NEVER used for authorization decisions —
   * `detectedMime` is the only trusted signal. */
  uploadedMime: string
  /** Virus-scan outcome at upload time — always `'clean'` for any
   * stored FileRef. Persisted so a later audit (e.g. "did this run
   * use only files scanned by ClamAV signature DB after date X?")
   * is answerable without re-scanning. */
  scanResult: 'clean'
  /** Provider name from the `VirusScanner` interface
   * (`'clamav' | 'mock' | …`). Audit trail for which engine declared
   * the file clean. */
  scanProvider: string
  /** Wall-clock upload time. */
  uploadedAt: Date
}

/** Persisted "file cell" — one column-cell's value when the column is
 * `type: 'file'`. v1 enforces max-1 entry in `files[]`; the array
 * shape lets a future cap-lift land as a multi-file extension with
 * zero migration (a settled design decision). */
export interface IFileCell {
  /** Always length 1 in v1. Future multi-file lift just relaxes the
   * cap. Empty array is NOT a valid state — an unset file cell is
   * absence of the `IFileCell` from the row's `values` entirely. */
  files: IFileRef[]
}

/**
 * The file references one stored file value holds, in either shape a row
 * can hold: a single reference, as an upload saves it today
 * (`setFileCell`), or `{ files: [...] }`, the older cell shape. The one
 * reader for both, so no caller reads one shape and silently skips the
 * other.
 */
export function fileRefsOf(value: unknown): IFileRef[] {
  if (!value || typeof value !== 'object') return []
  const v = value as { sha256?: unknown; files?: unknown }
  if (typeof v.sha256 === 'string') return [value as IFileRef]
  if (Array.isArray(v.files)) {
    return v.files.filter((f): f is IFileRef => !!f && typeof (f as IFileRef).sha256 === 'string')
  }
  return []
}

/** Column definition for a Shared Data Set.
 *
 * Column defs give each column a stable id so file-cell S3 keys can
 * bind to a column's identity rather than its (renameable) display
 * name. The schema stays additive: existing rows use the unchanged
 * `columns: string[]` array; `columnDefs[]` parallels it for columns
 * that need richer metadata (today: file-typed columns). The id is
 * UUID-shaped — same path-safety class the run-artifact key already
 * enforces, so `assertSafePathSegment` works against it as-is.
 *
 * Lookup rule: a column NAME from `columns[]` is the row-values key;
 * a column DEF in `columnDefs[]` carries the type + stable id keyed
 * by `name`. The two stay in sync via the existing column-add /
 * column-rename UI paths (the rename also moves the matching
 * def). Text-only sets that never use a file column
 * leave `columnDefs` undefined — additive, no migration. */
export interface ISharedSetColumnDef {
  /** UUID, stable across renames. Becomes the `<columnId>` path
   * segment in the per-org file S3 key. */
  id: string
  /** Display name — kept duplicated with `columns[name]` so callers
   * that read only `columnDefs` (the frontend, planner
   * during fresh-data resolution) don't need a second join. */
  name: string
  /** Column value type. v1 sees only `'text'` (today's implicit
   * default) and `'file'`. Future types (number,
   * date, boolean) extend this enum additively. */
  type: 'text' | 'file'
}

/** Default MIME allowlist for v1. PDFs,
 * common raster images, modern Office formats, plain text. Legacy
 * DOC / XLS deliberately excluded — they can carry macros even a
 * modern AV misses (a settled design decision).
 *
 * Operator override lives in `SHARED_SET_FILE_MIME_ALLOWLIST` —
 * comma-separated list of MIME types replaces (NOT extends) the
 * default. Set explicitly when a customer needs a domain-specific
 * MIME the default omits. */
const DEFAULT_MIME_ALLOWLIST = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'text/plain',
] as const

/** Filename-extension allowlist. Cheap-rejection gate BEFORE we
 * touch the buffer's magic bytes. The MIME allowlist is the
 * authoritative gate; this is a defense-in-depth layer that catches
 * the obvious bad inputs (`.exe`, `.sh`, `.bat`) before any
 * expensive work.
 *
 * Derived from the same allowlist as the MIMEs — each MIME maps to
 * one or two allowed extensions. The intersection of the two lists
 * is the effective allowed set. Kept as a code constant rather than
 * an env var because the mapping is mechanical from the MIME list. */
const EXTENSION_ALLOWLIST = new Set([
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'docx',
  'xlsx',
  'csv',
  'txt',
])

/** Sentinel returned by the orchestrator. Discriminated union — the
 * route branches on `.kind` to pick the HTTP status. */
export type UploadFileCellResult =
  | {
      kind: 'ok'
      /** The persisted-shape ref. Caller (route) writes it via the
       * TestData repo. */
      ref: IFileRef
      /** True iff the same orgId already had an object at this sha
       * (per-org dedup). The bytes were not re-uploaded — the
       * existing object's metadata satisfies the new cell.
       * Surfaced for observability only; the route's response shape
       * doesn't differentiate. */
      dedupHit: boolean
      /** The set's `fileDeleteGeneration`, read before storage was
       * checked. Pass it to `setFileCell`, which refuses the save if the
       * cleanup deleted a file from the set in between. */
      fileGeneration: number
    }
  | {
      kind: 'rejected'
      /** Stack stage that rejected. Surfaces in the route response
       * + observability log. */
      stage:
        | 'size-cap'
        | 'extension-allowlist'
        | 'mime-allowlist'
        | 'virus-scan'
      /** Operator-readable rejection detail. */
      detail: string
      /** Names of virus-scan signatures matched, when
       * `stage === 'virus-scan'` and the rejection came from an
       * infected verdict. Absent on other rejection paths. */
      signatures?: string[]
    }
  | {
      kind: 'scannerUnavailable'
      /** Operator-readable scanner-down reason, surfaced verbatim
       * from the `VirusScanner` implementation. The route maps this
       * to HTTP 503 — a settled design decision (NEVER bypass on
       * scanner outage). */
      detail: string
    }

export interface UploadFileCellInput {
  /** Owning org of the variant the cell belongs to. Used as the
   * S3 key prefix segment AND as the per-org dedup scope. */
  orgId: string
  /** Owning shared-data-set id. */
  setId: string
  /** Stable column id (NOT display name) — the second key segment. */
  columnId: string
  /** Sanitized filename the operator supplied. The route's
   * `sanitizeFilename` is the only sanitizer; we trust the input
   * here. Used for the extension check, audit, and operator UI. */
  originalName: string
  /** Browser-supplied Content-Type. Recorded for audit; NEVER
   * authoritative (the security stack gates on `detectedMime`). */
  uploadedMime: string
  /** File bytes. Already enforced by multer at the route's
   * pre-stack `limits.fileSize`; the size-cap gate here is the
   * defense-in-depth layer for direct (non-route) callers. */
  buffer: Buffer
}

/** Optional dependency-injection seam — tests pass mocked scanners
 * / stores / env without monkey-patching the production factories. */
export interface UploadFileCellDeps {
  scanner?: VirusScanner
  store?: SharedSetFileStore
  /** Cap in bytes. Default derived from `MAX_SHARED_SET_FILE_MB`. */
  maxBytes?: number
  /** Override the MIME allowlist for tests / non-route call sites.
   * The production default is read from
   * `SHARED_SET_FILE_MIME_ALLOWLIST` (comma-separated), falling
   * through to `DEFAULT_MIME_ALLOWLIST`. */
  mimeAllowlist?: Iterable<string>
  /** Test-only override of `Date.now` so timestamp comparisons in
   * tests are deterministic. Production callers leave undefined. */
  now?: () => Date
}

/** Run the full security stack and (on success) write the bytes to
 * S3 + return the FileRef the caller should persist on the cell.
 *
 * Pure orchestration — no Mongo writes. The caller writes the FileRef
 * back to TestData via the repository. */
export async function uploadFileCell(
  input: UploadFileCellInput,
  deps: UploadFileCellDeps = {},
): Promise<UploadFileCellResult> {
  const maxBytes = deps.maxBytes ?? readMaxBytesFromEnv()
  const mimeAllowlist = new Set(
    deps.mimeAllowlist ?? readMimeAllowlistFromEnv(),
  )
  const scanner = deps.scanner ?? getVirusScanner({ orgId: input.orgId })
  const store = deps.store ?? getSharedSetFileStore()
  const now = deps.now ?? (() => new Date())

  // 1. Size cap. Cheapest possible rejection — buffer length check
  //    before any I/O or magic-byte work.
  if (input.buffer.length > maxBytes) {
    return {
      kind: 'rejected',
      stage: 'size-cap',
      detail: `File size ${input.buffer.length} bytes exceeds the ${maxBytes}-byte cap (MAX_SHARED_SET_FILE_MB).`,
    }
  }

  // 2. Filename extension allowlist. Lowercase, dot-stripped. An
  //    extension-less filename is rejected here — the upload UI
  //    forces an extension on the operator's filesystem already,
  //    so the missing-extension case is almost always an attacker
  //    or a buggy client.
  const ext = extractExtension(input.originalName)
  if (!ext || !EXTENSION_ALLOWLIST.has(ext)) {
    return {
      kind: 'rejected',
      stage: 'extension-allowlist',
      detail: ext
        ? `File extension ".${ext}" is not in the allowed set: ${[...EXTENSION_ALLOWLIST].join(', ')}.`
        : `File "${input.originalName}" has no extension. Add a recognized extension and re-upload.`,
    }
  }

  // 3. Magic-byte sniff. The authoritative MIME signal — we never
  //    trust the browser-supplied value for the allowlist gate.
  const sniff = await sniffContent(input.buffer)

  // 4. MIME allowlist — gated on the DETECTED MIME. The uploaded
  //    MIME is recorded separately for audit (see step 7) but is
  //    never the gate input, as the security stack design requires.
  if (!mimeAllowlist.has(sniff.detectedMime)) {
    return {
      kind: 'rejected',
      stage: 'mime-allowlist',
      detail: `Detected MIME "${sniff.detectedMime}" is not allowed. Allowed: ${[...mimeAllowlist].join(', ')}.`,
    }
  }

  // 5. Virus scan. MANDATORY. A scanner outage rejects the upload
  //    explicitly via the `scannerUnavailable` branch — never
  //    silently bypassed (a settled design decision).
  const scan = await scanner.scan(input.buffer)
  if (scan.kind === 'scannerUnavailable') {
    return { kind: 'scannerUnavailable', detail: scan.reason }
  }
  if (scan.kind === 'infected') {
    return {
      kind: 'rejected',
      stage: 'virus-scan',
      detail: `File rejected by virus scan. Signatures: ${scan.signatures.join(', ')}.`,
      signatures: scan.signatures,
    }
  }

  // 6. Hash + S3 write. SHA-256 is the cell-storage key — same byte
  //    sequence in the same org dedupes to one object. `head` before
  //    `put` to detect a dedup hit; we still issue the `put` only on
  //    miss because S3 PutObject is idempotent but it costs bandwidth.
  const sha = createHash('sha256').update(input.buffer).digest('hex')
  // Noted BEFORE the storage check: if the cleanup deletes these bytes
  // after the check finds them, the count changes and the save refuses.
  const fileGeneration = await getFileDeleteGeneration(input.setId)
  const existing = await store.head(input.orgId, input.setId, input.columnId, sha)
  let dedupHit = false
  if (existing.exists) {
    // Dedup hit — bytes already present in this org under this
    // (setId, columnId, sha) triple. Skip the write; reuse the
    // existing object.
    dedupHit = true
  } else {
    await store.put(
      input.orgId,
      input.setId,
      input.columnId,
      sha,
      sniff.detectedMime,
      input.buffer,
    )
  }

  // 7. Build the FileRef the caller persists. Audit fields
  //    (`uploadedMime`, `scanProvider`) are included — the security
  //    trail lives with the resource, not in a separate log to
  //    correlate.
  const ref: IFileRef = {
    sha256: sha,
    size: input.buffer.length,
    originalName: input.originalName,
    detectedMime: sniff.detectedMime,
    uploadedMime: input.uploadedMime,
    scanResult: 'clean',
    scanProvider: scanner.provider,
    uploadedAt: now(),
  }
  return { kind: 'ok', ref, dedupHit, fileGeneration }
}

/**
 * Call after an upload whose file reference could not be saved. If the
 * data set itself is gone, because its workspace or organization was
 * deleted while the upload was in flight, remove every stored file of
 * that set: with no set left, nothing would ever clean them up. Returns
 * whether it removed them. A set that still exists is left alone, since
 * other rows may use the same stored file.
 *
 * Checking after the write is what closes the gap. The hard delete
 * removes a set's files once before and once after its records go, so a
 * write that lands before that second pass is removed there, and one that
 * lands after it finds the set gone here.
 */
export async function discardFilesIfSetDeleted(
  workspaceId: string,
  orgId: string,
  setId: string,
  deps: { store?: SharedSetFileStore } = {},
): Promise<boolean> {
  if (await findById(workspaceId, setId)) return false
  await (deps.store ?? getSharedSetFileStore()).deleteSet(orgId, setId)
  return true
}

/** Extract the lowercase, dot-stripped extension from a filename.
 * Returns '' for extension-less names. Trailing dots (`foo.`) are
 * treated as no extension. */
function extractExtension(filename: string): string {
  const idx = filename.lastIndexOf('.')
  if (idx < 0 || idx === filename.length - 1) return ''
  return filename.slice(idx + 1).toLowerCase()
}

const DEFAULT_MAX_MB = 25
const MB = 1024 * 1024

function readMaxBytesFromEnv(): number {
  const raw = process.env.MAX_SHARED_SET_FILE_MB
  if (!raw) return DEFAULT_MAX_MB * MB
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_MB * MB
  return parsed * MB
}

function readMimeAllowlistFromEnv(): string[] {
  const raw = process.env.SHARED_SET_FILE_MIME_ALLOWLIST
  if (!raw) return [...DEFAULT_MIME_ALLOWLIST]
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) return [...DEFAULT_MIME_ALLOWLIST]
  return items
}
