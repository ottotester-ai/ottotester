/**
 * scriptRepository — single import site for the `TestScript` Mongoose model.
 *
 * Consolidates the previously-scattered direct accesses to `TestScript` from
 * routes, agents, pipeline phases, fixtures helpers, checkpoint handlers, and
 * the per-app git materializer. No other module imports
 * `TestScript` from `db/models/` — every read/write goes through one of the
 * functions exported here.
 *
 * Mirrors the shape established by `domain/hints/hintRepository.ts`: module-
 * level functions, no class wrapper, `IHint`-style typed return values, and
 * `lean<T>()` projections where callers don't need a full Mongoose document.
 */

import {
  TestScript,
  hashTestScript,
  type ITestScript,
  type ScriptHealthStatus,
} from '@server/db/models/TestScript.js'
import { assertPlainFields } from '@server/db/scoped.js'
import { overwriteUpdate } from '@server/db/overwriteRow.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'


export type { ITestScript, ScriptHealthStatus }
export { hashTestScript }

/** Lean view used by the generator's "skip already-scripted cases" check. */
export interface ExistingScriptRow {
  _id: string
  testCaseId: string
  name: string
  healthStatus?: ScriptHealthStatus
}

/** Lean view used by the linter's name-index fallback. */
export interface ScriptNameRow {
  _id: string
  name: string
}

/** Lean view used by the orchestrator + healing resumer: the test it
 * belongs to, and the two dates Resume reads to decide whether a failing
 * script gets one retry before it is rewritten. */
export interface FailingScriptRow {
  _id: string
  testCaseId: string
  lastPassedAt?: Date
  rerunFailedAt?: Date
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Find a script by its `_id`. Returns the live Mongoose document. */
export async function findById(id: string): Promise<ITestScript | null> {
  return TestScript.findById(id)
}

/** Find a script by its `_id`, projecting just `testCaseId`. Used by the
 * result parser to map a replay-time scriptId back to its TestCase. */
export async function findTestCaseIdByScriptId(scriptId: string): Promise<string | undefined> {
  const row = await TestScript.findById(scriptId)
    .select('testCaseId')
    .lean<{ testCaseId?: string }>()
  return row?.testCaseId
}

/** Find a script by its `_id`, scoped to a workspace. Used by route
 * handlers — the workspace check is a defense-in-depth layer matching the
 * tenancy rules in the legacy /api/test-cases shim. */
export async function findOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<ITestScript | null> {
  return TestScript.findOne({ _id: id, workspaceId })
}

// ── Reads by test id: a script counts only in its test's workspace ─────
//
// Runs, the git sync and the healer find a test's script by test id
// alone. A script names its test by id, and before the edit route stopped
// taking `testCaseId`, a script in one workspace could name another
// workspace's test. Such a script would then be run, or committed, as that
// test's. So each read here keeps a script only when it and its test are
// in the same workspace, read from the test. The callers don't change.
// A test that no longer exists filters nothing out, as before.

/** Each test's workspace. Loaded lazily: `caseRepository` imports this
 * module, so a top-level import would be a cycle. */
async function workspaceOfTests(testCaseIds: readonly string[]): Promise<Map<string, string>> {
  const { testCaseRepo } = await import('@server/domain/testCases/caseRepository.js')
  return testCaseRepo.workspaceIdsOf(testCaseIds)
}

/** The filter for a test's own script: by test id, and in the test's
 * workspace when the test exists. */
async function ownScriptFilter(testCaseId: string): Promise<Record<string, unknown>> {
  const workspaceId = (await workspaceOfTests([testCaseId])).get(testCaseId)
  return workspaceId ? { testCaseId, workspaceId } : { testCaseId }
}

/** Find the (single) script for a TestCase by its testCaseId. Returns the
 * live Mongoose document. */
export async function findByTestCaseId(testCaseId: string): Promise<ITestScript | null> {
  return TestScript.findOne(await ownScriptFilter(testCaseId))
}

/** Lean projection of `scriptCode` for a single testCaseId. Used by the
 * canonical git sync path (`caseRepository.syncCanonicalById`) where the
 * caller only needs the script body. */
export async function findScriptCodeByTestCaseId(
  testCaseId: string,
): Promise<Pick<ITestScript, 'scriptCode'> | null> {
  return TestScript.findOne(await ownScriptFilter(testCaseId))
    .select('scriptCode')
    .lean<Pick<ITestScript, 'scriptCode'>>()
}

/** Find scripts whose testCaseId is in the given list. Returns Mongoose
 * documents (the orchestrator + multi-row runner mutate them in place). */
export async function findByTestCaseIds(testCaseIds: string[]): Promise<ITestScript[]> {
  if (testCaseIds.length === 0) return []
  const [scripts, workspaceByTest] = await Promise.all([
    TestScript.find({ testCaseId: { $in: testCaseIds } }),
    workspaceOfTests(testCaseIds),
  ])
  return scripts.filter((s) => {
    const workspaceId = workspaceByTest.get(s.testCaseId)
    return workspaceId === undefined || workspaceId === s.workspaceId
  })
}

/** These tests' scripts as stored, every field, in one workspace. A copy
 * of tests between variants reads the source's scripts to copy and the
 * target's to keep for Undo. */
export async function findRowsByTestCaseIds(
  workspaceId: string,
  testCaseIds: readonly string[],
): Promise<Array<Record<string, unknown> & { _id: string; testCaseId: string }>> {
  if (testCaseIds.length === 0) return []
  return TestScript.find({ workspaceId, testCaseId: { $in: [...testCaseIds] } })
    .lean<Array<Record<string, unknown> & { _id: string; testCaseId: string }>>()
}

/** Find scripts by `_id`s. Replay path uses this when the caller's id list
 * could be either testCaseIds or scriptIds (suite/replay mode falls back). */
export async function findByIds(scriptIds: string[]): Promise<ITestScript[]> {
  if (scriptIds.length === 0) return []
  return TestScript.find({ _id: { $in: scriptIds } })
}

/** Find every script in a variant. Live Mongoose docs. Used by checkpoint
 * resumer + multi-row runner. */
export async function findByVariant(variantId: string): Promise<ITestScript[]> {
  // Only the variant's own workspace's scripts: a script's `variantId` was
  // writable through its edit route before that route kept to code and
  // name, and a variant id could be chosen by the caller. A variant that
  // no longer exists has no workspace to check against, so it reads as
  // before.
  const variant = await variantRepo.findWorkspaceIdById(variantId)
  return TestScript.find(variant ? { variantId, workspaceId: variant.workspaceId } : { variantId })
}

/** Find every script for an application. Lean view — appRepo's
 * materializer only reads `scriptCode`, `name`, `variantId`, `testCaseId`,
 * `_id`. Only the app's own workspace's scripts, for the same reason as
 * `findByVariant`: the materializer commits them into the app's repository. */
export async function findByApplication(applicationId: string): Promise<ITestScript[]> {
  const app = await applicationRepo.findById(applicationId)
  return TestScript.find(app ? { applicationId, workspaceId: app.workspaceId } : { applicationId }).lean<ITestScript[]>()
}

/** Lookup for the legacy /api/test-cases shim: find by testCaseId, fall
 * back to lookup by `_id`. Both are workspace-scoped. */
export async function findByTestCaseOrId(
  id: string,
  workspaceId: string,
): Promise<ITestScript | null> {
  const byTc = await TestScript.findOne({ testCaseId: id, workspaceId })
  if (byTc) return byTc
  return TestScript.findOne({ _id: id, workspaceId })
}

/** Lean variant of `findByTestCaseOrId` for the legacy GET shim. */
export async function findByTestCaseOrIdLean(
  id: string,
  workspaceId: string,
): Promise<ITestScript | null> {
  const byTc = await TestScript.findOne({ testCaseId: id, workspaceId }).lean<ITestScript>()
  if (byTc) return byTc
  return TestScript.findOne({ _id: id, workspaceId }).lean<ITestScript>()
}

/** List for the legacy /api/test-cases route's index endpoint. Optional
 * applicationId / variantId narrow the scope. Lean. */
export async function listByWorkspaceLean(opts: {
  workspaceId: string
  applicationId?: string
  variantId?: string
}): Promise<ITestScript[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (opts.variantId) filter.variantId = opts.variantId
  return TestScript.find(filter).sort({ createdAt: -1 }).lean<ITestScript[]>()
}

/** What the /api/test-scripts list returns per script.
 *
 * A projection, not the document. The route used to serialize
 * whole rows, which meant every Tests page load carried each script's
 * `healingHistory` — and every entry in it holds a full
 * `previousScriptCode`. The client declared none of that and used none of
 * it, so the cost grew with every heal and bought nothing.
 *
 * `healAttempts` replaces it: the one thing a caller actually wants from
 * that history is how many times a fix has been tried, which the Tests
 * page shows under Run and fix so an operator can see that the last two
 * attempts failed before starting a third. */
export interface TestScriptListItem {
  _id: string
  applicationId: string
  variantId: string
  testCaseId: string
  name: string
  scriptCode: string
  hash: string
  createdByRunId: string
  createdAt: Date
  updatedAt: Date
  healthStatus?: ITestScript['healthStatus']
  /** Whether the saved script's cleanup confirmed, for the test page's
   * "Run and Fix" on a passed test whose cleanup didn't. */
  cleanupStatus?: ITestScript['cleanupStatus']
  lastPassedAt?: Date
  lastFailedAt?: Date
  lastExecutedAt?: Date
  /** How many times a fix has been attempted, successful or not. */
  healAttempts: number
  /** How many of those attempts worked and were saved. Shown beside the
   * attempt count, so a reader can tell four failed tries from four fixes. */
  healSuccesses: number
}

/** List for the /api/test-scripts route. */
export async function listByWorkspace(opts: {
  workspaceId: string
  applicationId?: string
  variantId?: string
}): Promise<TestScriptListItem[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (opts.variantId) filter.variantId = opts.variantId
  // The count is computed by Mongo with $size and the history itself is
  // never projected, so those bodies are not read into server memory
  // either — reading them just to call `.length` would have moved the cost
  // rather than removed it (Copilot review).
  //
  // `$ifNull` because the field is absent on a script that has never been
  // healed, and `$size` of a missing path is an error rather than zero.
  return TestScript.aggregate<TestScriptListItem>([
    { $match: filter },
    { $sort: { createdAt: -1 } },
    {
      $project: {
        applicationId: 1,
        variantId: 1,
        testCaseId: 1,
        name: 1,
        scriptCode: 1,
        hash: 1,
        createdByRunId: 1,
        createdAt: 1,
        updatedAt: 1,
        healthStatus: 1,
        cleanupStatus: 1,
        lastPassedAt: 1,
        lastFailedAt: 1,
        lastExecutedAt: 1,
        healAttempts: { $size: { $ifNull: ['$healingHistory', []] } },
        healSuccesses: {
          $size: {
            $filter: {
              input: { $ifNull: ['$healingHistory', []] },
              cond: { $eq: ['$$this.wasSuccessful', true] },
            },
          },
        },
      },
    },
  ])
}

/** One attempt to fix a script, as the Fix history panel shows it. */
export interface FixTry {
  runId: string
  healedAt: Date
  /** The test's error that started the attempt. */
  failureReason: string
  /** The healer's own explanation of what it changed. */
  changesDescription: string
  /** True when the fixed script passed and was saved. A false entry changed
   * nothing: the edit was thrown away. */
  wasSuccessful: boolean
}

/** Every fix attempt on one script, newest first, or null when the script
 * is not in this workspace.
 *
 * Projects `previousScriptCode` out. Each entry holds a whole earlier copy
 * of the script, the panel never shows it, and it grows with every fix,
 * which is why the list route stopped sending it too. */
export async function listFixTries(
  scriptId: string,
  workspaceId: string,
): Promise<FixTry[] | null> {
  const row = await TestScript.findOne(
    { _id: scriptId, workspaceId },
    {
      'healingHistory.runId': 1,
      'healingHistory.healedAt': 1,
      'healingHistory.failureReason': 1,
      'healingHistory.changesDescription': 1,
      'healingHistory.wasSuccessful': 1,
    },
  ).lean<{ healingHistory?: FixTry[] }>()
  if (!row) return null
  const tries = (row.healingHistory ?? []).map(({ runId, healedAt, failureReason, changesDescription, wasSuccessful }) => ({
    runId, healedAt, failureReason, changesDescription, wasSuccessful,
  }))
  // Entries are appended in order, so reversing gives newest first without
  // trusting two attempts in one millisecond to sort apart.
  return tries.reverse()
}

/** Count test scripts across a set of workspaces in one query.
 *
 * The billing subsystem reads an org's current test-script count by
 * resolving the org's workspaces and counting scripts across them —
 * `TestScript` is workspace-scoped (it carries `workspaceId`, not
 * `orgId`), so an org-level count fans out over the org's workspace ids.
 *
 * Empty `workspaceIds` → 0 (an org with no workspaces has no
 * scripts), short-circuiting the Mongo round-trip. Counts every
 * script in those workspaces — `TestScript` has no soft-delete flag,
 * a row exists iff the script exists. */
export async function countByWorkspaces(
  workspaceIds: readonly string[],
): Promise<number> {
  if (workspaceIds.length === 0) return 0
  return TestScript.countDocuments({ workspaceId: { $in: [...workspaceIds] } })
}

/** Find every script created during the given pipeline run. Used by
 * the pipeline-quality auditor to enumerate the scripts the
 * generator persisted this run, narrowed to the test cases the
 * generator was asked to produce. The narrower filter exists because
 * library fixtures (e.g., `applyExplicitLibraryBindings`) also stamp
 * the current run as their `createdByRunId`, so a bare
 * `{ createdByRunId: runId }` query returns fixture scripts alongside
 * generator output; the auditor would otherwise score artifacts its
 * rubric isn't designed for. Live Mongoose documents — the auditor
 * only reads `_id`, `name`, `scriptCode`, but we keep the live shape
 * so the same path can be reused by Phase 2 auditors that may want
 * richer fields (e.g. `healthStatus`). */
export async function findGeneratedScriptsByRunForCases(
  runId: string,
  testCaseIds: string[],
): Promise<ITestScript[]> {
  if (testCaseIds.length === 0) return []
  return TestScript.find({ createdByRunId: runId, testCaseId: { $in: testCaseIds } })
}

/** Generator's "skip cases that already have a healthy script" lookup —
 * lean projection of the fields the caller actually reads. */
export async function findExistingForVariantLean(
  variantId: string,
): Promise<ExistingScriptRow[]> {
  return TestScript.find(
    { variantId },
    { testCaseId: 1, name: 1, healthStatus: 1 },
  ).lean<ExistingScriptRow[]>()
}

/** Find scripts in a variant whose `healthStatus` is in the given set.
 * Optionally narrowed by application. Used by orchestrator's resume +
 * batching paths. With `cleanupNotConfirmed`, a script whose cleanup
 * didn't confirm is found too, whatever its health: the heal-only resume
 * repairs its cleanup. */
export async function findFailingForVariant(opts: {
  variantId: string
  applicationId?: string
  statuses?: ScriptHealthStatus[]
  cleanupNotConfirmed?: boolean
  /** When true, returns the lean `FailingScriptRow` view. */
  lean?: false
}): Promise<ITestScript[]>
export async function findFailingForVariant(opts: {
  variantId: string
  applicationId?: string
  statuses?: ScriptHealthStatus[]
  cleanupNotConfirmed?: boolean
  lean: true
}): Promise<FailingScriptRow[]>
export async function findFailingForVariant(opts: {
  variantId: string
  applicationId?: string
  statuses?: ScriptHealthStatus[]
  cleanupNotConfirmed?: boolean
  lean?: boolean
}): Promise<ITestScript[] | FailingScriptRow[]> {
  const filter: Record<string, unknown> = { variantId: opts.variantId, ...failingScriptsFilter(opts) }
  if (opts.applicationId) filter.applicationId = opts.applicationId
  if (opts.lean) {
    return TestScript.find(filter, { _id: 1, testCaseId: 1, lastPassedAt: 1, rerunFailedAt: 1 }).lean<FailingScriptRow[]>()
  }
  return TestScript.find(filter)
}

/** The health part of `findFailingForVariant`'s filter: a status in
 * `statuses` (failing when none are given), or, with
 * `cleanupNotConfirmed`, a cleanup that didn't confirm. */
export function failingScriptsFilter(opts: {
  statuses?: ScriptHealthStatus[]
  cleanupNotConfirmed?: boolean
}): Record<string, unknown> {
  const statuses = opts.statuses ?? ['failing']
  const health = { healthStatus: statuses.length === 1 ? statuses[0] : { $in: statuses } }
  return opts.cleanupNotConfirmed ? { $or: [health, { cleanupStatus: 'not-confirmed' }] } : health
}

/** Generator's verified-reference lookup. Returns up to `max` scripts in
 * `variantId` that have ever passed, sorted recent-first. */
export async function findVerifiedExamples(opts: {
  variantId: string
  max: number
  excludeTestCaseId?: string
}): Promise<Array<{ name: string; scriptCode: string }>> {
  const filter: Record<string, unknown> = {
    variantId: opts.variantId,
    lastPassedAt: { $exists: true, $ne: null },
    scriptCode: { $exists: true, $ne: '' },
  }
  if (opts.excludeTestCaseId) filter.testCaseId = { $ne: opts.excludeTestCaseId }
  return TestScript.find(filter)
    .sort({ lastPassedAt: -1 })
    .limit(opts.max)
    .select('name scriptCode')
    .lean<Array<{ name: string; scriptCode: string }>>()
    .exec()
}

/** Build the (name → script ids) index used by the linter persist
 * fallback when a script lacks the provenance header. */
export async function findScriptNameIndexForVariant(
  applicationId: string,
  variantId: string,
): Promise<ScriptNameRow[]> {
  return TestScript.find({ applicationId, variantId })
    .select('_id name')
    .lean<ScriptNameRow[]>()
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Generator success-path persistence. Upserts on (applicationId,
 * variantId, testCaseId): when an existing script is found, its
 * `scriptCode` + `hash` + `updatedAt` are refreshed; otherwise a new
 * record is inserted. Returns the live document. */
export async function upsertByTestCase(input: {
  workspaceId: string
  applicationId: string
  variantId: string
  testCaseId: string
  name: string
  scriptCode: string
  createdByRunId: string
  /** Optional pre-computed hash. When omitted, hashed from `name` only —
   * matches the prior `sharedRepos.create` behavior. */
  hash?: string
  /** Model that produced this script's code. The generator
   * always passes this on its write — so re-generation with a
   * different model overwrites the prior attribution, which is the
   * load-bearing case for the comparison view.
   *
   * The implementation below only stamps when the caller passes a
   * value (the `!== undefined` guard on both insert and update). That
   * keeps non-generator callers — the healer's post-heal write,
   * linter write-back, any future cache-warm path — from accidentally
   * clearing the attribution when they call this function without
   * thinking about model identity. Generator paths are responsible
   * for always passing it; other paths are responsible for not. */
  generatedByModel?: string
}): Promise<ITestScript> {
  const hash = input.hash ?? hashTestScript(input.name, [])

  const existing = await TestScript.findOne({
    applicationId: input.applicationId,
    variantId: input.variantId,
    testCaseId: input.testCaseId,
  })

  if (existing) {
    // New code has not been run yet, so the old result says nothing about
    // it. Left as it was, a rewritten script that replaced a passing one
    // would still read as passing, and resume would skip running it. The
    // pass date goes too: it means "this code has passed", for the
    // generator's working examples and for Resume's one retry, the same
    // way the lint write-back clears it when it changes the code.
    if (existing.scriptCode !== input.scriptCode) {
      existing.healthStatus = 'unknown'
      existing.lastPassedAt = undefined
      // Nor has its cleanup run: the next run sets it again.
      existing.cleanupStatus = undefined
    }
    existing.scriptCode = input.scriptCode
    existing.hash = hash
    existing.updatedAt = new Date()
    // The run that LAST wrote this script, not the one that first
    // created it. A resume regenerating a failing script overwrites this
    // row, and the generator-quality auditor finds a run's output by
    // `createdByRunId`: leaving it stale meant the regenerated script
    // belonged to a run that no longer existed as far as grading was
    // concerned, so it was written and never graded, on the one path
    // resume exists for.
    existing.createdByRunId = input.createdByRunId
    if (input.generatedByModel !== undefined) {
      existing.generatedByModel = input.generatedByModel
    }
    await existing.save()
    return existing
  }

  return TestScript.create({
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    testCaseId: input.testCaseId,
    name: input.name,
    scriptCode: input.scriptCode,
    hash,
    createdByRunId: input.createdByRunId,
    createdAt: new Date(),
    updatedAt: new Date(),
    executionCount: 0,
    ...(input.generatedByModel !== undefined ? { generatedByModel: input.generatedByModel } : {}),
  })
}

/**
 * Put a copied script onto a target test, from another variant of the
 * same app. Inserts the test's script, or replaces the one it has in
 * place, keeping that script's id.
 *
 * Both branches leave the same script: the source's code (already pointed
 * at the target test by the caller), name, hash and model attribution, and
 * nothing of any run. Health is `unknown`, and pass and fail dates, fix
 * history, run counts, the last error and lint marks are all gone, because
 * none of them describe this code on this variant. That is unlike
 * {@link upsertByTestCase}, which keeps a script's history when its code
 * is unchanged.
 *
 * Returns the script's id.
 */
export async function copyToTestCase(input: {
  source: Pick<ITestScript, 'name' | 'hash' | 'generatedByModel'>
  scriptCode: string
  workspaceId: string
  applicationId: string
  variantId: string
  testCaseId: string
  /** Stands in for the run that wrote it; a copy has no run. */
  createdByRunId: string
}): Promise<string> {
  const now = new Date()
  const next: Record<string, unknown> = {
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    testCaseId: input.testCaseId,
    name: input.source.name,
    scriptCode: input.scriptCode,
    hash: input.source.hash,
    createdByRunId: input.createdByRunId,
    healthStatus: 'unknown',
    executionCount: 0,
    healingHistory: [],
    ...(input.source.generatedByModel ? { generatedByModel: input.source.generatedByModel } : {}),
  }
  const existing = await TestScript.findOne({
    applicationId: input.applicationId,
    variantId: input.variantId,
    testCaseId: input.testCaseId,
  }).lean<Record<string, unknown> | null>()
  if (existing) {
    // `updatedAt` is a plain field on this model, not a Mongoose timestamp,
    // so it is set here rather than left to the model.
    const update = overwriteUpdate(existing, next)
    update.$set.updatedAt = now
    await TestScript.updateOne({ _id: String(existing._id) }, update)
    return String(existing._id)
  }
  const created = await TestScript.create({ ...next, createdAt: now })
  return String(created._id)
}

/**
 * Put a script back exactly as `before` holds it, by its id: replaced in
 * place when it still exists, inserted again when it was deleted since.
 * Undo of a copy of tests uses it.
 */
export async function restoreRow(before: Record<string, unknown>): Promise<void> {
  const id = String(before._id)
  const current = await TestScript.findById(id).lean<Record<string, unknown> | null>()
  if (!current) {
    await TestScript.create(before)
    return
  }
  const update = overwriteUpdate(current, before)
  update.$set.updatedAt = before.updatedAt
  await TestScript.updateOne({ _id: id }, update)
}

/** Reuse-or-create entry point for the library-fixture copy-on-select
 * path. Looks up by content hash within (applicationId, variantId);
 * reuses the match if found, otherwise inserts a fresh record.
 *
 * The caller MUST create the fixture plan (TestCase) first and pass its
 * id as `testCaseId` — the `TestScript.testCaseId ↔ TestCase.testScriptId`
 * reference cycle is resolved on the TestCase side (its `testScriptId`
 * is optional and stamped afterwards by `testCaseRepo.markScripted`).
 *
 * This used to insert with `testCaseId: ''` and rely on a later
 * `setTestCaseId` backfill, but `TestScript.testCaseId` is
 * `required: true` and Mongoose rejects the empty string on a required
 * string path — so the create branch threw at run kickoff for any
 * library-bound fixture not already persisted. Passing the real
 * id up front removes the invalid intermediate state; the existing-match
 * branch still repairs a stale/empty back-reference for rows written by
 * the old path. */
export async function findOrCreateByContentHash(input: {
  workspaceId: string
  applicationId: string
  variantId: string
  testCaseId: string
  hash: string
  name: string
  scriptCode: string
  createdByRunId: string
}): Promise<ITestScript> {
  const existing = await TestScript.findOne({
    applicationId: input.applicationId,
    variantId: input.variantId,
    hash: input.hash,
  })
  if (existing) {
    // Repair the back-reference if a prior write left it empty/stale
    // (e.g. an old `testCaseId: ''` row). Subsumes the deleted
    // `setTestCaseId` helper, which had this one call site.
    if (existing.testCaseId !== input.testCaseId) {
      existing.testCaseId = input.testCaseId
      existing.updatedAt = new Date()
      await existing.save()
    }
    return existing
  }
  return TestScript.create({
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    variantId: input.variantId,
    testCaseId: input.testCaseId,
    name: input.name,
    scriptCode: input.scriptCode,
    hash: input.hash,
    createdByRunId: input.createdByRunId,
    executionCount: 0,
  })
}

/** Apply a partial health update by `_id`. */
export async function applyHealthUpdateById(
  scriptId: string,
  update: Record<string, unknown>,
): Promise<void> {
  await TestScript.findByIdAndUpdate(scriptId, update)
}

/** Stamp the `bindingDeletedAt` marker so the auto-create hook
 * doesn't silently re-provision Test Data on the next regeneration.
 * Workspace-scoped — a forged scriptId from a foreign workspace can't
 * poison this marker.
 *
 * Idempotent: re-stamping just bumps the timestamp; the auto-create
 * hook reads the field's presence not its exact value.
 *
 * Companion: `clearBindingDeleted` un-sets the marker when an
 * operator re-binds — the positive signal that auto-create should
 * resume on the NEXT regeneration. */
export async function markBindingDeleted(
  scriptId: string,
  workspaceId: string,
): Promise<void> {
  await TestScript.updateOne(
    { _id: scriptId, workspaceId },
    { $set: { bindingDeletedAt: new Date(), updatedAt: new Date() } },
  )
}

export async function clearBindingDeleted(
  scriptId: string,
  workspaceId: string,
): Promise<void> {
  await TestScript.updateOne(
    { _id: scriptId, workspaceId },
    { $unset: { bindingDeletedAt: '' }, $set: { updatedAt: new Date() } },
  )
}

/** Apply a partial health update by `testCaseId`. */
export async function applyHealthUpdateByTestCaseId(
  testCaseId: string,
  update: Record<string, unknown>,
): Promise<void> {
  await TestScript.findOneAndUpdate({ testCaseId }, update)
}

/** Record an execution outcome on a script (keyed by testCaseId, since
 * the orchestrator typically has the case id but not the script id at
 * this point). Updates `lastExecutedAt`, `lastExecutedByRunId`, the
 * pass/fail-specific timestamp + error, and `healthStatus`. */
export async function recordExecution(
  testCaseId: string,
  result: 'passed' | 'failed',
  runId: string,
  error?: string,
): Promise<void> {
  const now = new Date()
  const setFields: Record<string, unknown> = {
    lastExecutedAt: now,
    lastExecutedByRunId: runId,
    updatedAt: now,
  }

  if (result === 'passed') {
    setFields.lastPassedAt = now
    setFields.lastError = null
    setFields.healthStatus = 'passing'
  } else {
    setFields.lastFailedAt = now
    setFields.lastError = error
    setFields.healthStatus = 'failing'
  }

  await TestScript.updateOne(
    { testCaseId },
    {
      $set: setFields,
      $inc: { executionCount: 1 },
    },
  )
}

/** Record that a Resume ran these scripts again, instead of rewriting them,
 * and they still failed. The next Resume then rewrites them; see
 * `TestScript.rerunFailedAt`. Keyed by testCaseId, like `recordExecution`. */
export async function markRerunFailed(testCaseIds: readonly string[]): Promise<void> {
  if (testCaseIds.length === 0) return
  const now = new Date()
  await TestScript.updateMany(
    { testCaseId: { $in: [...testCaseIds] } },
    { $set: { rerunFailedAt: now, updatedAt: now } },
  )
}

/** Promote a verified heal: replace `scriptCode`, append a healing-history
 * entry. Does NOT write `healthStatus` — that's owned by `recordExecution`
 * (the post-verify run pass/fail is the source of truth). Resolves to
 * whether a script was there to take the fix: a caller that must know the
 * fix was saved, such as a cleanup repair, reads it. */
export async function recordHealing(
  testCaseId: string,
  healedCode: string,
  runId: string,
  previousCode: string,
  failureReason: string,
  changesDescription: string,
): Promise<boolean> {
  const now = new Date()
  const res = await TestScript.updateOne(
    { testCaseId },
    {
      $set: {
        scriptCode: healedCode,
        updatedAt: now,
      },
      // New code. A cleanup repair's `confirmed` is written after this,
      // with the run's health update; any other fix leaves it for the
      // next run to set.
      $unset: { cleanupStatus: '' },
      $push: {
        healingHistory: {
          runId,
          healedAt: now,
          previousScriptCode: previousCode,
          failureReason,
          changesDescription,
          wasSuccessful: true,
        },
      },
    },
  )
  return res.matchedCount > 0
}

/** Record a heal attempt whose post-heal verify run failed. Appends a
 * `wasSuccessful: false` healingHistory entry — no `scriptCode` change,
 * since the unverified edit must not become the canonical script. Without
 * this audit row failed heals are invisible: no git commit (the heal-
 * commit gate requires Mongo to have changed), no log, no way to
 * distinguish "healer never tried" from "healer tried and verify failed." */
export async function recordFailedHealAttempt(
  testCaseId: string,
  runId: string,
  previousCode: string,
  failureReason: string,
  changesDescription: string,
): Promise<void> {
  const now = new Date()
  await TestScript.updateOne(
    { testCaseId },
    {
      // Stamp updatedAt for symmetry with recordHealing — an appended
      // audit row is a real document mutation; leaving updatedAt stale
      // would mislead any consumer (BI, sort-by-recency) that uses it.
      $set: { updatedAt: now },
      $push: {
        healingHistory: {
          runId,
          healedAt: now,
          previousScriptCode: previousCode,
          failureReason,
          changesDescription,
          wasSuccessful: false,
        },
      },
    },
  )
}

/** Apply a linter-rewritten script body back to a single record. Returns
 * `true` when the row actually changed, `false` otherwise. Mirrors the
 * filter shape the linter persist uses (single record by `_id` OR a
 * (applicationId, variantId, testCaseId) tuple). */
export async function applyLinterScriptCode(
  filter: Record<string, unknown>,
  code: string,
  runId: string,
): Promise<boolean> {
  const now = new Date()
  const result = await TestScript.updateOne(
    filter,
    {
      $set: { scriptCode: code, updatedAt: now, lastLintedAt: now, lastLintedByRunId: runId },
      // New code: whether its cleanup confirms is for its next run to say.
      $unset: { lastPassedAt: '', cleanupStatus: '' },
    },
  )
  return result.modifiedCount > 0
}

/** Replace the on-disk script body in Mongo (no linter audit fields).
 * Used by the writer when `ensureProvenanceHeader` rewrites the code as
 * part of materialization. */
export async function setScriptCode(
  scriptId: string,
  scriptCode: string,
): Promise<void> {
  await TestScript.updateOne(
    { _id: scriptId },
    { $set: { scriptCode, updatedAt: new Date() } },
  )
}

/** The fields a person may change on a script by hand. Everything else is
 * the server's: which test, app and variant it belongs to, its hash, its
 * run and heal history. */
export const SCRIPT_EDITABLE_FIELDS = ['scriptCode', 'name'] as const

/** Update a script's code or name by `_id`, scoped to a workspace. Backs
 * the /api/test-scripts PUT route. Returns the updated document or null
 * when not found.
 *
 * Writes only `SCRIPT_EDITABLE_FIELDS`, built field by field, so nothing
 * else in `patch` is written however it got there. A script's `testCaseId`
 * above all must not move: runs load scripts by test id, and the git sync
 * commits into the test's app repository. */
export async function updateOneByIdInWorkspace(
  id: string,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<ITestScript | null> {
  // An operator or dotted path is refused outright, as on every plain
  // update, though only the named fields below are ever copied.
  assertPlainFields(patch)
  const set: Record<string, unknown> = { updatedAt: new Date() }
  if (typeof patch.scriptCode === 'string') set.scriptCode = patch.scriptCode
  if (typeof patch.name === 'string') set.name = patch.name
  // Code changed by hand is new code: whether its cleanup confirms is for
  // its next run to say, as for every other write that replaces the code.
  // Unchanged code keeps it.
  const replacesCode = typeof set.scriptCode === 'string'
    && (await TestScript.exists({ _id: id, workspaceId, scriptCode: { $ne: set.scriptCode } })) !== null
  return TestScript.findOneAndUpdate(
    { _id: id, workspaceId },
    { $set: set, ...(replacesCode ? { $unset: { cleanupStatus: '' } } : {}) },
    { returnDocument: 'after' },
  )
}

// ── Deletes ────────────────────────────────────────────────────────────

/** Delete one script by `_id`, scoped to a workspace. Backs the case
 * repository's `deleteScriptById`, which also clears the test's link and
 * syncs git; call that rather than this from a route. */
export async function deleteOneByIdInWorkspace(
  id: string,
  workspaceId: string,
): Promise<{ deletedCount: number }> {
  const res = await TestScript.deleteOne({ _id: id, workspaceId })
  return { deletedCount: res.deletedCount ?? 0 }
}

/** The ids of every script for an app, or one of its variants, in a
 * workspace. Read before a bulk delete so the delete, and the clearing of
 * tests' links after it, touch only these scripts and never one generated
 * while the delete runs. */
export async function listIdsInScope(opts: {
  workspaceId: string
  applicationId: string
  variantId?: string
}): Promise<string[]> {
  const filter: Record<string, unknown> = { workspaceId: opts.workspaceId, applicationId: opts.applicationId }
  if (opts.variantId) filter.variantId = opts.variantId
  const rows = await TestScript.find(filter).select('_id').lean<Array<{ _id: unknown }>>()
  return rows.map(r => String(r._id))
}

/** Delete scripts by `_id`, scoped to a workspace. */
export async function deleteByIdsInWorkspace(
  ids: string[],
  workspaceId: string,
): Promise<{ deletedCount: number }> {
  if (ids.length === 0) return { deletedCount: 0 }
  const res = await TestScript.deleteMany({ _id: { $in: ids }, workspaceId })
  return { deletedCount: res.deletedCount ?? 0 }
}

/** Cascade for a single test case delete. Matches by testCaseId; when
 * `workspaceId` is provided the route layer's tenancy guard is included. */
export async function deleteByTestCaseId(
  testCaseId: string,
  workspaceId?: string,
): Promise<{ deletedCount: number }> {
  const filter: Record<string, unknown> = { testCaseId }
  if (workspaceId) filter.workspaceId = workspaceId
  const res = await TestScript.deleteMany(filter)
  return { deletedCount: res.deletedCount ?? 0 }
}

/** Bulk cascade for a plan / multi-case delete — every script whose test case
 * is in `testCaseIds`. Used by the caseRepository plan-delete cascade so the
 * repository is the single owner of the script cascade. */
export async function deleteByTestCaseIds(testCaseIds: string[]): Promise<{ deletedCount: number }> {
  if (testCaseIds.length === 0) return { deletedCount: 0 }
  const res = await TestScript.deleteMany({ testCaseId: { $in: testCaseIds } })
  return { deletedCount: res.deletedCount ?? 0 }
}

/** Bulk delete by (applicationId, variantId?). Called by the case
 * repository's `deleteByVariant` cascade so the repository is the single
 * owner of the script cascade. The plan-delete paths reach it
 * transitively — `clearTestCases` / `delete` go through
 * `testCaseRepo.deleteByPlan`, which cascades scripts via
 * `deleteByTestCaseIds`. */
export async function deleteByVariant(opts: {
  applicationId: string
  variantId?: string
  workspaceId?: string
}): Promise<{ deletedCount: number }> {
  const filter: Record<string, unknown> = { applicationId: opts.applicationId }
  if (opts.variantId) filter.variantId = opts.variantId
  if (opts.workspaceId) filter.workspaceId = opts.workspaceId
  const res = await TestScript.deleteMany(filter)
  return { deletedCount: res.deletedCount ?? 0 }
}

/** Every distinct `testCaseId` a script references. Used by the orphan-script
 * boot backfill to find scripts whose owning test case is gone. Keeps
 * the TestScript model behind this single import site. */
export async function getDistinctTestCaseIds(): Promise<string[]> {
  return (await TestScript.distinct('testCaseId')) as string[]
}
