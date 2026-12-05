/**
 * RunArtifactStore — the storage abstraction for run artifacts
 * (Playwright html-report, test-results, traces).
 *
 * Artifacts used to live directly on the EC2 instance's local
 * filesystem, coupling their durability to instance lifetime. This
 * interface is the seam that decouples them: a `DiskRunArtifactStore`
 * for local development and an `S3RunArtifactStore` for the cloud.
 * Callers — the pipeline finalize step (writer) and
 * the report-serving route (reader) — speak only to this interface
 * and never touch a filesystem path or an S3 key directly.
 *
 * The store speaks in `RunArtifactRef` — a structured locator of
 * immutable identifiers, NOT a pre-formatted string key. Each
 * implementation maps the ref to its own physical layout:
 *   - DiskRunArtifactStore → a directory tree under the state dir
 *   - S3RunArtifactStore   → the `runs/<orgId>/<workspaceId>/…` object prefix
 * Keeping the ref structured (rather than a flat key the caller
 * formats) means a layout change is a one-line edit inside one
 * implementation, not a grep across every call site.
 */
import type { Readable } from 'node:stream'

/**
 * Immutable locator for one run's artifacts. Every segment is an
 * id-shaped token — a UUID for workspace / application / variant /
 * run, a Better Auth ObjectId for `orgId`; all hex digits + hyphens,
 * validated as such. Ids, not names, so an application or workspace
 * rename never moves the artifacts.
 *
 * `orgId` leads the key (`runs/<orgId>/<workspaceId>/…`) so a future
 * per-org retention policy can be expressed as an S3 lifecycle rule
 * filtered on the `runs/<orgId>/` prefix — without a re-key migration.
 */
export interface RunArtifactRef {
  orgId: string
  workspaceId: string
  applicationId: string
  variantId: string
  runId: string
}

/** Result of a `head` probe — existence plus lightweight metadata. */
export interface RunArtifactStat {
  exists: boolean
  /** Byte size of the object. Absent when `exists` is false. */
  size?: number
  /** Last-modified timestamp. Absent when `exists` is false. */
  lastModified?: Date
}

export interface RunArtifactStore {
  /**
   * Whether the storage deletes runs past the age limit on its own.
   * True for S3, where the bucket's expiry rule does it. False for
   * disk, which has no such rule, so the daily cleanup deletes old
   * runs itself through `deleteRun`. The cleanup reads this flag
   * rather than asking which kind of store it has.
   */
  readonly expiresRunsItself: boolean

  /**
   * Upload every file under `localDir` (recursively) for the given
   * run. Each file is stored at `<keyPrefix>/<path-relative-to-localDir>`.
   *
   * `keyPrefix` lets the caller preserve a logical grouping — e.g.
   * the pipeline uploads the worktree's `html-report/` directory with
   * `keyPrefix='html-report'` so the reader can later request
   * `html-report/index.html`. Defaults to '' (upload at the run root).
   *
   * Idempotent: re-uploading overwrites. Empty / missing `localDir`
   * is a no-op rather than an error — a run that produced no
   * artifacts of a given kind shouldn't fail finalize.
   */
  putTree(ref: RunArtifactRef, localDir: string, keyPrefix?: string): Promise<void>

  /**
   * Open a readable stream for one artifact file. `relPath` is the
   * forward-slash path within the run (e.g. `html-report/index.html`).
   * Rejects if the file does not exist — callers that need a
   * graceful "missing" branch should `head` first.
   */
  openReadStream(ref: RunArtifactRef, relPath: string): Promise<Readable>

  /** Existence + metadata probe for one artifact file. Never throws
   * for a missing file — returns `{ exists: false }`. */
  head(ref: RunArtifactRef, relPath: string): Promise<RunArtifactStat>

  /** Remove every artifact for one run. On disk, the daily cleanup
   * calls this for runs past the age limit; on S3 the bucket's expiry
   * rule does that job instead (see `expiresRunsItself`). A run with
   * no stored artifacts is a no-op, not an error. */
  deleteRun(ref: RunArtifactRef): Promise<void>

  /** Remove every run of one workspace (`runs/<org>/<ws>/`). Called by
   * the deleted-data cleanup before it removes the workspace's records.
   * A workspace with no stored runs is a no-op, not an error. */
  deleteWorkspace(orgId: string, workspaceId: string): Promise<void>

  /** Remove every run of one organization (`runs/<org>/`). Called by
   * the deleted-data cleanup before it removes the organization's
   * records. An organization with no stored runs is a no-op. */
  deleteOrg(orgId: string): Promise<void>

  /** Remove ONLY the heavy Playwright trace files for one run (the
   * `traces/` tree + every `trace*.zip`), keeping the html-report and
   * everything else (traces-only retention). Used by the trace-
   * retention sweep so an aged run's report still opens — only the deep
   * trace-viewer drill-down is gone. Idempotent: a run with no traces
   * (or already pruned) is a no-op, not an error. Membership is decided
   * by `isTraceArtifactKey` so both stores agree on what a "trace" is. */
  deleteTraces(ref: RunArtifactRef): Promise<void>
}
