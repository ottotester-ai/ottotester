/**
 * rowFileMaterialization — shared helper that walks a row's
 * `fileValues`, materializes each file cell into the run worktree, and
 * builds the snapshot entries the caller persists onto the run.
 *
 * The live consumer is the unified runtime data resolver
 * (`application/runs/runtimeDataResolver.ts`): when a spec calls
 * `readData(...)`, the resolver materializes the resolved row's
 * `TestDataSet` file cells through `materializeRowFiles` so the bytes
 * land in the run worktree and the FileRefs snapshot onto the run. The
 * legacy pool-claim and static-mode pre-execute call sites (which read
 * the retired `TestData.sharedSets[]`) were removed with the embedded
 * test-data model.
 *
 * Layer placement. The helper lives in `application/runs/` rather than
 * `domain/testDataSets/`. It composes the per-run materializer (an
 * `application/runs/` primitive — Slice 3) with a snapshot write
 * (delegated to the caller, who owns the run via `domain/testRuns/`),
 * and that composition is run-orchestration. `domain/testDataSets/`
 * already does its part by SHAPING the row + emitting `fileValues`;
 * making the materialization happen is the application's job.
 *
 * Helper-vs-call-site split. The helper does ONE thing per
 * `materializeFileCellsInRow` call: materialize a single row's file
 * cells against one run + one test case + one shared set. Building the
 * allow set, instantiating the materializer, and persisting the
 * snapshot stay with the caller — keeps the helper's surface tight
 * and lets each call site sequence the materializer build against its
 * own lifecycle (per-claim for the pool route, per-test-case for the
 * orchestrator). The duplication between call sites is mechanical
 * (build materializer → call helper → persist snapshot) and small
 * enough that an over-fitted facade would obscure more than it
 * abstracts.
 *
 * What this module covers. Materialization + snapshot write are the
 * load-bearing pieces. The runtime helper that exposes
 * `FileCellRuntime` to the spec body (matching the `claimRow` shape) is
 * the unified runtime data resolver, and the generated spec passes the
 * file on with `setInputFiles(data.<column>.path)`. This module holds
 * every server-side mechanic that helper needs — including the
 * persisted snapshot that lets a replay re-materialize from frozen refs
 * even after the source Shared Data Set has moved on, so a replay stays
 * reproducible.
 */
import {
  createRunFileCellMaterializer,
  type AllowedFileSpec,
  type FileCellMaterializeLog,
  type FileCellRuntime,
  type RunFileCellMaterializer,
} from '@server/application/runs/fileCellMaterializer.js'
import type { FileCellSnapshotEntry } from '@server/domain/testRuns/runRepository.js'
import type { IFileCell, IFileRef, ISharedSetColumnDef } from '@server/domain/testDataSets/index.js'

/** One row's file-cell content, shaped to be agnostic between the
 * pool-row source (`ISharedSetPoolRow.fileValues`) and the static-row
 * source (`IDataRow.fileValues`). Both surface as a `columnName ->
 * IFileCell` map; the helper doesn't care which kind of row it came
 * from. Empty / undefined means the row has no file cells — the
 * helper short-circuits and returns an empty result. */
export type RowFileCells = Record<string, IFileCell> | undefined

/** Per-call input to the helper. */
export interface MaterializeRowFilesInput {
  /** Shared data set the row belongs to. Scopes the allow-set key +
   * snapshot's logging context. Pool rows belong to one set by
   * construction; static rows take the set from the `linkedSetIds`
   * entry that supplied the file column. */
  setId: string
  /** Test case that claimed this row. Frozen onto every snapshot
   * entry — see FileCellSnapshotEntry for why testCaseId is a value
   * field rather than a path segment. */
  testCaseId: string
  /** Row identity. For pool rows this is the claim id; for static
   * rows the synthesized `IDataRow.id`. Both surface in the
   * snapshot for replay diagnostics. */
  rowId: string
  /** Column-name → file-cell map sourced from the row (the
   * `fileValues` field on either row shape). */
  rowFileCells: RowFileCells
  /** Set's column definitions. Used to map `columnName → columnId +
   * type` so the helper only materializes columns whose `type ===
   * 'file'`. A `fileValues` entry on a non-file column is a
   * malformed write (Slice 1's orchestrator rejects it at upload
   * time); the helper logs + skips defensively rather than throwing
   * — letting the run continue is the right tradeoff because the
   * spec consuming the row would fail downstream anyway with a
   * clearer error. Caller usually passes the live `columnDefs` from
   * the resolved set. */
  columnDefs?: ReadonlyArray<ISharedSetColumnDef>
  /** Per-row materializer instance. The caller builds this against
   * the row's file cells (see `buildAllowedFromRow`) — the same
   * materializer should NOT be reused across rows because its
   * allow set is per-row by construction. Across cells in ONE row
   * the materializer's sha cache lets duplicated bytes (same sha
   * in two cells) download once; across rows the allow set
   * changes, so reuse would either over- or under-permit. */
  materializer: RunFileCellMaterializer
}

/** Per-call output. The runtime-shape `fileValues` is what the
 * caller surfaces back to the test subprocess (over HTTP for the
 * pool path; on-disk material + snapshot for the static path). The
 * `snapshotEntries` are the persistence the caller commits via
 * `runRepository.addFileCellSnapshots` — keyed by `testCaseId` at
 * the call site, not here, because one call MIGHT be on behalf of
 * a test case that doesn't yet have a stable id (multi-row runner
 * paths). */
export interface MaterializeRowFilesResult {
  /** Column-name → `FileCellRuntime`. Same shape `claimRow(...)`
   * surfaces to the spec for fresh-data fields, just typed for
   * file cells. Empty when the row has no file columns. */
  fileValues: Record<string, FileCellRuntime>
  /** Persisted-shape entries the caller writes onto the run. Empty
   * when nothing was materialized. */
  snapshotEntries: FileCellSnapshotEntry[]
}

/** Materialize every file cell on a row and shape both the runtime
 * surface (for the test subprocess) and the snapshot entries (for
 * persistence on `TestRun.fileCellSnapshots[testCaseId]`).
 *
 * Per-column ordering is deterministic by column-name sort so the
 * snapshot's array order is stable across calls — a replay diffing
 * snapshots between runs doesn't trip on incidental key-order
 * changes. The materializer's per-sha cache deduplicates work when
 * two cells share the same bytes within one row.
 *
 * Failure model. Any thrown error from the materializer
 * (`FileCellAccessDeniedError`, `FileChecksumMismatchError`,
 * `FileCellStorageError`) propagates verbatim. By design,
 * a materialization failure surfaces as a distinct ottotester-side
 * error visible in the run's activity log, NOT as a downstream
 * Playwright "file not found." The caller decides whether to abort
 * the run, fail the test case, or retry — the helper doesn't take
 * an opinion. */
export async function materializeFileCellsInRow(
  input: MaterializeRowFilesInput,
): Promise<MaterializeRowFilesResult> {
  const cells = input.rowFileCells
  if (!cells || Object.keys(cells).length === 0) {
    return { fileValues: {}, snapshotEntries: [] }
  }

  // O(1) lookup of column type + id by name. Built once per call.
  // Unknown names (a `fileValues` entry whose column was deleted)
  // are skipped defensively; a deletion in flight is a known
  // race the operator can resolve by re-uploading.
  const defByName = new Map<string, ISharedSetColumnDef>()
  for (const def of input.columnDefs ?? []) {
    defByName.set(def.name, def)
  }

  const fileValues: Record<string, FileCellRuntime> = {}
  const snapshotEntries: FileCellSnapshotEntry[] = []

  // Stable iteration order so the snapshot array is reproducible.
  // Sorting by column name (not by columnId) matches the operator-
  // visible shape — a future audit comparing two runs' snapshots
  // sees consistent ordering regardless of column-add chronology.
  const names = Object.keys(cells).sort()

  for (const columnName of names) {
    const cell = cells[columnName]
    // Defensive: an empty cell shouldn't exist (Slice 1's validator
    // enforces `files.length === 1`), but a malformed legacy doc
    // shouldn't crash the entire row's materialization.
    const ref: IFileRef | undefined = cell?.files?.[0]
    if (!ref) continue

    const def = defByName.get(columnName)
    // Skip cells whose column either no longer exists OR isn't
    // file-typed. The same Slice 1 invariant (route writes
    // file cells only after the column is verified file-typed)
    // means this branch is unreachable in well-formed data; it's
    // here so a partial schema migration doesn't blow up a run.
    if (!def || def.type !== 'file') continue

    const runtime = await input.materializer.materialize({
      setId: input.setId,
      rowId: input.rowId,
      columnId: def.id,
      columnName,
      ref,
    })

    fileValues[columnName] = runtime
    snapshotEntries.push({
      // testCaseId and setId frozen on every entry per the snapshot
      // shape — see FileCellSnapshotEntry in runRepository for the
      // hazards keying these as Mongo path segments instead of value
      // fields had. testCaseId is threaded onto the
      // entry by the caller (it's per-call, not per-row); we set
      // setId here from input.setId, which is the same set the
      // allow-set was built against.
      testCaseId: input.testCaseId,
      setId: input.setId,
      columnId: def.id,
      columnName,
      // Re-shape the ref into the snapshot's frozen shape. Even
      // though `IFileRef` and the snapshot shape are byte-identical
      // today, the explicit copy is the freeze-point — a future
      // additive field on `IFileRef` must not silently flow into
      // legacy snapshot reads.
      file: {
        sha256: ref.sha256,
        size: ref.size,
        originalName: ref.originalName,
        detectedMime: ref.detectedMime,
        uploadedMime: ref.uploadedMime,
        scanResult: ref.scanResult,
        scanProvider: ref.scanProvider,
        uploadedAt: ref.uploadedAt,
      },
    })
  }

  return { fileValues, snapshotEntries }
}

/** Build the per-row allow set from a row's `fileValues`. The
 * materializer's access-control gate (Slice 3) is the only authority
 * on "can this run read these bytes?" — its allow set is the union
 * of `(setId, columnId, sha256)` triples a run is permitted to fetch.
 * At claim time the row's OWN file cells ARE that permission: the
 * claim is the moment the run is bound to these specific refs, and
 * any divergence between the row + the materializer's allow set
 * would be a self-inflicted access denial.
 *
 * For replay paths that re-materialize from snapshots, the allow
 * set is built from `TestRun.fileCellSnapshots` instead — same
 * shape, frozen content. Both paths route through this exact data
 * structure so the materializer doesn't care which it is.
 *
 * Helper kept here (rather than inlined at the call site) because
 * the (columnName → columnId) hop is the same shape the
 * materializer step needs and bundling it avoids two parallel
 * lookups on every claim. */
export function buildAllowedFromRow(
  setId: string,
  rowFileCells: RowFileCells,
  columnDefs: ReadonlyArray<ISharedSetColumnDef>,
): AllowedFileSpec[] {
  const allowed: AllowedFileSpec[] = []
  if (!rowFileCells) return allowed
  const defByName = new Map<string, ISharedSetColumnDef>()
  for (const def of columnDefs) defByName.set(def.name, def)
  for (const [columnName, cell] of Object.entries(rowFileCells)) {
    const ref = cell?.files?.[0]
    if (!ref) continue
    const def = defByName.get(columnName)
    if (!def || def.type !== 'file') continue
    allowed.push({ setId, columnId: def.id, sha256: ref.sha256 })
  }
  return allowed
}

/** Convenience wrapper: build a per-row materializer + materialize
 * the row's file cells + return the result. Pool and static paths
 * both use this entry point so the materializer's per-row lifecycle
 * is identical between them.
 *
 * `log` is optional — when present, the materializer's per-event
 * structured log routes through it (see `FileCellMaterializeEvent`
 * in Slice 3). The orchestrator wires this into the run's activity
 * log + Phoenix span attributes; the HTTP route can wire a console
 * sink or drop entirely.
 *
 * `store` is the same DI seam Slice 3's factory exposes — present
 * in tests as a fake store, absent in prod (resolves to the
 * singleton `getSharedSetFileStore()` factory). */
export interface MaterializeRowFilesOpts {
  runId: string
  /** Run's owning org. Forwarded to the materializer as the S3
   * prefix segment; the access-control gate is the allow set, not
   * the org comparison. */
  orgId: string
  /** Absolute path of the run worktree. The materializer writes
   * downloaded files under `<runDir>/.shared-set-files/<sha>/...`. */
  runDir: string
  setId: string
  /** Test case that claimed this row. Frozen onto every snapshot
   * entry; see `FileCellSnapshotEntry`. */
  testCaseId: string
  rowId: string
  rowFileCells: RowFileCells
  columnDefs: ReadonlyArray<ISharedSetColumnDef>
  log?: FileCellMaterializeLog
  /** DI seam — tests inject a pre-built materializer (typically a
   * stub) instead of letting the wrapper construct one. When
   * present, `orgId` / `runDir` / `log` / `store` are ignored. */
  materializer?: RunFileCellMaterializer
  /** DI seam — tests pass a fake `SharedSetFileStore`. Forwarded
   * directly to `createRunFileCellMaterializer`. */
  store?: Parameters<typeof createRunFileCellMaterializer>[0]['store']
}

export async function materializeRowFiles(
  opts: MaterializeRowFilesOpts,
): Promise<MaterializeRowFilesResult> {
  // Per-row materializer; allow set built from the row's own
  // file cells per the invariant in `buildAllowedFromRow`.
  const materializer =
    opts.materializer ??
    createRunFileCellMaterializer({
      runId: opts.runId,
      runDir: opts.runDir,
      orgId: opts.orgId,
      allowed: buildAllowedFromRow(opts.setId, opts.rowFileCells, opts.columnDefs),
      log: opts.log,
      store: opts.store,
    })
  return materializeFileCellsInRow({
    setId: opts.setId,
    testCaseId: opts.testCaseId,
    rowId: opts.rowId,
    rowFileCells: opts.rowFileCells,
    columnDefs: opts.columnDefs,
    materializer,
  })
}
