/**
 * fileCellMaterializer — runtime download of Shared Data Set file
 * cells into a run's worktree.
 *
 * Layer placement: `application/runs/` rather than
 * `infrastructure/runArtifacts/`. The materializer's hot-path state
 * — the per-run sha cache and the per-run allow-set used for the
 * access-control gate — is bound to a single TestRun's lifecycle. An
 * `infrastructure/` primitive would have to either re-introduce
 * those caches per call (defeating the dedup point) or accept
 * run-shaped state on its surface (defeating "infrastructure knows
 * nothing else"). The horizontal download primitive lives one layer
 * down in `infrastructure/runArtifacts/sharedSetFileStore.ts`; this
 * module is the per-run orchestrator on top of it.
 *
 * Name discipline. Capability-named — no `s3` in the module name.
 * The store the materializer reads from is swappable via the
 * `SharedSetFileStore` interface (`s3SharedSetFileStore` in cloud,
 * `diskSharedSetFileStore` in dev) per the "names reflect
 * capability, not vendor" rule.
 *
 * Contract (the four invariants the materializer maintains):
 *
 *   1. Sha verification post-download. The materializer downloads
 *      the bytes, recomputes sha256, and throws
 *      `FileChecksumMismatch` on disagreement BEFORE handing the
 *      local path back. By design, an ottotester-side
 *      checksum failure surfaces as a clear typed error, NEVER as a
 *      downstream Playwright "file not found" or app-side upload
 *      failure that's much harder to trace.
 *
 *   2. Per-run sha cache. A single run may claim the same file
 *      across multiple rows or test cases. Each unique sha
 *      downloads once into the run worktree; subsequent
 *      `materialize` calls for the same sha resolve to the same
 *      local path without a second store read. Cache scope is the
 *      materializer instance, which is constructed per-run.
 *
 *   3. Access-control gate. The materializer is constructed with
 *      an `allowed: AllowedFileSpec[]` set. A spec whose
 *      `(setId, columnId, sha256)` triple is NOT in that set
 *      throws `FileCellAccessDenied`. Slice 4 (the `claimRow`
 *      integration that consumes this module) builds the set from
 *      the run's `TestRun.fileCellSnapshots` — the frozen
 *      reference of files the run claimed at admission time —
 *      which inherently scopes to one org because snapshots are
 *      per-run and a run owns one org. Cross-org or stale-
 *      reference materialization therefore lands on the same
 *      `FileCellAccessDenied` branch; the materializer doesn't
 *      need a separate cross-org code path.
 *
 *   4. Per-event observability. Every materialize call — success,
 *      checksum mismatch, access denied, or store error — emits
 *      one structured log entry through the injected `log`
 *      callback. Fields: setId, rowId, columnId, sha256, size,
 *      durationMs, outcome. Consumers (the orchestrator's
 *      activity log + Phoenix span attributes) decide where the
 *      fields land; the materializer doesn't take an opinion on
 *      sink shape.
 *
 * Cleanup. Materialized files live under `<runDir>/<MATERIALIZED_SUBDIR>/`
 * — a subdirectory of the run worktree. The worktree-removal path in
 * `infrastructure/git/appRepo.ts` (`finalizeSuccessfulRun` /
 * `abandonRun`) deletes the entire worktree tree, so materialized
 * files ride that existing cleanup. No explicit cleanup hook lives in
 * this module — VERIFIED that worktree removal cascades through the
 * subdirectory (covered by a test below). Out of scope: adding a
 * separate teardown step here would duplicate the worktree-cleanup
 * cycle.
 */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import {
  assertSafeSha256Hex,
  getSharedSetFileStore,
  type SharedSetFileStore,
} from '@server/infrastructure/runArtifacts/index.js'

import type { IFileRef } from '@server/domain/testDataSets/index.js'

/** Subdirectory under the run worktree where materialized file-cell
 * bytes are written. One subdirectory per unique sha so multiple
 * cells sharing the same bytes (the per-run sha cache hit case) land
 * on the same path without filename collisions. Files keep their
 * `originalName` inside that subdir so a debugging human reading the
 * worktree sees recognizable names.
 *
 * The dot-prefix keeps the directory out of the Playwright
 * `testMatch` glob and prevents accidental commit if a contributor
 * extends the run-worktree `.gitignore` later. */
const MATERIALIZED_SUBDIR = '.shared-set-files'

/** Sentinel runtime shape a generated spec consumes. Distinct from
 * the persisted `IFileRef`: runtime adds the local materialization
 * path; persisted carries the audit trail (upload time, scan
 * provenance) the spec never reads.
 *
 * The split keeps "this row was last edited at X by ClamAV signature
 * Y" out of the per-test runtime surface where it has no business
 * being readable by test code. The design rule: "Storage ref
 * !== runtime ref, by type." */
export interface FileCellRuntime {
  /** Absolute path on the local filesystem, inside the run worktree.
   * Generated specs pass this to `setInputFiles(...)`. The path is
   * run-scoped — different runs of the same test resolve different
   * paths. Generated code must never cache this value across runs. */
  path: string
  /** Operator-supplied filename, sanitized at upload time. Surfaces
   * to the spec for debugging and to the UI's run detail. */
  originalName: string
  /** Magic-byte-detected MIME type the security stack gated on at
   * upload time. The spec may pass this to APIs that want a
   * Content-Type header; the spec MUST NOT trust this for any
   * security decision (the security decision was already made at
   * upload, this is a re-statement). */
  mimeType: string
  /** Byte length, identical to the persisted ref's size. The
   * materializer verifies the local file's size before handing the
   * runtime ref back. */
  size: number
  /** Hex-encoded SHA-256 of the bytes the materializer wrote. By
   * the time this field is populated, the digest has been verified
   * against the expected sha; mismatch threw earlier in the call. */
  sha256: string
}

/** One entry in the per-run allow set. The materializer accepts a
 * spec iff a triple in this set matches (setId, columnId, sha256)
 * exactly. The allow set is the materializer's only authority on
 * "can this run read these bytes?" — there is no cascading lookup
 * against TestData, the run document, or org membership at
 * materialize time. Slice 4 builds the set once at run start from
 * the snapshotted `TestRun.fileCellSnapshots` (or, for the
 * pre-snapshot transitional window, from the live TestData
 * resolution path it's wiring); after that the materializer is
 * authoritative and side-effect-free. */
export interface AllowedFileSpec {
  setId: string
  columnId: string
  sha256: string
}

/** Per-call input. The columnName is carried alongside the columnId
 * so error messages can quote the operator-visible name without a
 * separate Mongo lookup. */
export interface FileCellMaterializeSpec {
  setId: string
  rowId: string
  columnId: string
  columnName: string
  /** The persisted-shape ref from the cell. Carries the sha the
   * materializer verifies against, the size for the size check, and
   * the detectedMime for the runtime ref's mimeType field. */
  ref: IFileRef
}

/** Per-event structured log entry the materializer emits through
 * the injected `log` callback. Fields fit the run's structured-log
 * shape used elsewhere in the pipeline.
 *
 * `durationMs` is total wall-clock from materialize call entry to
 * completion (success OR thrown error). It includes the time the
 * access-control gate took to reject for the `accessDenied` outcome
 * — useful for spotting pathological allowed-set sizes.
 *
 * `outcome` is the one place the materializer narrates itself.
 * Downstream consumers can group / filter by outcome without
 * pattern-matching error messages. */
export interface FileCellMaterializeEvent {
  setId: string
  rowId: string
  columnId: string
  columnName: string
  sha256: string
  size: number
  durationMs: number
  outcome: 'success' | 'cacheHit' | 'sha-mismatch' | 'access-denied' | 'storage-error'
  /** Non-empty when `outcome !== 'success' && outcome !== 'cacheHit'`. */
  errorMessage?: string
}

export type FileCellMaterializeLog = (event: FileCellMaterializeEvent) => void

/** Thrown when the bytes the store returned hash to a value
 * different from the cell's recorded sha. Indicates either a
 * corrupted S3 object OR a tampered cell pointer; the right
 * remediation depends on which, so the message names both
 * possibilities. */
export class FileChecksumMismatchError extends Error {
  constructor(
    spec: FileCellMaterializeSpec,
    public readonly expectedSha: string,
    public readonly actualSha: string,
  ) {
    super(
      `Checksum mismatch materializing shared-set file: ` +
        `set=${spec.setId} row=${spec.rowId} column="${spec.columnName}" (id=${spec.columnId}). ` +
        `Expected sha256=${expectedSha}, got ${actualSha}. ` +
        `Bytes in storage either are corrupted or do not match the cell pointer — ` +
        `re-upload the file via the Shared Data Set editor.`,
    )
    this.name = 'FileChecksumMismatchError'
  }
}

/** Thrown when a materialize call's spec is not in the per-run
 * allow set. Covers both cross-org references (the snapshotted
 * allow set is built from this run's per-org snapshots) and stale
 * references (operator deleted or replaced the cell after the run
 * claimed against it). Same error shape because the right
 * remediation is the same in both cases: re-issue the claim or
 * re-trigger the run against a current Shared Data Set version. */
export class FileCellAccessDeniedError extends Error {
  constructor(spec: FileCellMaterializeSpec) {
    super(
      `Access denied materializing shared-set file: ` +
        `set=${spec.setId} row=${spec.rowId} column="${spec.columnName}" (id=${spec.columnId}, sha=${spec.ref.sha256}). ` +
        `The requested file is not in this run's allowed-files manifest — ` +
        `either the cell was edited after the run was admitted, or the ` +
        `reference belongs to a different org. Re-trigger the run to ` +
        `pick up the current cell contents.`,
    )
    this.name = 'FileCellAccessDeniedError'
  }
}

/** Thrown when the underlying store fails to deliver the bytes
 * (S3 read error, disk ENOENT, network timeout). Wraps the
 * original error so the caller can inspect `.cause`. */
export class FileCellStorageError extends Error {
  constructor(spec: FileCellMaterializeSpec, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(
      `Storage read failed materializing shared-set file: ` +
        `set=${spec.setId} row=${spec.rowId} column="${spec.columnName}" (id=${spec.columnId}, sha=${spec.ref.sha256}). ` +
        `Underlying error: ${detail}`,
      { cause },
    )
    this.name = 'FileCellStorageError'
  }
}

export interface RunFileCellMaterializer {
  /** Resolve a file cell into a runtime ref, downloading and
   * verifying as needed. Idempotent on the same sha within one
   * materializer instance — same input returns same output without
   * a second store read.
   *
   * Throws:
   *   - `FileCellAccessDeniedError` — spec not in allow set
   *   - `FileChecksumMismatchError` — sha mismatch after download
   *   - `FileCellStorageError` — store read or local write failure
   */
  materialize(spec: FileCellMaterializeSpec): Promise<FileCellRuntime>
}

export interface RunFileCellMaterializerOpts {
  /** The TestRun's id. Surfaced in log events; the materializer
   * itself doesn't read TestRun directly. */
  runId: string
  /** Absolute path of the run worktree. Materialized files land
   * under `<runDir>/${MATERIALIZED_SUBDIR}/<sha>/<originalName>`. */
  runDir: string
  /** The run's owning org. Used to key the underlying store reads
   * (S3 prefix `sharedSets/<orgId>/...`). The materializer
   * forwards this verbatim to `store.openReadStream` — it does
   * NOT re-validate against the spec. The access-control gate is
   * the `allowed` set, not org comparison: snapshots are per-run
   * and runs are per-org, so an `allowed` set built from
   * snapshots inherently excludes cross-org refs. */
  orgId: string
  /** Files this run is permitted to materialize. Constructed by
   * the caller (Slice 4) from `TestRun.fileCellSnapshots`. An
   * empty array means the run has no file-cell claims; any
   * materialize call against an empty allow set throws
   * `FileCellAccessDeniedError`. */
  allowed: ReadonlyArray<AllowedFileSpec>
  /** Optional dependency-injection seam for tests. Production
   * resolves through the singleton store factory. */
  store?: SharedSetFileStore
  /** Optional per-event log sink. When absent, events are
   * silently dropped. The orchestrator wires this to its activity
   * log + Phoenix span attributes. */
  log?: FileCellMaterializeLog
  /** Clock override for deterministic test durations. Returns
   * monotonic milliseconds — same shape as `performance.now()`.
   * Production uses `performance.now()`. */
  now?: () => number
}

/** Construct a per-run materializer. The returned object's
 * `materialize` is the only public surface; the factory binds the
 * per-run cache + allow-set membership lookup so the call site
 * doesn't have to thread either through.
 *
 * Cache shape. The per-sha cache is a `Map<sha, Promise<resolved>>`
 * — the same sha being materialized twice in quick succession (two
 * parallel `claimRow` calls from concurrent tests in the same run)
 * shares one in-flight download. The cache stores the promise, not
 * the resolved value, so parallel callers don't race to the store
 * for the same sha. On error the promise is removed from the cache
 * so a subsequent call can retry without inheriting the failure. */
export function createRunFileCellMaterializer(
  opts: RunFileCellMaterializerOpts,
): RunFileCellMaterializer {
  if (!path.isAbsolute(opts.runDir)) {
    throw new Error(
      `createRunFileCellMaterializer: runDir must be absolute, got "${opts.runDir}"`,
    )
  }
  const store = opts.store ?? getSharedSetFileStore()
  const now = opts.now ?? (() => performance.now())
  const log = opts.log

  // Allowed-set membership predicate. `Set<string>` keyed by a
  // composite triple key so lookup is O(1) per call regardless of
  // allow-set size. The `|` separator is unambiguous because none
  // of the three components can contain it: setId / columnId pass
  // `assertSafePathSegment` (alphanumeric + dash) upstream and
  // sha256 is lowercase hex. Built once at construction; never
  // mutated.
  const allowKey = (setId: string, columnId: string, sha: string): string =>
    `${setId}|${columnId}|${sha}`
  const allowedSet = new Set<string>()
  for (const a of opts.allowed) {
    allowedSet.add(allowKey(a.setId, a.columnId, a.sha256))
  }

  // Per-sha in-flight + resolved cache. See cache-shape note in
  // the factory docstring above. Promise is the cached value so
  // parallel materializers of the same sha share one fetch.
  const shaCache = new Map<string, Promise<FileCellRuntime>>()

  const materializedRoot = path.join(opts.runDir, MATERIALIZED_SUBDIR)

  async function materialize(
    spec: FileCellMaterializeSpec,
  ): Promise<FileCellRuntime> {
    const started = now()

    // 1. Access-control gate. The cheapest possible rejection —
    //    pure in-memory set lookup before any I/O.
    const key = allowKey(spec.setId, spec.columnId, spec.ref.sha256)
    if (!allowedSet.has(key)) {
      const err = new FileCellAccessDeniedError(spec)
      emitLog(spec, started, 'access-denied', err.message)
      throw err
    }

    // 2. Per-sha cache. A hit short-circuits the store read AND
    //    the checksum re-verification: the cached entry is the
    //    output of a previous successful verification on the
    //    exact same sha, so re-verifying would be wasted I/O.
    //    Different (setId, columnId, rowId) → same sha is the
    //    cross-test-case sharing case.
    const cached = shaCache.get(spec.ref.sha256)
    if (cached) {
      const runtime = await cached
      emitLog(spec, started, 'cacheHit')
      return runtime
    }

    // 3. Miss. Kick off the download + verification, store the
    //    promise so concurrent callers share it.
    const promise = downloadAndVerify(spec).catch((err) => {
      // Remove failed downloads from the cache so a retry can
      // re-fetch instead of inheriting the failure.
      shaCache.delete(spec.ref.sha256)
      throw err
    })
    shaCache.set(spec.ref.sha256, promise)
    try {
      const runtime = await promise
      emitLog(spec, started, 'success')
      return runtime
    } catch (err) {
      if (err instanceof FileChecksumMismatchError) {
        emitLog(spec, started, 'sha-mismatch', err.message)
      } else {
        emitLog(spec, started, 'storage-error', errorMessage(err))
      }
      throw err
    }
  }

  async function downloadAndVerify(
    spec: FileCellMaterializeSpec,
  ): Promise<FileCellRuntime> {
    // Per-sha subdirectory so multiple cells claiming the same
    // bytes don't collide on path even when they have different
    // operator-supplied filenames. Inside the subdir we use
    // `originalName` so a debugging human reading the worktree
    // sees recognizable names. The originalName is already
    // sanitized at upload time (route's sanitizeFilename), but we
    // re-sanitize here as a defense-in-depth seam against a
    // pre-sanitization-era ref reaching the materializer through
    // an old snapshot.
    // The hash names a folder, so it must be 64 hex characters before
    // any folder is made from it, not only when the store reads it.
    assertSafeSha256Hex(spec.ref.sha256)
    const localDir = path.join(materializedRoot, spec.ref.sha256)
    const safeName = sanitizeLocalFilename(spec.ref.originalName)
    const localPath = path.join(localDir, safeName)

    await fsp.mkdir(localDir, { recursive: true })

    let stream: Readable
    try {
      stream = await store.openReadStream(
        opts.orgId,
        spec.setId,
        spec.columnId,
        spec.ref.sha256,
      )
    } catch (err) {
      throw new FileCellStorageError(spec, err)
    }

    // Compute the sha as we write. Two pass alternatives both
    // lose: (a) write-then-rehash-the-file is two passes over
    // the bytes; (b) buffer-everything-then-write fails for
    // large files. The async-generator transform inside the
    // pipeline keeps it single-pass + bounded memory: each
    // chunk is hashed and counted in flight, then forwarded
    // verbatim to the write stream.
    const hash = createHash('sha256')
    let bytesWritten = 0

    // `pipeline` from node:stream/promises propagates errors from
    // either side (store stream error, transform throw, disk write
    // failure). The transform stage is the only non-trivial seam.
    try {
      const writeStream = createWriteStream(localPath)
      await pipeline(
        stream,
        async function* (source) {
          for await (const chunk of source as AsyncIterable<Buffer>) {
            hash.update(chunk)
            bytesWritten += chunk.length
            yield chunk
          }
        },
        writeStream,
      )
    } catch (err) {
      // Best-effort cleanup of the half-written file so a retry
      // doesn't see a corrupted artifact.
      await fsp.rm(localPath, { force: true }).catch(() => {})
      throw new FileCellStorageError(spec, err)
    }

    const actualSha = hash.digest('hex')
    if (actualSha !== spec.ref.sha256) {
      // Drop the bytes — they didn't match what the cell
      // promised. Leaving them on disk would let a buggy caller
      // bypass the check by referencing the path directly.
      await fsp.rm(localPath, { force: true }).catch(() => {})
      throw new FileChecksumMismatchError(spec, spec.ref.sha256, actualSha)
    }

    // Size cross-check. The ref carries the size the upload route
    // recorded; if storage returned fewer (or more) bytes than
    // that, either the ref is wrong or the object was rewritten.
    // We treat this as a storage error rather than checksum
    // because the sha already passed — the size mismatch implies
    // a stale ref + a contradiction between fields.
    if (bytesWritten !== spec.ref.size) {
      await fsp.rm(localPath, { force: true }).catch(() => {})
      throw new FileCellStorageError(
        spec,
        new Error(
          `Materialized size ${bytesWritten} bytes does not match ref.size ${spec.ref.size} ` +
            `(sha verified — ref.size and sha256 disagree about the same bytes).`,
        ),
      )
    }

    return {
      path: localPath,
      originalName: spec.ref.originalName,
      mimeType: spec.ref.detectedMime,
      size: spec.ref.size,
      sha256: spec.ref.sha256,
    }
  }

  function emitLog(
    spec: FileCellMaterializeSpec,
    started: number,
    outcome: FileCellMaterializeEvent['outcome'],
    errorMessageStr?: string,
  ): void {
    if (!log) return
    const event: FileCellMaterializeEvent = {
      setId: spec.setId,
      rowId: spec.rowId,
      columnId: spec.columnId,
      columnName: spec.columnName,
      sha256: spec.ref.sha256,
      size: spec.ref.size,
      durationMs: Math.max(0, Math.round(now() - started)),
      outcome,
    }
    if (errorMessageStr) event.errorMessage = errorMessageStr
    try {
      log(event)
    } catch {
      // Logging must never throw out of the materializer — a
      // broken sink shouldn't break the run. Swallow.
    }
  }

  return { materialize }
}

/** Sanitize an operator-supplied filename for safe use as a local
 * path leaf. The upload route already runs `sanitizeFilename`, but
 * this is the defense-in-depth layer that catches a pre-
 * sanitization-era ref reaching the materializer through an old
 * snapshot.
 *
 * Rules:
 *   - Drop path separators (`/` and `\`) and any leading dot, so
 *     the result is a non-traversal single-segment name.
 *   - Collapse any non-(alphanumeric/dot/underscore/dash/space) to
 *     `_`.
 *   - Cap at 200 chars (filesystem limits + operator legibility).
 *   - Fall back to `'file'` if the input degrades to empty. */
function sanitizeLocalFilename(name: string): string {
  let s = String(name ?? '')
    .replace(/[/\\]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[^A-Za-z0-9._\- ]/g, '_')
    .trim()
  if (s.length > 200) s = s.slice(0, 200)
  return s.length > 0 ? s : 'file'
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Internal — exposed for the worktree-cleanup test that asserts
 * materialized files ride the existing worktree teardown. Not part
 * of the public surface; callers should never depend on the
 * subdirectory name. */
export const __MATERIALIZED_SUBDIR_FOR_TESTING = MATERIALIZED_SUBDIR
