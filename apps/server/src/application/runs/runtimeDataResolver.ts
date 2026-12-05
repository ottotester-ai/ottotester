/**
 * runtimeDataResolver — the one place a run resolves "what data does
 * this test use?" for the unified Test Data Set model.
 *
 * The Playwright subprocess calls `readData('<testCaseId>')`, which
 * hits `GET /api/runtime/runs/:runId/data` (see `routes/runtime/data.ts`);
 * that route delegates here. This function owns the resolution CHAIN —
 * run → test case → its current script → the one DataBinding → the bound
 * TestDataSet → one row — and returns the row's flat values map.
 *
 * Layer: `application/runs/`. The chain spans three domain modules
 * (`testRuns`, `testCases`, `dataBindings` + `testDataSets`), which a
 * single `domain/` module may not cross; the atomic single-use claim
 * primitive (`pickRow`) and the set read (`findById`) live in
 * `domain/testDataSets` and are called here. There is exactly one
 * resolver — no parallel resolution logic anywhere else.
 *
 * Row selection (the optional `rowIndex`):
 *   - No `rowIndex` (a normal single-row run): single-use → atomically
 *     claim the next Ready row (`pickRow`, one `findOneAndUpdate`);
 *     reusable → return the first row, untouched.
 *   - `rowIndex = i` (the "run against all rows" full-coverage loop):
 *     return row *i* directly, no claim, no status change. Built in
 *     here from day one so that loop runs over this primitive, not a
 *     resolver rewrite.
 *
 * Binding lookup is keyed by the stable `testCaseId`:
 * `testCaseId → DataBinding(testCaseId)`, direct — it survives
 * regeneration (which changes the content-hash `scriptId`). The
 * exactly-one-binding enforcement (zero → error, >1 → error) is
 * defense-in-depth over the sparse-unique index.
 *
 * Fixtures (`type='fixture'`, e.g. login/auth) have no Test Data and
 * never call `readData`; the resolver returns a structured
 * `no-test-data` result for them rather than erroring hard.
 *
 * Values from a prerequisite test (ADR 0041): a field with a `from` is
 * filled in from the test providing that label, in the same run and pass
 * (`resolveFromFields`). This is the one place that happens, so a script
 * reads every value, its own or handed on, through `readData`.
 *
 * Own copies (ADR 0041): a test that runs its own copy of a chain names
 * the copy (`copy`, the id of the test it is for). Every test in the copy
 * then reads that copy's values: its "new value each run" token adds the
 * copy id, the copy's details overlay the fields they name, and a `from`
 * of a label in the copy reads the copy's values. A `from` of a label the
 * test shares reads the shared run's. Without a copy nothing changes.
 */
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
// The pure chain helpers come from their own module, not the module index,
// so a test that stands in for the repository keeps them.
import { linkLabels, ownCopyChain, copiedLabels } from '@server/domain/testCases/stateFixtureGraph.js'
import { findAllByTestCaseId, isReadByRuns, type DataBindingDto } from '@server/domain/dataBindings/index.js'
import { findById as findSetById, pickRow } from '@server/domain/testDataSets/index.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import { appRepoSlug } from '@server/infrastructure/git/canonicalNames.js'
import { getWorktreePath } from '@server/infrastructure/git/stateLayout.js'
import { materializeRowFiles } from '@server/application/runs/rowFileMaterialization.js'
import { freshenValue, deriveFreshToken } from '@server/application/runs/freshValue.js'
import type { FileCellRuntime } from '@server/application/runs/fileCellMaterializer.js'
import type { IFileRef, ISharedSetColumnDef } from '@server/domain/testDataSets/index.js'
import type { ITestDataSet, ITestDataSetRow } from '@server/db/models/TestDataSet.js'
import { needsOwnColumn, type IPlannedDataField } from '@server/db/models/plannedDataField.js'
import { readHandedOnValues } from '@server/application/fixtures/runtime.js'

/** Stable error codes the route maps to HTTP statuses + plain-language
 * messages. Each names the test so a Playwright failure trace tells the
 * operator exactly which test and what to do — never a bare 404. */
export type RuntimeDataErrorCode =
  | 'run-not-found'
  | 'test-not-found'
  // The run asked for an own copy no test of its variant asks for.
  | 'copy-not-found'
  | 'no-binding'
  | 'ambiguous-binding'
  | 'set-missing'
  | 'set-empty'
  | 'no-rows-left'
  | 'row-out-of-range'
  | 'file-materialization-failed'
  // A value a prerequisite test should have handed on, and didn't (ADR
  // 0041). Its own code, so the route gives it a status the used-up-data
  // check doesn't read as "already used".
  | 'handed-on-value-missing'
  // A `from` field the run can't fill in: no test provides the label, the
  // providing test doesn't declare the key, or its rows are single-use.
  | 'hand-on-not-possible'

/** The failure a test gets when the prerequisite test it takes a value
 * from ran, but didn't hand that value on in this run. Names the test and
 * the key, never a value. Exported with its parser, so the healer can
 * recognize this failure in a run's output without matching text by hand. */
export function handedOnValueMissingMessage(providerName: string, key: string): string {
  return `The prerequisite test "${providerName}" didn't hand on ${key} in this run.`
}

/** The test and key named by `handedOnValueMissingMessage` anywhere in
 * `text` (the runtime helper puts it inside its own failure line), or null
 * when the text carries no such failure. */
export function parseHandedOnValueMissing(text: string): { providerName: string; key: string } | null {
  const m = /The prerequisite test "(.+?)" didn't hand on ([A-Za-z][A-Za-z0-9_]*) in this run\./.exec(text)
  return m ? { providerName: m[1]!, key: m[2]! } : null
}

export type RuntimeDataResult =
  | {
      kind: 'ok'
      values: Record<string, string>
      /** Materialized file-cell columns for the resolved row.
       * Keyed by column name; each value is the on-disk `FileCellRuntime`
       * (`{ path, originalName, mimeType, size, sha256 }`) the generated
       * spec passes to `setInputFiles(data.<col>.path)`. Absent when the
       * Set has no file columns or the row carries no file cells — the
       * common case pays nothing. */
      files?: Record<string, FileCellRuntime>
    }
  /** Fixture / no-data test — not an error; the subprocess treats it
   * as "this test has no Test Data" and reads nothing. */
  | { kind: 'no-test-data' }
  | { kind: 'error'; code: RuntimeDataErrorCode; message: string }

export interface ResolveRuntimeDataOptions {
  /** Explicit 0-based row to return, untouched (the all-rows loop sets
   * this per iteration). Omitted → single-row claim/first-row path. */
  rowIndex?: number
  /** Which Playwright pass of the run is asking, when it is not the
   * first: the heal loop names each check pass (`heal-<attempt>`). It
   * goes into the "new value each run" token, so a check pass does not
   * re-use the values its first pass already created things with.
   * Omitted for the first pass, whose values stay exactly as before. */
  pass?: string
  /** The own copy of a chain the asking test runs in (ADR 0041): the id of
   * the test the copy is for. Omitted in the shared run, whose values stay
   * exactly as before. */
  copy?: string
}

/** An own copy of a chain as the resolver reads it: its id, the labels in
 * it (`ownCopyChain`), and its detail values by label and field key. */
interface CopyScope {
  id: string
  labels: ReadonlySet<string>
  details: ReadonlyMap<string, ReadonlyMap<string, string>>
}

/** The copy a run names, from the test it is for, or null when no test of
 * the run's variant by that id asks for its own copy. Its labels are worked
 * out from the saved providers by the run groups' own rule, so the values
 * a test reads come from the same runs the groups made. */
async function loadCopyScope(copyId: string, variantId: string): Promise<CopyScope | null> {
  const owner = await testCaseRepo.findById(copyId)
  if (!owner || owner.variantId !== variantId || owner.stateId || !owner.ownCopies?.length) return null
  const providers = await testCaseRepo.findProvidersForVariant(variantId)
  const requiresByLabel = new Map(providers.map(p => [p.stateId, p.requires]))
  const required = linkLabels(owner.dependencies, new Map(providers.map(p => [p._id, p.stateId])))
  const labels = ownCopyChain(copiedLabels(owner.ownCopies, required), l => requiresByLabel.get(l))
  if (labels.size === 0) return null
  const details = new Map<string, Map<string, string>>()
  for (const d of owner.ownCopies.flatMap(c => c.details ?? [])) {
    if (!labels.has(d.stateId)) continue
    const byKey = details.get(d.stateId) ?? new Map<string, string>()
    // The first value for a field wins; the plan check refuses a second.
    if (!byKey.has(d.key)) byKey.set(d.key, d.value)
    details.set(d.stateId, byKey)
  }
  return { id: copyId, labels, details }
}

/**
 * The copy a test asks to run in, by the run's one rule: loaded and
 * checked by `loadCopyScope`, and refused as `copy-not-found` when no test
 * of the variant asks for it, so a test never picks up the shared run's
 * values in its place. No copy asked for is the shared run (`null`). The
 * one check, for a run's `readData` and the generator's explore values.
 */
async function copyScopeFor(
  copy: string | undefined,
  variantId: string,
  testName: string,
): Promise<{ ok: true; scope: CopyScope | null } | { ok: false; error: Extract<RuntimeDataResult, { kind: 'error' }> }> {
  if (!copy) return { ok: true, scope: null }
  const scope = await loadCopyScope(copy, variantId)
  if (scope) return { ok: true, scope }
  return {
    ok: false,
    error: {
      kind: 'error',
      code: 'copy-not-found',
      message: `"${testName}" runs in its own copy of a prerequisite chain, but no test of this app asks for that copy (${copy}). Plan again.`,
    },
  }
}

/** The copy a test providing `stateId` reads its values in: the copy when
 * the label is in it, else the shared run (undefined). */
function copyFor(scope: CopyScope | null, stateId: string | undefined): { id: string; details?: ReadonlyMap<string, string> } | undefined {
  if (!scope || !stateId || !scope.labels.has(stateId)) return undefined
  return { id: scope.id, details: scope.details.get(stateId) }
}

/** Resolve the one usable binding for a test, workspace-scoped, keyed
 * by the stable `testCaseId` (it survives regeneration, which changes
 * the content-hash `scriptId`). Keeps the bindings a run reads
 * (`isReadByRuns`), then enforces exactly one (defense-in-depth over
 * the unique index). */
async function resolveBinding(
  workspaceId: string,
  testCaseId: string,
): Promise<
  | { ok: true; binding: DataBindingDto }
  | { ok: false; code: 'no-binding' | 'ambiguous-binding' }
> {
  const all = await findAllByTestCaseId(workspaceId, testCaseId)
  const usable = all.filter(isReadByRuns)
  if (usable.length === 0) return { ok: false, code: 'no-binding' }
  if (usable.length > 1) return { ok: false, code: 'ambiguous-binding' }
  return { ok: true, binding: usable[0]! }
}

/**
 * A test's one usable link and the Set it reads, or null when the test has
 * no usable link yet (a first write provisions it after the script exists)
 * or the Set is gone. The same binding rule a run uses, so writing a test
 * sees what its run will read.
 */
export async function findBoundLink(
  workspaceId: string,
  testCaseId: string,
): Promise<{ binding: DataBindingDto; set: ITestDataSet } | null> {
  const bound = await resolveBinding(workspaceId, testCaseId)
  if (!bound.ok) return null
  const set = await findSetById(workspaceId, bound.binding.setId!)
  return set ? { binding: bound.binding, set } : null
}

/**
 * The columns of a test's one bound Test Data Set, by name, or null when
 * the test has no usable binding yet. See `findBoundLink`.
 */
export async function findBoundColumns(
  workspaceId: string,
  testCaseId: string,
): Promise<Map<string, ITestDataSet['columns'][number]> | null> {
  const linked = await findBoundLink(workspaceId, testCaseId)
  return linked ? new Map(linked.set.columns.map((c) => [c.name, c])) : null
}

/**
 * A copy of `byColumn` where each field name a test's link maps
 * (`DataBinding.fieldMappings`, field name → column name) reads its mapped
 * column. A test's script reads `data.<field>`, and the link says which
 * column that field reads, so a column can be named anything, a form's own
 * field id included, and a renamed column (whose rename updates the link)
 * keeps working.
 *
 * Every column stays readable by its own name. Where a field and another
 * column share a name, the link decides: the tester chose that column for
 * the field on the test's link page, and the next run must read it. Values
 * come from the columns as read, never from another mapped name, so the
 * order of the mapping changes nothing. A field mapped to a column with no
 * value in this row keeps whatever its own name holds.
 *
 * Returns a new null-prototype object: names come from operator-edited
 * links and columns, so `__proto__` must land as a plain own key.
 */
export function withMappedNames<T>(
  byColumn: Record<string, T>,
  fieldMappings: Record<string, string> | undefined,
): Record<string, T> {
  const out: Record<string, T> = Object.assign(Object.create(null), byColumn)
  for (const [field, column] of Object.entries(fieldMappings ?? {})) {
    if (field === column) continue
    if (!Object.prototype.hasOwnProperty.call(byColumn, column)) continue
    out[field] = byColumn[column] as T
  }
  return out
}

/**
 * A test's Test Data as it stands, by column name: its bound Set's first
 * row, with each column's default where the row has no cell. What the Set
 * holds, never a fresh value: writing compares a value typed as fixed text
 * with these, so a value already in Test Data reads its column instead of
 * getting a new one. Text columns only. A sensitive column's value comes
 * back apart, in `secrets`, so the caller treats it like a sign-in value:
 * never swapped in, never copied into a new column. Null when the test
 * has no usable binding yet.
 */
export async function findBoundValues(
  workspaceId: string,
  testCaseId: string,
): Promise<{ values: Record<string, string>; secrets: string[] } | null> {
  const bound = await resolveBinding(workspaceId, testCaseId)
  if (!bound.ok) return null
  const set = await findSetById(workspaceId, bound.binding.setId!)
  if (!set) return null
  return storedTextValues(set)
}

/**
 * A Set's first row as it is stored, by column name: each text column's
 * cell, else its default, with sensitive values apart in `secrets`. What
 * `findBoundValues` returns for a test's linked Set, and what writing a
 * test compares with for a Set the tester picked, before the test's first
 * link to it exists. Pure.
 */
export function storedTextValues(
  set: Pick<ITestDataSet, 'columns' | 'rows'>,
): { values: Record<string, string>; secrets: string[] } {
  const row = set.rows?.[0]
  const values: Record<string, string> = Object.create(null)
  const secrets: string[] = []
  for (const col of set.columns) {
    if (col.system || col.type === 'file') continue
    const cell = row?.values?.[col.name]
    const value = cell !== undefined ? cell : col.default
    if (value === undefined) continue
    if (col.sensitive) secrets.push(value)
    else values[col.name] = value
  }
  return { values, secrets }
}

/**
 * One row's flat values map, the rule every `readData` reads by: column
 * defaults overlaid by the row's cells, system and file columns left out.
 * Matches the documented "omitted cells fall through to the column default
 * at read time". File columns are surfaced separately as materialized
 * FileCellRuntime objects, never as string cells.
 *
 * Shared by a test's own read and by a test taking a typed-in value from
 * its prerequisite test (ADR 0041), so the value handed on is the one the
 * prerequisite test typed, in the same run and pass.
 *
 * Null-prototype accumulator: column names are operator-defined, so a
 * column literally named `__proto__` (or `constructor`) must land as a
 * plain own key, never mutate the object's prototype. JSON.stringify
 * still serializes a null-proto object normally.
 */
function rowValues(
  set: ITestDataSet,
  row: ITestDataSetRow,
  runId: string,
  pass: string | undefined,
  copy: { id: string; details?: ReadonlyMap<string, string> } | undefined,
  /** The reading test's link mapping: its field names are added beside the
   * column names (`withMappedNames`). */
  fieldMappings: Record<string, string> | undefined,
): Record<string, string> {
  const byColumn: Record<string, string> = Object.create(null)
  for (const col of set.columns) {
    if (col.system || col.type === 'file') continue
    const cell = row.values?.[col.name]
    if (col.freshPerRun) {
      // This column gets a new, shape-preserving value
      // every run. Freshen the seed (cell, else default, else empty)
      // deterministically from (runId, column id, row id): stable for
      // the same row within a pass, different across runs, and distinct
      // per row/column by construction. A heal check pass adds its name,
      // so it does not collide with what the first pass created; the
      // first pass adds nothing, so its token is unchanged. Unlike the
      // other columns, a flagged column ALWAYS yields a value even when
      // the seed is empty — turning the flag on means "give me a fresh one".
      // An own copy adds its id, so it never collides with the shared run
      // or another copy; without one the token is exactly as before.
      const seed = cell !== undefined ? cell : (col.default ?? '')
      const token = deriveFreshToken([
        runId, ...(pass ? [pass] : []), ...(copy ? [copy.id] : []), col.id ?? col.name, row.id,
      ])
      byColumn[col.name] = freshenValue(seed, col.type, token)
      continue
    }
    if (cell !== undefined) byColumn[col.name] = cell
    else if (col.default !== undefined) byColumn[col.name] = col.default
  }
  const values = withMappedNames(byColumn, fieldMappings)
  // A copy's detail values win over the field's own, and are never made
  // new each run: they are what the copy was asked for. The plan check
  // lets a detail name only a field the test types in.
  for (const [key, value] of copy?.details ?? []) values[key] = value
  // A row a form should refuse also carries the field it breaks (its id on
  // the page, else its column) and the rule, so one test run on every row
  // checks each row's own field. `$` keys can't clash with a column name.
  if (row.refusal) {
    const col = set.columns.find((c) => c.formField?.path === row.refusal!.path)
    values.$refusedField = col?.formField?.pageId ?? col?.name ?? row.refusal.path
    values.$refusedRule = row.refusal.rule
  }
  return values
}

/** Whether a test reads a Test Data Set of its own: unless the plan names
 * fields and every one of them comes from, or is handed on to, another
 * test (ADR 0041). A test with no planned fields keeps its Set, as before. */
function needsOwnSet(planned: readonly IPlannedDataField[] | undefined): boolean {
  return !planned || planned.length === 0 || planned.some(needsOwnColumn)
}

/** The run's own folder, where its specs run and the hand-on helpers
 * write (the worktree the orchestrator checks out for the run). Worked out
 * from the run's workspace and variant, so a reader outside the run's
 * process finds the same place. */
async function runWorktreeDir(runId: string, run: { workspaceId: string; variantId: string }): Promise<{ orgId: string; runDir: string }> {
  const workspace = await workspaceRepo.getWorkspaceByIdActive(run.workspaceId)
  if (!workspace) {
    throw new Error('the run’s workspace could not be loaded.')
  }
  const variant = await variantRepo.findById(run.variantId)
  if (!variant || variant.workspaceId !== run.workspaceId) {
    throw new Error('the run’s variant could not be loaded.')
  }
  const slug = appRepoSlug({ orgId: workspace.orgId, appId: variant.applicationId })
  return { orgId: workspace.orgId, runDir: getWorktreePath(slug, runId) }
}

/**
 * The values a test takes from its prerequisite tests (ADR 0041), keyed by
 * the test's own field key. For each `from` field, the test providing its
 * label is found, then:
 *
 *   - a field that test hands on (`handOn`) reads what it handed on in this
 *     run and pass; nothing handed on is `handed-on-value-missing`;
 *   - a field it types in is worked out again from its own Set and row, by
 *     the rule its own `readData` used (`rowValues`), so no script has to
 *     hand it on. Only a reusable row can be read twice to the same value:
 *     a single-use Set would claim a different row, so it is refused.
 *
 * The first-row rule is the one a normal pass reads by; an all-rows run's
 * row index belongs to the asking test's own Set, not to the provider's.
 * Messages name tests and keys, never a value, since a handed-on value can
 * be an id the app issued or a person's data.
 */
async function resolveFromFields(opts: {
  runId: string
  run: { workspaceId: string; variantId: string }
  testName: string
  fields: IPlannedDataField[]
  pass: string | undefined
  /** The own copy the asking test runs in, if any: a label in it is read
   * from the copy, any other from the shared run. */
  copyScope: CopyScope | null
}): Promise<{ ok: true; values: Record<string, string> } | { ok: false; error: RuntimeDataResult }> {
  const { runId, run, testName, fields, pass, copyScope } = opts
  const values: Record<string, string> = Object.create(null)
  const refuse = (message: string) => ({ ok: false as const, error: { kind: 'error' as const, code: 'hand-on-not-possible' as const, message } })
  let runDir: string | undefined
  for (const field of fields) {
    const { stateId, key } = field.from!
    const copy = copyFor(copyScope, stateId)
    const provider = await testCaseRepo.findProviderByStateId(run.variantId, stateId)
    if (!provider) {
      return refuse(`"${testName}" takes ${field.key} from the test that provides ${stateId}, but no test provides it. Plan again so a test provides it.`)
    }
    const providerName = provider.name || provider._id
    const target = (provider.plannedDataFields ?? []).find(f => f.key === key)
    if (!target) {
      return refuse(`"${testName}" takes ${field.key} from the prerequisite test "${providerName}", but that test has no field named ${key}. Plan again so it declares one.`)
    }
    if (target.from) {
      return refuse(`"${testName}" takes ${field.key} from "${providerName}", which takes ${key} from another test itself. Plan again so "${testName}" names the test that first types it in or hands it on.`)
    }
    if (target.source === 'handOn') {
      try {
        runDir ??= (await runWorktreeDir(runId, run)).runDir
      } catch (err) {
        return refuse(`"${testName}" couldn't read what "${providerName}" handed on: ${err instanceof Error ? err.message : String(err)}`)
      }
      const value = readHandedOnValues(runDir, runId, pass, stateId, copy?.id)?.[key]
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return { ok: false, error: { kind: 'error', code: 'handed-on-value-missing', message: handedOnValueMissingMessage(providerName, key) } }
      }
      values[field.key] = String(value)
      continue
    }
    // A value the providing test types in: its own Set, row and pass.
    const bound = await resolveBinding(run.workspaceId, provider._id)
    const set = bound.ok ? await findSetById(run.workspaceId, bound.binding.setId!) : null
    if (!bound.ok || !set) {
      return refuse(`"${testName}" takes ${field.key} from the prerequisite test "${providerName}", but that test has no Test Data to read ${key} from yet.`)
    }
    if (bound.binding.consumption === 'single-use') {
      return refuse(`"${testName}" takes ${field.key} from the prerequisite test "${providerName}", whose Test Data uses each row once. Values can only be handed on from reusable rows: make its rows reusable on Test Data.`)
    }
    const row = set.rows[0]
    // Read through the providing test's own link, so `key`, that test's
    // field name, finds its value even when its column is named otherwise.
    const value = row ? rowValues(set, row, runId, pass, copy, bound.binding.fieldMappings)[key] : undefined
    if (value === undefined) {
      return refuse(`"${testName}" takes ${field.key} from the prerequisite test "${providerName}", but that test's Test Data has no value for ${key}.`)
    }
    values[field.key] = value
  }
  return { ok: true, values }
}

/**
 * The run and the test it asks data for, as both resolvers read them. The
 * run scopes the request to its workspace: the route's `requireRunToken`
 * gate already validated it, and re-reading here keeps the resolver
 * self-contained and unit-testable without the middleware.
 *
 * The tenancy seam: the per-run token authorizes THIS run only, and a run
 * resolves data solely for test cases in its OWN variant. Without this a
 * leaked or forged `testCaseId` from another tenant could probe a foreign
 * test's existence or name through the error path (the bound set and
 * binding are already workspace-scoped downstream; this is the layer
 * above them). A mismatch is reported as not-found, uniform, never
 * revealing the foreign test.
 */
async function findRunAndTestCase(runId: string, testCaseId: string): Promise<
  | { ok: true; run: NonNullable<Awaited<ReturnType<typeof runRepo.findById>>>; testCase: NonNullable<Awaited<ReturnType<typeof testCaseRepo.findById>>> }
  | { ok: false; error: Extract<RuntimeDataResult, { kind: 'error' }> }
> {
  const run = await runRepo.findById(runId)
  if (!run) {
    return { ok: false, error: { kind: 'error', code: 'run-not-found', message: `Run ${runId} was not found.` } }
  }
  // The test must be the run's: in its variant and in its workspace. A
  // run's variant could be changed through the run update route before it
  // kept to `status`, so the variant alone doesn't prove the test is this
  // workspace's. Answered as not found either way.
  const testCase = await testCaseRepo.findById(testCaseId)
  if (!testCase || testCase.variantId !== run.variantId || testCase.workspaceId !== run.workspaceId) {
    return {
      ok: false,
      error: {
        kind: 'error',
        code: 'test-not-found',
        message: `This test (${testCaseId}) was not found, so its Test Data can't be resolved.`,
      },
    }
  }
  return { ok: true, run, testCase }
}

/**
 * Just the values a test takes from its prerequisite tests, for one pass
 * (ADR 0041), keyed by the test's own field key. What the generator
 * explores a test with after running its prerequisites first: the values
 * they made in that setup's pass, by the same rule as a run's `readData`
 * (`resolveFromFields`). It never picks the test's own row, so reading
 * exploration values never claims one of its single-use rows. An empty map
 * for a test with no `from` fields.
 *
 * `copy` is the own copy the setup ran the test's chain in, if any: each
 * label in it is read from that copy, every other from the shared run, and
 * a copy no test asks for is refused (`copyScopeFor`).
 */
export async function resolveFromValuesForPass(
  runId: string,
  testCaseId: string,
  pass: string,
  copy?: string,
): Promise<{ kind: 'ok'; values: Record<string, string> } | Extract<RuntimeDataResult, { kind: 'error' }>> {
  const found = await findRunAndTestCase(runId, testCaseId)
  if (!found.ok) return found.error
  const { run, testCase } = found
  const testName = testCase.name || testCaseId
  const copyScope = await copyScopeFor(copy, run.variantId, testName)
  if (!copyScope.ok) return copyScope.error
  const fields = (testCase.plannedDataFields ?? []).filter(f => f.from)
  if (fields.length === 0) return { kind: 'ok', values: {} }
  const resolved = await resolveFromFields({ runId, run, testName, fields, pass, copyScope: copyScope.scope })
  if (!resolved.ok) return resolved.error as Extract<RuntimeDataResult, { kind: 'error' }>
  return { kind: 'ok', values: resolved.values }
}

/**
 * Resolve the runtime data for one test in one run.
 *
 * @param runId       the asking run (scopes the request to its workspace)
 * @param testCaseId  the test identifying ITSELF — the OttoTester
 *                    `testCaseId`, never Playwright's `test.info().testId`
 * @param opts.rowIndex  explicit row for the all-rows loop (no claim)
 * @param opts.pass      the asking pass when it is a heal check (fresh values)
 * @param opts.copy      the own copy of a chain the asking test runs in
 */
export async function resolveRuntimeData(
  runId: string,
  testCaseId: string,
  opts: ResolveRuntimeDataOptions = {},
): Promise<RuntimeDataResult> {
  // 1-2. The run, scoping the request to its workspace, and the test it
  // asks for, from the run's own variant (`findRunAndTestCase`).
  const found = await findRunAndTestCase(runId, testCaseId)
  if (!found.ok) return found.error
  const { run, testCase } = found
  const workspaceId = run.workspaceId
  const testName = testCase.name || testCaseId

  // 3. Fixtures carry no Test Data — structured no-data, not an error.
  if (testCase.type === 'fixture') {
    return { kind: 'no-test-data' }
  }

  // 3a. The own copy this test runs in (ADR 0041), if its project names
  // one. A copy no test of this variant asks for is refused, never read as
  // the shared run, so a test can't pick up values it wasn't meant to.
  const copyChecked = await copyScopeFor(opts.copy, run.variantId, testName)
  if (!copyChecked.ok) return copyChecked.error
  const copyScope = copyChecked.scope
  // This test's own values: the copy's when it is the test the copy is for
  // or a prerequisite test in it, else the shared run's.
  const ownCopy = copyScope && (testCase._id === copyScope.id ? { id: copyScope.id } : copyFor(copyScope, testCase.stateId))

  // 3b. Values a prerequisite test provides (ADR 0041), worked out before
  // this test's own row is picked, so a field the run can't fill in never
  // spends a single-use row.
  const fromFields = (testCase.plannedDataFields ?? []).filter(f => f.from)
  const handedOn = fromFields.length > 0
    ? await resolveFromFields({ runId, run, testName, fields: fromFields, pass: opts.pass, copyScope })
    : { ok: true as const, values: {} as Record<string, string> }
  if (!handedOn.ok) return handedOn.error

  // 3c. A test whose planned fields all come from, or are handed on to,
  // other tests has no Set of its own (none of them gets a column), so it
  // gets just the values its prerequisite tests provide. Its binding is
  // never read, even when one is left from before it was planned again
  // this way: a single-use one would claim a row for nothing.
  if (!needsOwnSet(testCase.plannedDataFields)) {
    return { kind: 'ok', values: Object.assign(Object.create(null), handedOn.values) }
  }

  // 4. The one usable binding for this test, keyed by testCaseId
  // (exactly-one enforcement = defense-in-depth over the index).
  const bound = await resolveBinding(workspaceId, testCaseId)
  if (!bound.ok) {
    return {
      kind: 'error',
      code: bound.code,
      message:
        bound.code === 'no-binding'
          ? `No Test Data is set up for "${testName}" yet. Open the test and pick a Set on Test Data.`
          : `"${testName}" is linked to more than one Test Data Set. Open Test Data and keep just one.`,
    }
  }
  const binding = bound.binding

  // 5. The bound set. `setId` is non-null here (filtered in resolveBinding).
  const set = await findSetById(workspaceId, binding.setId!)
  if (!set) {
    return {
      kind: 'error',
      code: 'set-missing',
      message: `The Test Data Set for "${testName}" could not be loaded. Open Test Data and re-pick a Set.`,
    }
  }

  // 6. Pick the row.
  let row: ITestDataSetRow | null = null
  if (opts.rowIndex !== undefined) {
    // All-rows full-coverage loop: return row i untouched, no claim.
    if (
      !Number.isInteger(opts.rowIndex) ||
      opts.rowIndex < 0 ||
      opts.rowIndex >= set.rows.length
    ) {
      return {
        kind: 'error',
        code: 'row-out-of-range',
        message: `Row ${opts.rowIndex} is out of range for "${testName}" (the Set has ${set.rows.length} row(s)).`,
      }
    }
    row = set.rows[opts.rowIndex]!
  } else if (binding.consumption === 'single-use') {
    // A zero-row set is "empty", not "all used" — distinguish so the
    // operator isn't told to "reset a used row" when there are none.
    if (set.rows.length === 0) {
      return {
        kind: 'error',
        code: 'set-empty',
        message: `The Test Data Set for "${testName}" is empty — add a row on Test Data.`,
      }
    }
    // Atomic claim-at-resolve: one findOneAndUpdate flips the next Ready
    // row to Used. Two concurrent runs can never read the same row.
    row = await pickRow(workspaceId, binding.setId!)
    if (!row) {
      return {
        kind: 'error',
        code: 'no-rows-left',
        message: `"${testName}" has no rows left to use — reset a used row or add rows on Test Data.`,
      }
    }
  } else {
    // Reusable: return the first row, untouched.
    if (set.rows.length === 0) {
      return {
        kind: 'error',
        code: 'set-empty',
        message: `The Test Data Set for "${testName}" is empty — add a row on Test Data.`,
      }
    }
    row = set.rows[0]!
  }

  // 7. Build the flat values map (see `rowValues`), then add the values
  // prerequisite tests provide. Those fields have no column, so they never
  // clash with one.
  const values = rowValues(set, row, runId, opts.pass, ownCopy || undefined, binding.fieldMappings)
  Object.assign(values, handedOn.values)

  // 8. Materialize this row's file cells into the run worktree.
  // Only pays its cost when the Set actually has file columns AND the
  // resolved row carries file cells — the overwhelmingly common
  // text-only case skips it entirely. A materialization failure
  // (missing bytes, checksum mismatch, store error) surfaces as a
  // structured error so the Playwright trace names the test + reason
  // rather than a bare "file not found" downstream.
  try {
    const files = await materializeRowFileCells({
      runId,
      run,
      set,
      row,
      testCaseId,
    })
    // Files are named the same way as text values: by column, and by each
    // field name the link maps to a file column.
    return files
      ? { kind: 'ok', values, files: withMappedNames(files, binding.fieldMappings) }
      : { kind: 'ok', values }
  } catch (err) {
    return {
      kind: 'error',
      code: 'file-materialization-failed',
      message:
        `Couldn't prepare an uploaded file for "${testName}". ` +
        (err instanceof Error ? err.message : String(err)),
    }
  }
}

/**
 * Materialize the resolved row's file cells into the run worktree and
 * return them as `columnName → FileCellRuntime`. Returns `null`
 * when the Set has no file columns or the row carries no file cells —
 * the caller then omits `files` entirely.
 *
 * Why on-read (not a pre-run pass like the retired legacy materializer):
 * the unified single-use model claims the row ATOMICALLY at
 * `readData`-time (`pickRow`), so the row a run will use isn't known
 * until this resolver runs. Materialization therefore has to happen
 * here, right after row selection, against whatever row was claimed/
 * picked. This is same-layer orchestration (`application/runs/` calling
 * `application/runs/`); it reuses the model-neutral `materializeRowFiles`
 * helper that already downloads-by-sha → writes the worktree → returns
 * the `FileCellRuntime`.
 *
 * Adapts the unified shapes to the helper's legacy-derived contract:
 *   - `row.fileValues` is keyed by columnId with a bare `IFileRef`
 *     value; the helper wants `columnName → IFileCell{ files: [ref] }`.
 *   - unified `set.columns` (file-typed, with stable `id`) become the
 *     `ISharedSetColumnDef[]` the helper maps names→ids against.
 *
 * The materialized refs are snapshotted onto the run
 * (`addFileCellSnapshots`) so a replay reproduces the same bytes even
 * if the Set is later edited. The S3 key `(orgId, setId, columnId, sha)`
 * matches what the shared `uploadFileCell` orchestrator wrote at upload
 * time, so the bytes are found.
 */
export async function materializeRowFileCells(opts: {
  runId: string
  run: { workspaceId: string; variantId: string }
  set: ITestDataSet
  row: ITestDataSetRow
  testCaseId: string
}): Promise<Record<string, FileCellRuntime> | null> {
  const { runId, run, set, row, testCaseId } = opts

  const fileColumns = set.columns.filter((c) => c.type === 'file' && !c.system && c.id)
  const rawFileValues = (row.fileValues ?? {}) as Record<string, IFileRef>
  if (fileColumns.length === 0 || Object.keys(rawFileValues).length === 0) return null

  // Adapt unified shapes → the materializer's contract. fileValues is
  // keyed by columnId with a bare IFileRef; remap to columnName and wrap
  // each ref as the `{ files: [ref] }` IFileCell the helper expects.
  const idToName = new Map<string, string>()
  const columnDefs: ISharedSetColumnDef[] = []
  for (const c of fileColumns) {
    idToName.set(c.id!, c.name)
    columnDefs.push({ id: c.id!, name: c.name, type: 'file' })
  }
  // Null-prototype accumulator — same operator-named-column hardening as
  // the values map above; here the values are objects, so a `__proto__`
  // column WOULD pollute a plain object's prototype.
  const rowFileCells: Record<string, { files: IFileRef[] }> = Object.create(null)
  for (const [columnId, ref] of Object.entries(rawFileValues)) {
    const name = idToName.get(columnId)
    if (!name || !ref) continue
    rowFileCells[name] = { files: [ref] }
  }
  if (Object.keys(rowFileCells).length === 0) return null

  // orgId (workspace → org) + the deterministic run worktree path
  // (slug = org+app ids) — both read-only, fetched only on the file path.
  const { orgId, runDir } = await runWorktreeDir(runId, run)

  const { fileValues, snapshotEntries } = await materializeRowFiles({
    runId,
    orgId,
    runDir,
    setId: set._id,
    testCaseId,
    rowId: row.id,
    rowFileCells,
    columnDefs,
  })

  if (snapshotEntries.length > 0) {
    await runRepo.addFileCellSnapshots(runId, snapshotEntries)
  }

  return Object.keys(fileValues).length > 0 ? fileValues : null
}

/**
 * How many rows the "run against all rows" full-coverage loop should
 * cover for one test. Same resolution chain as
 * `resolveRuntimeData` — run → variant-scoped test case → the one
 * binding → set — but returns the set's row count rather than one row.
 *
 * This is the UNIFIED row count (the bound `TestDataSet`'s rows),
 * deliberately NOT the legacy `getRowCounts` (which reads the retired
 * per-variant `TestData` collection). Sourcing N from the same set that
 * `resolveRuntimeData(rowIndex=i)` reads guarantees every index the loop
 * pins is resolvable.
 *
 * Returns `0` — "the loop adds no extra rows" — for a fixture, a test
 * with no usable binding, or an unloadable/empty set. The loop then adds
 * no iterations and the test runs once via the main pass. What that main
 * pass actually resolves depends on the case and is UNCHANGED by this
 * slice: a fixture resolves `no-test-data` (reads nothing, a true
 * no-op); a non-fixture with no usable binding or a missing/empty set
 * gets the SAME structured `resolveRuntimeData` error it would in any
 * mode — All-rows neither rescues nor worsens it. So "safe no-op" holds
 * for fixtures and genuinely no-data tests; a misconfigured test still
 * surfaces its normal error.
 */
/** Shared resolution for the multi-row loop: run → test case (variant-
 * tenancy + fixture gate) → binding → set → rows. Returns `null` when there
 * is no usable set (no run, cross-variant/fixture test, no binding, missing
 * set). `resolveRowCount` and `resolveRowLabels` both go through this so the
 * tenancy/binding logic lives in exactly one place. */
async function resolveRunSetRows(runId: string, testCaseId: string): Promise<ITestDataSetRow[] | null> {
  const run = await runRepo.findById(runId)
  if (!run) return null
  const testCase = await testCaseRepo.findById(testCaseId)
  // Same tenancy seam as resolveRuntimeData: a run only covers its own
  // variant's tests, in its own workspace. A fixture carries no Test Data.
  if (!testCase || testCase.variantId !== run.variantId || testCase.workspaceId !== run.workspaceId || testCase.type === 'fixture') {
    return null
  }
  // A test with no Set of its own (see `needsOwnSet`) has no rows to loop
  // over, even with a binding left from before.
  if (!needsOwnSet(testCase.plannedDataFields)) return null
  const bound = await resolveBinding(run.workspaceId, testCaseId)
  if (!bound.ok) return null
  const set = await findSetById(run.workspaceId, bound.binding.setId!)
  return set?.rows ?? null
}

export async function resolveRowCount(runId: string, testCaseId: string): Promise<number> {
  return (await resolveRunSetRows(runId, testCaseId))?.length ?? 0
}

/** Per-row input-variation class labels, indexed by row position
 * (`label` or `undefined` for a non-variation row). The multi-row runner
 * uses these to tag each All-rows iteration's result with its class name
 * (`[shipping: express]`) instead of an opaque `[row N]`. Same resolution as
 * `resolveRowCount`; empty array when there is no usable set. */
export async function resolveRowLabels(runId: string, testCaseId: string): Promise<(string | undefined)[]> {
  const rows = await resolveRunSetRows(runId, testCaseId)
  return rows?.map((r) => r.label) ?? []
}
