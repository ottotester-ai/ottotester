/**
 * Repository for TestExecution reads scoped to the candidate-coverage
 * compute.
 *
 * Today's codebase reaches into the TestExecution model directly from
 * many application-layer call sites (dashboard service, materialization,
 * the playwright reporter pipeline). The "domain objects belong to one
 * module" rule (see CLAUDE.md) is the long-term shape; the existing
 * callers were not refactored when this module was added. This module
 * stakes the domain-side claim for the new read the coverage compute
 * needs — future migrations of the other readers land here too.
 *
 * Public surface:
 *
 *   - `latestByTestName(workspaceId, variantId, testNames)` — group by
 *     testName, return the most recent execution per name. Used by the
 *     coverage compute to decide each candidate's pass/fail state.
 *   - `outcomesForRun(workspaceId, runId)` — every execution of one run
 *     with its script, spec file and status. Used by the failed-only
 *     re-run to find the run's failed tests.
 *   - `saveExecution(scope, save)` and `saveRunTotals(scope, save)`, with
 *     the run, workspace and variant the run's token is for — the only writes of a
 *     run's results and of its totals (`RunExecutionSummary`) while it
 *     runs. The run's reporter sends them from the Playwright process
 *     through the results route, because that process also runs a team's
 *     own test code and so is never given the database. The totals are
 *     owned here, beside the results, because they are the same run's
 *     results added up, written by the same reporter at the same moment;
 *     no other module writes them.
 *   - `checkExecutionSave(body)` and `checkRunTotalsSave(body)` — the one
 *     rule for what such a save may contain, which the route answers 400
 *     with and the saves enforce again underneath.
 */
import mongoose from 'mongoose'
import { TestExecution, type TestExecutionStatus } from '@server/db/models/TestExecution.js'
import { RunExecutionSummary } from '@server/db/models/RunExecutionSummary.js'
import { firstNonFieldKey } from '@server/db/scoped.js'

/**
 * The filter that keeps a view across runs to each test's first data row.
 * A run that uses every row of its Set saves each later row's result
 * apart, under `<test> [row N]` with `dataRowIndex` set. Comparing those
 * across runs would compare whatever value row N held in each run, which
 * changes when the Set is edited, so views across runs (regressions and
 * their streaks, triage, comparing releases, a test's latest result) read
 * the first row only, as script health does. Views of one run list every
 * row. Spread into a `$match`.
 */
export const FIRST_ROW_ONLY = { dataRowIndex: { $exists: false } } as const

/** One execution of a run, as `outcomesForRun` returns it. */
export interface RunExecutionOutcome {
  /** The script the test ran, from the run's manifest. Null on legacy
   * rows the backfill could not match to one script. */
  testScriptId: string | null
  testFile?: string
  status: TestExecutionStatus
}

/** Every execution of one run, oldest first, with the script each ran,
 * its spec file and its status. Every data row is included, since a
 * later row's failure is still a failure of that test.
 *
 * Takes no view on what counts as failing or as a sign-in helper: the
 * caller applies test reporting's `isFailing` and the Playwright fixture
 * filter, so each rule lives in one place. Used by the failed-only
 * re-run to find which tests failed, since a run's stored results carry
 * a fresh id rather than their test's.
 *
 * Tenancy: filters on `workspaceId` as well as `runId`, so a run id from
 * another workspace returns nothing. */
export async function outcomesForRun(workspaceId: string, runId: string): Promise<RunExecutionOutcome[]> {
  return TestExecution.find({ workspaceId, runId })
    .select({ _id: 0, testScriptId: 1, testFile: 1, status: 1 })
    .sort({ createdAt: 1 })
    .lean<RunExecutionOutcome[]>()
}

/** Shape returned by `latestByTestName` — one row per testName the
 * caller asked about, omitting names that have no execution at all. */
export interface LatestExecutionRow {
  testName: string
  executionId: string
  status: TestExecutionStatus
  createdAt: Date
}

/** For each testName in the input set, return the most recent
 * TestExecution within the (workspaceId, variantId) tuple.
 *
 * Tenancy: filters on `workspaceId` + `variantId` up front so a
 * mismatched workspace returns nothing rather than someone else's
 * data. Group then sort-first via Mongo's
 * `(variantId, testName, createdAt desc)` index — same shape the
 * dashboard's per-test history view reads.
 *
 * Ambiguity handling: TestExecution.ts notes
 * that `(variantId, testName)` may map to more than one TestScript.
 * When multiple TestCases share a name in the variant, all their
 * executions are returned by this query — the compute later
 * collapses to a single state per candidate using the most-recent
 * row across the whole testName cohort. Accepted v1 noise.
 *
 * Empty input → empty output (no query fires). */
export async function latestByTestName(
  workspaceId: string,
  variantId: string,
  testNames: string[],
): Promise<LatestExecutionRow[]> {
  if (testNames.length === 0) return []
  const rows = await TestExecution.aggregate<{
    _id: string
    executionId: string
    status: TestExecutionStatus
    createdAt: Date
  }>([
    {
      $match: {
        workspaceId,
        variantId,
        testName: { $in: testNames },
        ...FIRST_ROW_ONLY,
      },
    },
    // Sort newest-first BEFORE the group so `$first` actually picks
    // the latest execution. Without this sort, `$first` would pick
    // whichever row Mongo happened to scan first — undefined order.
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: '$testName',
        executionId: { $first: '$_id' },
        status: { $first: '$status' },
        createdAt: { $first: '$createdAt' },
      },
    },
  ]).exec()
  return rows.map(r => ({
    testName: r._id,
    executionId: r.executionId,
    status: r.status,
    createdAt: r.createdAt,
  }))
}

// ── Saves from a run's reporter ──────────────────────────────────────

/** One result's save, as the run's reporter sends it: which result to
 * write (`filter`: the run, the spec file, the name and the row, as
 * `resultFilter` in the reporter builds it) and what to write. The run is
 * named again here, but the save always uses the run its token is for. */
export interface ExecutionSave {
  filter: { runId?: string; testFile: string | null; testName: string; dataRowIndex: number | { $exists: false } }
  update: { $set: Record<string, unknown>; $setOnInsert?: Record<string, unknown>; $unset?: Record<string, unknown> }
}

/** The run's totals, as the reporter's `runSummaryUpdate` builds them: set
 * by a pass, or added to by a later data row's pass (`$inc`). */
export interface RunTotalsSave {
  update: { $set: Record<string, unknown>; $setOnInsert?: Record<string, unknown>; $inc?: Record<string, number> }
}

/** What a check of a save gives: the save, or why it is refused. */
export type SaveCheck<T> = { ok: true; save: T } | { ok: false; reason: string }

/** Why a save didn't happen, as a caller answers with it: a save the
 * check refused, a second result with one file and name (the unique
 * index), a value the model refused, or a database that can't be
 * reached. */
export type SaveFailureKind = 'not-allowed' | 'duplicate' | 'invalid' | 'unreachable'

/** `message` is what the run is told, fixed per kind, so nothing about the
 * database (its address, its names) crosses to the run's process.
 * `detail` is the database's own words, for the server's log only. */
export class ExecutionSaveError extends Error {
  constructor(readonly kind: SaveFailureKind, message: string, readonly detail?: string) {
    super(message)
    this.name = 'ExecutionSaveError'
  }
}

/** The run a save is for, from the run's token: never from what was sent. */
export interface SaveScope {
  runId: string
  workspaceId: string
  variantId: string
}

/** The fields a save takes from the run's token, never from what was sent. */
const RESULT_IDENTITY = ['runId', 'workspaceId', 'variantId'] as const
const TOTALS_IDENTITY = ['_id', 'runId', 'workspaceId', 'variantId'] as const

/** A filter value a save may match on: text, a number or null. Anything
 * else, an object above all, could be a query operator (`$ne`, `$regex`)
 * matching some other result. */
const isPlainValue = (v: unknown): boolean => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))

/** Each top-level field of a model's documents, from its schema, with
 * whether it is required and whether it holds a number. Read when a save
 * is checked, not when this module loads, so a test that stands in for a
 * model never needs its schema. */
function fieldsOf(model: mongoose.Model<any>): Map<string, { required: boolean; number: boolean }> {
  const fields = new Map<string, { required: boolean; number: boolean }>()
  for (const [name, type] of Object.entries(model.schema.paths)) {
    if (name === '__v' || name.includes('.')) continue
    fields.set(name, { required: !!(type as { isRequired?: boolean }).isRequired, number: type.instance === 'Number' })
  }
  return fields
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Check one change of a save (`$set`, `$unset`, ...): an object of plain
 * field names (`firstNonFieldKey`), each one `allowed`. The reason it is
 * refused, or null. */
function refusedChange(op: string, change: unknown, allowed: (field: string) => boolean): string | null {
  if (!isObject(change)) return `"${op}" must be an object of fields.`
  const key = firstNonFieldKey(change)
  if (key) return `"${key}" in "${op}" isn't a field name.`
  const field = Object.keys(change).find(f => !allowed(f))
  return field === undefined ? null : `"${field}" can't be changed with "${op}".`
}

/** Check that an update uses only the operators `rules` names, with
 * `$set` among them, and each operator only the fields its rule allows. */
function refusedUpdate(update: unknown, rules: Record<string, (field: string) => boolean>): string | null {
  if (!isObject(update)) return 'The save has no update.'
  const op = Object.keys(update).find(k => !Object.prototype.hasOwnProperty.call(rules, k))
  if (op !== undefined) return `"${op}" isn't a change a run's reporter makes.`
  if (!('$set' in update)) return 'The update has no "$set".'
  for (const [name, allowed] of Object.entries(rules)) {
    if (!(name in update)) continue
    const reason = refusedChange(name, update[name], allowed)
    if (reason) return reason
  }
  return null
}

/**
 * Whether a result save may be written: only the changes the reporter
 * makes (`$set`, `$setOnInsert`, `$unset`), only to fields the result
 * model has, and a filter of the run, file, name and row only, each a
 * plain value. `$unset` reaches only fields a result can be without, and
 * only `$set` may name the run, workspace or variant, which the save
 * replaces with the token's. The one rule: the route answers 400 with it,
 * and `saveExecution` runs it again. Pure.
 */
export function checkExecutionSave(body: unknown): SaveCheck<ExecutionSave> {
  if (!isObject(body)) return { ok: false, reason: 'The save must be an object with a filter and an update.' }
  const extra = Object.keys(body).find(k => k !== 'filter' && k !== 'update')
  if (extra !== undefined) return { ok: false, reason: `"${extra}" isn't part of a result save.` }
  const { filter, update } = body
  if (!isObject(filter)) return { ok: false, reason: 'The save has no filter.' }
  const notFilter = Object.keys(filter).find(k => !['runId', 'testFile', 'testName', 'dataRowIndex'].includes(k))
  if (notFilter !== undefined) return { ok: false, reason: `"${notFilter}" can't be part of the filter.` }
  // Plain values only, so the filter matches exactly one result. The one
  // object allowed is "no row" (`{ $exists: false }`), on the row alone.
  const row = filter.dataRowIndex
  const noRow = isObject(row) && Object.keys(row).length === 1 && row.$exists === false
  const notPlain = Object.entries(filter).find(([k, v]) => !isPlainValue(v) && !(k === 'dataRowIndex' && noRow))
  if (notPlain) return { ok: false, reason: `"${notPlain[0]}" in the filter must be text, a number or null.` }
  if (typeof filter.testName !== 'string' || filter.testName === '') return { ok: false, reason: 'The filter needs the test\'s name.' }
  if (filter.testFile !== null && typeof filter.testFile !== 'string') return { ok: false, reason: 'The filter\'s file must be text or null.' }
  if (filter.runId !== undefined && typeof filter.runId !== 'string') return { ok: false, reason: 'The filter\'s run must be text.' }
  if (!noRow && !(Number.isSafeInteger(row) && (row as number) >= 0)) {
    return { ok: false, reason: 'The filter\'s row must be a whole number, or { "$exists": false } for none.' }
  }
  const fields = fieldsOf(TestExecution)
  const identity = new Set<string>(RESULT_IDENTITY)
  const reason = refusedUpdate(update, {
    $set: f => fields.has(f) && f !== '_id',
    $setOnInsert: f => fields.has(f) && !identity.has(f),
    $unset: f => fields.get(f)?.required === false,
  })
  return reason ? { ok: false, reason } : { ok: true, save: body as unknown as ExecutionSave }
}

/**
 * Whether a run's totals may be written: `$set`, `$setOnInsert` and `$inc`
 * on fields the totals model has, `$inc` only on a number field and by a
 * number. Only `$set` may name the run, its workspace or its variant,
 * which the save replaces with the token's. Pure.
 */
export function checkRunTotalsSave(body: unknown): SaveCheck<RunTotalsSave> {
  if (!isObject(body)) return { ok: false, reason: 'The save must be an object with an update.' }
  const extra = Object.keys(body).find(k => k !== 'update')
  if (extra !== undefined) return { ok: false, reason: `"${extra}" isn't part of a totals save.` }
  const fields = fieldsOf(RunExecutionSummary)
  const identity = new Set<string>(TOTALS_IDENTITY)
  const reason = refusedUpdate(body.update, {
    $set: f => fields.has(f),
    $setOnInsert: f => fields.has(f) && !identity.has(f),
    $inc: f => fields.get(f)?.number === true && !identity.has(f),
  })
  if (reason) return { ok: false, reason }
  const inc = (body.update as { $inc?: Record<string, unknown> }).$inc ?? {}
  const notNumber = Object.entries(inc).find(([, n]) => typeof n !== 'number' || !Number.isFinite(n))
  if (notNumber) return { ok: false, reason: `"${notNumber[0]}" in "$inc" must be a number.` }
  return { ok: true, save: body as unknown as RunTotalsSave }
}

/** The driver's errors that mean the database can't be reached, rather
 * than that one write was refused. A cleared connection pool and a closed
 * server count too: both say the server is gone, not that it refused. */
export const UNREACHABLE_ERROR_NAMES = [
  'MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError',
  'MongooseServerSelectionError', 'MongoNotConnectedError', 'MongoTopologyClosedError',
  'MongoPoolClearedError', 'MongoServerClosedError',
] as const

/** Whether a failed write means the database can't be reached: the driver
 * couldn't reach it, the write waited for a connection that never came, or
 * the connection is no longer open (`readyState` other than 1). A write
 * the database refused, such as one it found invalid, is not. Pure. */
export function isDatabaseUnreachable(err: unknown, readyState: number): boolean {
  if (readyState !== 1) return true
  const { name, message } = (err ?? {}) as { name?: string; message?: string }
  return (UNREACHABLE_ERROR_NAMES as readonly string[]).includes(name ?? '') || /buffering timed out/i.test(message ?? '')
}

/** A failed write, as the kind a caller answers with: a fixed message the
 * run sees, and the database's own words as `detail`, which only the
 * server logs. Anything unexpected is thrown as it came; the route answers
 * it with a fixed message too. */
function saveFailure(err: unknown): never {
  const { name, code, message } = (err ?? {}) as { name?: string; code?: unknown; message?: string }
  const detail = message ?? String(err)
  if (isDatabaseUnreachable(err, mongoose.connection.readyState)) {
    throw new ExecutionSaveError('unreachable', "The server can't reach its database right now.", detail)
  }
  if (code === 11000) {
    throw new ExecutionSaveError('duplicate', "Another result saved for this run has this test's file and name, so this one was refused.", detail)
  }
  if (name === 'ValidationError' || name === 'CastError' || name === 'StrictModeError') {
    throw new ExecutionSaveError('invalid', "The result can't be saved as sent.", detail)
  }
  throw err
}

/**
 * Save one result of a run as an upsert, so a retry, a heal check or a
 * later copy of the test replaces the result it saved before. The run,
 * workspace and variant come from the run's token (`scope`), never from
 * the save: the filter and `$set` are given them here, so a save can't
 * reach or move a result of another run, or file one under another
 * variant. The update's other changes are the reporter's, once
 * `checkExecutionSave` allows them. Values are checked against the model
 * too (`runValidators`), since the sender also runs a team's own code.
 *
 * Throws `ExecutionSaveError` for a save that is refused or a database
 * that can't be reached, and anything else as it came.
 */
export async function saveExecution(scope: SaveScope, save: ExecutionSave): Promise<void> {
  const checked = checkExecutionSave(save)
  if (!checked.ok) throw new ExecutionSaveError('not-allowed', checked.reason)
  const { filter, update } = checked.save
  const { runId, workspaceId, variantId } = scope
  try {
    await TestExecution.updateOne(
      { ...filter, runId, workspaceId, variantId },
      { ...update, $set: { ...update.$set, runId, workspaceId, variantId } },
      { upsert: true, setDefaultsOnInsert: true, runValidators: true },
    )
  } catch (err) {
    saveFailure(err)
  }
}

/**
 * Save a run's totals: one document per run (the model's unique index on
 * `runId`). A pass sets its counts; a later data row's pass adds its own
 * (`$inc`). The run, workspace and variant come from the run's token, as
 * in `saveExecution`, and it throws as `saveExecution` does.
 */
export async function saveRunTotals(scope: SaveScope, save: RunTotalsSave): Promise<void> {
  const checked = checkRunTotalsSave(save)
  if (!checked.ok) throw new ExecutionSaveError('not-allowed', checked.reason)
  const { update } = checked.save
  const { runId, workspaceId, variantId } = scope
  try {
    await RunExecutionSummary.updateOne(
      { runId, workspaceId, variantId },
      { ...update, $set: { ...update.$set, _id: runId, runId, workspaceId, variantId } },
      { upsert: true, setDefaultsOnInsert: true, runValidators: true },
    )
  } catch (err) {
    saveFailure(err)
  }
}
