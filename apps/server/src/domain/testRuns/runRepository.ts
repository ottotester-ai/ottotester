/**
 * runRepository — single import site for the `TestRun` Mongoose model.
 *
 * Consolidates the previously-scattered direct accesses to `TestRun` from
 * the routes (CRUD + paginated list), the schedule dispatcher (run
 * persistence on schedule fire and on completion), the pipeline
 * orchestrator (commitSha write at finalize), the checkpoint
 * shared-repos wrapper (phase tracking + finalize), the auth middleware
 * (workspace projection used to gate `/api/runs/:runId/...`), the hint
 * upsert grace-window query, and the server-startup orphan reaper.
 * No other module imports `TestRun` from `db/models/`
 * — every read/write goes through one of the functions exported here.
 *
 * Mirrors the shape established by `domain/testSuites/suiteRepository.ts`:
 * module-level functions, no class wrapper, `lean<T>()` projections where
 * callers don't need a full Mongoose document.
 */

import { randomBytes } from 'node:crypto'
import { TestRun, type ITestRun, type RunPhase } from '@server/db/models/TestRun.js'
import type { ITestResult } from '@server/db/models/TestRun.js'
import { assertPlainFields, firstNonFieldKey } from '@server/db/scoped.js'

export type { ITestRun, ITestResult, RunPhase }

// ── Projection types ───────────────────────────────────────────────────

/** Projection used by the auth middleware + WS handshake to gate the
 * flat `/api/runs/:runId/...` routes by workspace membership. Only
 * `workspaceId` is read — everything else stays out of the wire. */
export interface RunAuthProjection {
  workspaceId: string
}

/** Projection used by `resolveRunArtifactRef` in apps/server/src/index.ts.
 * A RunArtifactRef is `{ workspaceId, applicationId, variantId, runId }`;
 * runId is the lookup key, so the run document supplies the other
 * three. */
export interface RunArtifactsLookupProjection {
  applicationId: string
  variantId: string
  workspaceId: string
  /** When the run started. The file routes use it to say how old a
   * run whose files were deleted is. */
  startedAt?: Date
  /** Set when the daily cleanup deleted this run's files. The file
   * routes check it before asking the store, so a deleted run answers
   * "deleted" rather than "not found". */
  artifactsDeletedAt?: Date
}

/** Projection used by hintUpsert's grace-window query. Reads only the
 * `_id` (the runId) of the most recent N runs for a variant. */
export interface RunIdProjection {
  _id: string
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a run by its `_id`, scoped to a workspace. Defense-in-depth
 * tenancy guard for the route layer's `GET /api/test-runs/:id`. Returns
 * the live Mongoose document (route currently `res.json`s it directly
 * — keep that contract). */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestRun | null> {
  return TestRun.findOne({ _id: id, workspaceId })
}

/** Existence check scoped to a workspace. Used by the logs route to
 * verify the caller's workspace owns the run before exposing its log
 * stream. Returns `true` when present. */
export async function existsByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<boolean> {
  const exists = await TestRun.exists({ _id: id, workspaceId })
  return exists !== null
}

/** Paginated list within a workspace, sorted recent-first. Backs
 * `GET /api/test-runs`. */
export async function listByWorkspacePage(opts: {
  workspaceId: string
  skip: number
  limit: number
}): Promise<{ runs: ITestRun[]; total: number }> {
  const filter = { workspaceId: opts.workspaceId }
  const [runs, total] = await Promise.all([
    TestRun.find(filter).sort({ startedAt: -1 }).skip(opts.skip).limit(opts.limit),
    TestRun.countDocuments(filter),
  ])
  return { runs, total }
}

/** Recent runs for an application within a workspace, sorted recent-first.
 * Capped at 50 by the route — we expose the limit explicitly so callers
 * size it consciously. Backs `GET /api/test-runs/by-app/:appId`. */
export async function listByApplicationInWorkspace(opts: {
  applicationId: string
  workspaceId: string
  limit: number
}): Promise<ITestRun[]> {
  return TestRun.find({ applicationId: opts.applicationId, workspaceId: opts.workspaceId })
    .sort({ startedAt: -1 })
    .limit(opts.limit)
}

/** Workspace projection used by the auth middleware + WS handshake.
 * Returns just `{ workspaceId }` — callers gate by membership without
 * pulling the full doc. Returns `null` when the run doesn't exist. */
export async function findRunForAuth(runId: string): Promise<RunAuthProjection | null> {
  const doc = await TestRun.findById(runId).select('workspaceId').lean<{ workspaceId?: string }>()
  if (!doc || !doc.workspaceId) return null
  return { workspaceId: doc.workspaceId }
}

/** Projection used by `requireRunToken`. Returns the
 * stored bearer token + workspaceId for a given run, or `null` when
 * the run doesn't exist. The middleware does the constant-time compare
 * against the incoming `Authorization: Bearer ...` header; this
 * function intentionally returns the raw token rather than performing
 * the compare itself so the timing-safe primitive stays in one place
 * (the middleware) and the repository keeps its read-only shape.
 *
 * `subprocessToken` is `select: false` on the schema, so this is one
 * of only two functions that can read it. Every other read of a run
 * doc — including the broadly-used `findById`, the route-layer list/
 * detail handlers, and the auth-projection variant `findRunForAuth` —
 * MUST NOT return it. Pairs with the `toJSON` transform on the schema
 * so any accidental serialization elsewhere also strips it. */
export interface RunSubprocessAuthProjection {
  workspaceId: string
  /** The run's variant, so a save from the run (the results route) is
   * scoped to it from the token, never from what the process sent. */
  variantId?: string
  subprocessToken: string
  /** Whether the run is still pending or running, for a route that
   * answers only while it is (the one-time-code route). */
  active: boolean
}
export async function findRunForSubprocessAuth(
  runId: string,
): Promise<RunSubprocessAuthProjection | null> {
  const doc = await TestRun.findById(runId)
    .select('workspaceId variantId subprocessToken status')
    .lean<{ workspaceId?: string; variantId?: string; subprocessToken?: string; status?: string }>()
  if (!doc || !doc.workspaceId || !doc.subprocessToken) return null
  return {
    workspaceId: doc.workspaceId,
    ...(doc.variantId ? { variantId: doc.variantId } : {}),
    subprocessToken: doc.subprocessToken,
    active: doc.status === 'pending' || doc.status === 'running',
  }
}

/** Companion to `findRunForSubprocessAuth` — used by the orchestrator
 * to read the run's token at execute time so it can copy it into the
 * Playwright subprocess env as `OTTOTESTER_RUN_TOKEN`. Like its
 * sibling, this is one of only two read paths permitted to project
 * the secret. Returns `null` when the run doesn't exist or the field
 * is absent (legacy rows from before run tokens existed). */
export async function findSubprocessTokenForRun(runId: string): Promise<string | null> {
  const doc = await TestRun.findById(runId)
    .select('subprocessToken')
    .lean<{ subprocessToken?: string }>()
  return doc?.subprocessToken ?? null
}

/** Lookup used by the run file routes (`resolveRunArtifactRef`) and
 * the PDF report guards. Returns the ids needed to locate the run's
 * files, plus whether the daily cleanup already deleted them. Null when
 * the run is missing. */
export async function findRunForArtifactsLookup(
  runId: string,
): Promise<RunArtifactsLookupProjection | null> {
  const run = await TestRun
    .findById(runId)
    .select('applicationId variantId workspaceId startedAt artifactsDeletedAt')
    .lean<{
      applicationId?: string
      variantId?: string
      workspaceId?: string
      startedAt?: Date
      artifactsDeletedAt?: Date
    }>()
  if (!run || !run.applicationId || !run.variantId || !run.workspaceId) return null
  return {
    applicationId: run.applicationId,
    variantId: run.variantId,
    workspaceId: run.workspaceId,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.artifactsDeletedAt ? { artifactsDeletedAt: run.artifactsDeletedAt } : {}),
  }
}

/** Live Mongoose document by `_id`, no workspace scope. Used by the
 * checkpoint resume path (`SharedRepos.run.getState`) which already has
 * a runId from in-memory state and just needs the persisted phase
 * markers. */
export async function findById(runId: string): Promise<ITestRun | null> {
  return TestRun.findById(runId)
}

/** Count currently-running TestRuns across a set of workspaceIds.
 * Used by the per-org concurrency gate: the gate
 * resolves the request's workspace → org → all-workspaces-in-org,
 * then counts running runs across that set and rejects with 429 if
 * `>= cap`. Empty `workspaceIds` short-circuits to 0 (an org with
 * no workspaces yet trivially has no concurrent runs). */
export async function countRunningByWorkspaces(workspaceIds: readonly string[]): Promise<number> {
  if (workspaceIds.length === 0) return 0
  return TestRun.countDocuments({
    workspaceId: { $in: workspaceIds },
    status: 'running',
  })
}

/** Runs on a variant that are going: running, or queued to start. A copy
 * of tests into the variant waits for these, since a run reads and writes
 * the tests the copy would change. Queued runs count too: one could start
 * partway through the copy. */
export async function countActiveByVariant(variantId: string, workspaceId: string): Promise<number> {
  return TestRun.countDocuments({
    variantId,
    workspaceId,
    status: { $in: ['pending', 'running'] },
  })
}

/** Recent run ids for a variant — ordered by `startedAt` descending.
 * Powers the hint-upsert grace window: hints authored by the
 * last N runs are protected from mid-run reinforce/supersede. Returns
 * just the run ids; callers wrap them in a `Set` for O(1) membership. */
export async function findRecentRunIdsForVariant(
  variantId: string,
  limit: number,
): Promise<string[]> {
  const runs = await TestRun.find({ variantId })
    .sort({ startedAt: -1 })
    .limit(limit)
    .select('_id')
    .lean<RunIdProjection[]>()
    .exec()
  return runs.map(r => r._id)
}

/** Tags for a set of runs, keyed by runId. The trends query uses this
 * to surface run tags it can no longer read from `RunExecutionSummary`
 * — tags are authoritative on `TestRun`. Runs with
 * no tags are simply absent from the returned map. Empty input
 * short-circuits without a query. `.lean()` returns the Mongoose `Map`
 * field as a plain object. */
export async function findTagsByRunIds(
  runIds: readonly string[],
): Promise<Map<string, Record<string, string>>> {
  const out = new Map<string, Record<string, string>>()
  if (runIds.length === 0) return out
  const docs = await TestRun.find({ _id: { $in: runIds } })
    .select('_id tags')
    .lean<{ _id: string; tags?: Record<string, string> }[]>()
  for (const d of docs) {
    if (d.tags && Object.keys(d.tags).length > 0) out.set(d._id, d.tags)
  }
  return out
}

// ── Comparison-bucket run finders ──────────────────────────────────────

/** One run included in a comparison bucket — the runId plus its
 * `startedAt`. `startedAt` drives both the newest-first run ordering
 * (last-run-wins) and the bucket's date-span metadata. */
export interface ComparisonRunRef {
  runId: string
  startedAt: Date
}

/** A resolved comparison bucket's run set. `runs` is newest-first and
 * capped at the caller's `cap`; `capped` is `true` when more runs
 * matched than the cap allowed — the oldest were dropped. */
export interface ComparisonBucketRuns {
  runs: ComparisonRunRef[]
  capped: boolean
}

/** Shared lean-projection + cap logic for the comparison finders.
 * Fetches `cap + 1` newest-first so the caller learns whether the
 * match set overflowed without a second `countDocuments` round-trip. */
async function findCappedRuns(
  filter: Record<string, unknown>,
  cap: number,
): Promise<ComparisonBucketRuns> {
  const docs = await TestRun.find(filter)
    .sort({ startedAt: -1 })
    .limit(cap + 1)
    .select('_id startedAt')
    .lean<{ _id: string; startedAt: Date }[]>()
  const capped = docs.length > cap
  const kept = capped ? docs.slice(0, cap) : docs
  return {
    runs: kept.map(d => ({ runId: d._id, startedAt: d.startedAt })),
    capped,
  }
}

/** Runs for a variant tagged `tags.release === release`,
 * optionally narrowed to a single suite. Newest-first by `startedAt`,
 * capped at `cap`. Backs the comparison engine's `release` axis; rides
 * the `{ variantId, 'tags.release' }` index. */
export async function findRunsByReleaseTag(opts: {
  workspaceId: string
  variantId: string
  release: string
  suiteId?: string
  cap: number
}): Promise<ComparisonBucketRuns> {
  const filter: Record<string, unknown> = {
    workspaceId: opts.workspaceId,
    variantId: opts.variantId,
    'tags.release': opts.release,
  }
  if (opts.suiteId) filter.testSuiteId = opts.suiteId
  return findCappedRuns(filter, opts.cap)
}

/** Runs for a variant whose `startedAt` falls in `[from, to]`,
 * optionally narrowed to a single suite. Newest-first,
 * capped at `cap`. Backs the comparison engine's `date` axis; rides
 * the `{ variantId, startedAt }` index. */
export async function findRunsByDateWindow(opts: {
  workspaceId: string
  variantId: string
  from: Date
  to: Date
  suiteId?: string
  cap: number
}): Promise<ComparisonBucketRuns> {
  const filter: Record<string, unknown> = {
    workspaceId: opts.workspaceId,
    variantId: opts.variantId,
    startedAt: { $gte: opts.from, $lte: opts.to },
  }
  if (opts.suiteId) filter.testSuiteId = opts.suiteId
  return findCappedRuns(filter, opts.cap)
}

/** Distinct `tags.release` values across a variant's runs
 * — powers the Compare screen's release picker. Workspace-scoped, sorted
 * for a stable dropdown. Runs with no `release` tag contribute nothing
 * (`distinct` skips missing/null). Rides the `{variantId,'tags.release'}`
 * index. */
export async function findDistinctReleaseTags(
  workspaceId: string,
  variantId: string,
): Promise<string[]> {
  const values = await TestRun.distinct('tags.release', { workspaceId, variantId })
  return values
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .sort((a, b) => a.localeCompare(b))
}

/** Run ids for a variant scoped to a single suite
 * — powers the dashboard's suite filter. Workspace-scoped, newest-first
 * by `startedAt`, capped at `cap`. `TestExecution` deliberately does
 * not carry `testSuiteId` (the same lean-schema call made for
 * `testCaseId`), so suite scoping resolves runIds here and the
 * reporting queries constrain on `runId ∈ {…}`. The cap keeps that
 * `$in` list bounded — callers pass their own run limit, and since the
 * reporting queries only ever consider the newest N runs, the newest
 * `cap` suite-runs are exactly the relevant set. Rides the
 * `{variantId, startedAt}` index. */
export async function findRunIdsBySuite(
  workspaceId: string,
  variantId: string,
  suiteId: string,
  cap: number,
): Promise<string[]> {
  const docs = await TestRun.find({
    workspaceId,
    variantId,
    testSuiteId: suiteId,
  })
    .sort({ startedAt: -1 })
    .limit(cap)
    .select('_id')
    .lean<{ _id: string }[]>()
  return docs.map((d) => d._id)
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Input shape accepted by `create`. Permissive (the model owns
 * required-field validation), with one exception: the suite is required,
 * `''` for none. The suite filters and the suite's run rules read it, and
 * a start path that left it out once filed every Run button run under no
 * suite. Pass `buildRunRequest`'s `suiteId`. */
export type CreateTestRunInput = Partial<ITestRun> & {
  workspaceId: string
  testSuiteId: string
}

/** Create a new run. The model auto-generates `startedAt` defaults but
 * callers (the route POST handler, the schedule dispatcher) pass their
 * own `_id` (UUID) plus the rest of the payload. Returns the saved
 * document.
 *
 * Always stamps a fresh `subprocessToken` — 32 random
 * bytes hex-encoded. Callers MUST NOT pass their own; we ignore any
 * inbound value to guarantee one place in the system writes this
 * field. The token authenticates the Playwright test subprocess when
 * it calls back into the `/api/runtime/*` routes for shared-data-set
 * row claims; see `infrastructure/auth/requireRunToken.ts`. */
export async function create(input: CreateTestRunInput): Promise<ITestRun> {
  assertPlainFields(input)
  const run = new TestRun({
    ...input,
    subprocessToken: randomBytes(32).toString('hex'),
  })
  await run.save()
  return run
}

/** Tag-key whitelist. Lowercase alphanumerics plus `-` / `_`,
 * starting with a letter or digit. Excludes `.` and `$` — both
 * forbidden in MongoDB field names (and Mongoose `Map` keys), so an
 * un-whitelisted key would make the `$set` tag write throw. */
const TAG_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

/** True when `key` — already trimmed + lowercased — is a storable tag
 * key. See `TAG_KEY_PATTERN`. Exported so the route layer can reject a
 * bad key with a 400 instead of letting the Mongo write 500. */
export function isValidTagKey(key: string): boolean {
  return TAG_KEY_PATTERN.test(key)
}

/** Normalize a raw run-tag map. Trims keys + values, lowercases
 * keys (the key vocabulary is small — `release`, `environment`, … — so
 * case/whitespace consistency matters), and drops any entry whose key
 * or value is empty, or whose key fails `isValidTagKey`. Values keep
 * their case — they're data (version strings, git SHAs) that can be
 * case-sensitive. A later lowercased key colliding with an earlier one
 * is last-write-wins, the intended dedupe. */
export function normalizeTags(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim().toLowerCase()
    const value = typeof v === 'string' ? v.trim() : ''
    if (key && value && isValidTagKey(key)) out[key] = value
  }
  return out
}

/** Replace a run's tag map, scoped to a workspace. Backs the post-hoc
 * tag editor (`PATCH /api/workspaces/:wid/test-runs/:id/tags`). Tags
 * are normalized before the write. Returns the updated
 * run, or null when the run isn't in the workspace. Whole-map replace
 * is correct here — the editor loads the run's tags and submits the
 * complete desired set. */
export async function setRunTags(
  runId: string,
  workspaceId: string,
  tags: Record<string, unknown>,
): Promise<ITestRun | null> {
  return TestRun.findOneAndUpdate(
    { _id: runId, workspaceId },
    { $set: { tags: normalizeTags(tags) } },
    { returnDocument: 'after' },
  )
}

/** The statuses a run ends in. Once a run has one, nothing a client
 * sends can change it. */
export const FINISHED_RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const

export type RunUpdateResult =
  | { kind: 'updated'; run: ITestRun }
  | { kind: 'not_found' }
  /** The patch tried to change the status of a run that has ended. */
  | { kind: 'finished' }
  /** The patch held a database command or dotted path, or a status a
   * person may not set (`SCREEN_SET_RUN_STATUSES`). */
  | { kind: 'invalid' }

/** The statuses a person may set on a run: a run that failed to start, or
 * one they canceled. A run's other statuses come from the run itself. */
export const SCREEN_SET_RUN_STATUSES = ['failed', 'cancelled'] as const

/** Update a run's status by id, scoped to a workspace. Backs
 * `PUT /api/test-runs/:id`, which the run screen uses to mark a run that
 * failed to start, or that was canceled.
 *
 * Writes `status` and nothing else. Every other field of a run is the
 * server's: its variant, app and template, its results, and above all its
 * `subprocessToken`, which the run-time data route accepts as the run's
 * own. The screen sends the whole run back, so the rest is ignored rather
 * than refused.
 *
 * The update only matches a run that has not ended, or one already in that
 * same status. The check is in the write itself, not in a read before it,
 * so a run that ends between the two cannot slip through. This is what
 * stops a browser that lost track of a run from saving a finished run as
 * failed. With no status to set, the run is returned as it is. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<RunUpdateResult> {
  // An operator or dotted path is refused outright, though only `status`
  // is ever read from the patch.
  if (firstNonFieldKey(patch)) return { kind: 'invalid' }
  if (patch.status === undefined) {
    const run = await TestRun.findOne({ _id: id, workspaceId })
    return run ? { kind: 'updated', run } : { kind: 'not_found' }
  }
  if (typeof patch.status !== 'string' || !(SCREEN_SET_RUN_STATUSES as readonly string[]).includes(patch.status)) {
    return { kind: 'invalid' }
  }
  const filter: Record<string, unknown> = {
    _id: id,
    workspaceId,
    $or: [{ status: { $nin: FINISHED_RUN_STATUSES } }, { status: patch.status }],
  }
  const run = await TestRun.findOneAndUpdate(filter, { $set: { status: patch.status } }, { returnDocument: 'after' })
  if (run) return { kind: 'updated', run }
  if (await TestRun.exists({ _id: id, workspaceId })) return { kind: 'finished' }
  return { kind: 'not_found' }
}

/** Patch fields on an in-progress run by id (no workspace scope). Used
 * by the orchestrator/scheduler/server-startup paths that already hold
 * a runId from a trusted source (in-memory state, scheduler claim,
 * orphan-reaper). */
export async function updateRunStatus(
  runId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await TestRun.findByIdAndUpdate(runId, patch)
}

// ── File-cell snapshots ───────────────────────────────────────────────

/** One persisted snapshot entry for a file cell a run consumed.
 * Mirrors the inline shape on
 * `TestRun.fileCellSnapshots` exactly so callers don't have to
 * reach into the model module to construct one. The `file` sub-
 * shape is a deliberate copy of `IFileRef` rather than a re-export
 * — the snapshot is FROZEN at materialization time, so a future
 * additive field on `IFileRef` must not silently change what a
 * legacy run doc decoded as. */
export interface FileCellSnapshotEntry {
  /** Test case that claimed this file. Stored as a value field on the
   * entry rather than as a Mongo path segment because `test.info().testId`
   * can contain `.`/`$`/other Mongo path metacharacters from the spec
   * filename or title — embedding it in a `$set` path would silently
   * misroute the write to nested fields. */
  testCaseId: string
  /** Shared data set the cell belongs to. Frozen here because S3 object
   * keys derive from `(orgId, setId, columnId, sha256)` — without
   * `setId` a replay path can't reconstruct the key after the source
   * Shared Data Set has moved on, defeating the reproducibility
   * guarantee this snapshot is meant to provide. */
  setId: string
  columnId: string
  columnName: string
  file: {
    sha256: string
    size: number
    originalName: string
    detectedMime: string
    uploadedMime: string
    scanResult: 'clean'
    scanProvider: string
    uploadedAt: Date
  }
}

/** Append file-cell snapshots to a run.
 *
 * Uses `$push` with `$each` on the flat-array `fileCellSnapshots`
 * field rather than `$set` on a keyed sub-path. An earlier
 * Map-keyed-by-testCaseId draft had two latent hazards:
 *
 *   1. `test.info().testId` can carry `.`/`$`/leading-segment chars
 *      that Mongo interprets as path navigation, silently
 *      misrouting the write to a nested field rather than the
 *      intended Map key. Tagging `testCaseId` as a value field on
 *      each entry instead of a path segment dissolves this — no
 *      key encoding helper, no risk of a future call site
 *      forgetting to encode.
 *
 *   2. `$set: { 'fileCellSnapshots.<testCaseId>': entries }`
 *      overwrites prior claims when one test case claimed from
 *      multiple shared sets in the same run. `$push` with `$each`
 *      appends per claim. Concurrent writes from disjoint test
 *      cases are still independent `$push`es and Mongo serializes
 *      them safely.
 *
 * Idempotent at the array level: the runtime helper caches the
 * claim per (test, set, row) so re-calling under normal flow won't
 * duplicate entries. A defensive same-payload re-claim would
 * append a duplicate; that's acceptable for an append-only audit
 * trail and consumers de-dupe on (testCaseId, setId, columnId,
 * sha256) if they need uniqueness. The whole `fileCellSnapshots`
 * field stays absent on runs with no file-cell claims (matches
 * the `default: undefined` lifecycle on the schema). */
export async function addFileCellSnapshots(
  runId: string,
  entries: ReadonlyArray<FileCellSnapshotEntry>,
): Promise<void> {
  if (entries.length === 0) return
  await TestRun.updateOne(
    { _id: runId },
    {
      $push: {
        fileCellSnapshots: { $each: [...entries] },
      },
    },
  )
}

/** Atomically claim the usage-accounting marker on a run.
 *
 * Sets `usageAccountedAt` to `at` ONLY when the field is currently
 * absent, in a single `findOneAndUpdate`. Returns `true` when THIS
 * call was the operation that first stamped the marker (the claim
 * was won — the caller should now roll this run's spend into the
 * org's usage doc), `false` when the marker was already present
 * (a re-finalize — the caller must skip the increment so usage is
 * not double-counted).
 *
 * The `usageAccountedAt: { $exists: false }` filter clause makes the
 * read-and-set atomic: two concurrent finalizations for the same run
 * both issue this `findOneAndUpdate`, but only one matches the
 * "marker absent" filter — the other matches nothing and gets
 * `null`. Returning `null` is also the "run doesn't exist" case;
 * both collapse to "did not win the claim," which is the correct,
 * conservative answer (don't increment).
 *
 * `new: false` is irrelevant to correctness here — we only inspect
 * whether a document was matched — but the default `false` is kept
 * so the pre-update doc is what's returned. */
export async function claimUsageAccounting(
  runId: string,
  at: Date = new Date(),
): Promise<boolean> {
  const matched = await TestRun.findOneAndUpdate(
    { _id: runId, usageAccountedAt: { $exists: false } },
    { $set: { usageAccountedAt: at } },
  )
  return matched !== null
}

/** Set `currentPhase` + `lastCheckpointAt` on a run — checkpoint init.
 * Used by the MCP workflow when it picks up a run. */
export async function initCheckpoint(runId: string, phase: RunPhase): Promise<void> {
  await TestRun.updateOne(
    { _id: runId },
    {
      $set: {
        currentPhase: phase,
        lastCheckpointAt: new Date(),
      },
    },
  )
}

/** Update checkpoint state mid-run. Always stamps `lastCheckpointAt`;
 * `lastTestCaseId` is set only when provided. */
export async function updateCheckpoint(
  runId: string,
  phase: RunPhase,
  testCaseId?: string,
): Promise<void> {
  await TestRun.updateOne(
    { _id: runId },
    {
      $set: {
        currentPhase: phase,
        lastCheckpointAt: new Date(),
        ...(testCaseId && { lastTestCaseId: testCaseId }),
      },
    },
  )
}

/** Final state write — flips `status` to a terminal value and stamps
 * `completedAt`. Distinct from `updateRunStatus` for legibility at the
 * call site (handlers that explicitly mark a run done). */
export async function finalize(
  runId: string,
  status: 'completed' | 'failed' | 'cancelled',
): Promise<void> {
  await TestRun.updateOne(
    { _id: runId },
    {
      $set: {
        status,
        completedAt: new Date(),
      },
    },
  )
}

/** Provider-side Check Run anchor for a run.
 *
 * Stamped exactly once at run-start by the Check Run reporter after
 * the initial `in_progress` POST succeeds. The terminal PATCH and the
 * `check_run.requested_action` webhook resolver both read it back to
 * map between the OttoTester run and the provider's Check Run id.
 *
 * Discriminator-tagged so a future GitLab pipeline-status equivalent
 * lands as a new `provider` variant on the same field — no parallel
 * column, no migration. */
export interface ExternalCheckRunRef {
  provider: 'github'
  id: number
}

/** Persist the Check Run anchor on a run. Idempotent overwrite — if the
 * reporter retries the initial POST and ends up with a fresh Check Run id,
 * the most recent stamp wins. No workspace scope here: the reporter
 * already verified the run belongs to a workspace with a GitHub
 * integration before getting this far. */
export async function setExternalCheckRunId(
  runId: string,
  ref: ExternalCheckRunRef,
): Promise<void> {
  await TestRun.findByIdAndUpdate(runId, { $set: { externalCheckRunId: ref } })
}

/** Resolve an OttoTester run from a provider-side Check Run id.
 *
 * Used by the `check_run.requested_action` webhook branch: GitHub
 * delivers the numeric Check Run id, we map back to the run id we
 * stamped at run-start. Returns the run id + workspaceId so the caller
 * can authorize the re-run dispatch in one round-trip — no lean
 * projection-and-then-load. */
export async function findRunByExternalCheckRunId(
  provider: 'github',
  id: number,
): Promise<{ runId: string; workspaceId: string; templateId: string } | null> {
  const doc = await TestRun.findOne({
    'externalCheckRunId.provider': provider,
    'externalCheckRunId.id': id,
  })
    .select('_id workspaceId templateId')
    .lean<{ _id: string; workspaceId: string; templateId: string }>()
  if (!doc) return null
  return { runId: doc._id, workspaceId: doc.workspaceId, templateId: doc.templateId }
}

/** A run the server restart cut off, as the reaper found it. */
export interface ReapedRun {
  runId: string
  workspaceId: string
  /** The phase it was in, as saved. */
  currentPhase?: string
}

/** Flip every still-`running` run to `failed`, stamping `completedAt` and
 * the reason `reasonFor` gives for its saved phase. Called once at server
 * startup to reap runs whose host process stopped mid-run. Each run is
 * flipped only while it is still running, so one that finished meanwhile
 * keeps its outcome. Returns the runs it flipped. */
export async function reapOrphanedRunningRuns(reasonFor: (currentPhase: string | undefined) => string): Promise<ReapedRun[]> {
  const running = await TestRun.find({ status: 'running' }).select('_id workspaceId currentPhase').lean<Array<{ _id: string; workspaceId: string; currentPhase?: string }>>()
  const reaped: ReapedRun[] = []
  for (const run of running) {
    const result = await TestRun.updateOne(
      { _id: run._id, status: 'running' },
      { status: 'failed', completedAt: new Date(), errorReason: reasonFor(run.currentPhase) },
    )
    if ((result.modifiedCount ?? 0) > 0) {
      reaped.push({ runId: run._id, workspaceId: run.workspaceId, ...(run.currentPhase ? { currentPhase: run.currentPhase } : {}) })
    }
  }
  return reaped
}

// ── Deletes ────────────────────────────────────────────────────────────

/** Delete a single run scoped to a workspace. Returns the deleted
 * document or null when not found. The TestRunLog cascade is the
 * caller's responsibility today (see `routes/testRuns.ts`'s DELETE
 * handler) — preserved as-is by this refactor. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestRun | null> {
  return TestRun.findOneAndDelete({ _id: id, workspaceId })
}
