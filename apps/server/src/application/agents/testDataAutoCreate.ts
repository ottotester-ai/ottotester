/**
 * Test Data auto-create + regeneration-diff hook.
 *
 * Two related responsibilities, both invoked by the generator agent
 * right after a successful script emission:
 *
 *   1. **First-time auto-create.** When a freshly-generated script's
 *      test has data of its own and no DataBinding (and no
 *      operator-deleted marker on the TestScript), provision a
 *      TestDataSet named after the test and a DataBinding wiring the
 *      two. Seed the Set with ONE row carrying realistic best-guess
 *      values per field (by design — names like "John Doe", cities like
 *      "Seattle", zips like "98101", NOT sentinel placeholders).
 *
 *   2. **Regeneration diff.** When the script already has a binding,
 *      compare the regenerated field shape against the binding's
 *      `fieldMappings` keys. If the shapes diverge, stamp the
 *      structured diff onto the binding's `pendingDiff` field so the
 *      pending-changes view inside Test Data picks it up and the
 *      Tests-page banner surfaces a pointer.
 *
 * ── Idempotency ─────────────────────────────────────────────────────
 *
 * - Re-running on a script with an existing binding AND no field-
 *   shape change is a NO-OP: the binding stays as-is and `pendingDiff`
 *   is cleared to null if it had a stale value.
 * - Re-running on a script with no binding AND a deleted marker is a
 *   NO-OP: respects the operator's delete intent (per locked decision).
 *
 * ── Which values are a test's data ─────────────────────────────────
 *
 * Its planned fields that need a column (`needsOwnColumn`), those found
 * while it was written or healed included, and nothing else. Both the
 * values the test types in AND the values it checks become columns in
 * ONE flat set. A test that plans none has no data: it gets no Set and
 * no link, and a link it already has stays as it is.
 *
 * Nothing here reads the script. A value still written out in it is one
 * it doesn't read from its data, so a column made for that value would
 * hold something no edit reaches.
 *
 * ── Best-guess row data ────────────────────────────────────────────
 *
 * The convention table behind `pickRealisticValue` (in the testDataSets
 * domain, shared with the form-schema importer) maps common
 * field-name patterns to realistic values. The match is substring-
 * insensitive; the first matching hint wins. The planned value comes
 * first, since it is grounded in exploring the app; the hint table is
 * for a field planned without one, and the field name itself is last.
 *
 * ── Failure mode ───────────────────────────────────────────────────
 *
 * Best-effort: a failure here MUST NOT roll back the spec emission.
 * The generator already wrote a successful script; this hook is
 * post-success scaffolding. Errors are logged and swallowed at the
 * outer call site.
 *
 * ── Layering ───────────────────────────────────────────────────────
 *
 * Application-layer: orchestrates two domain modules (testDataSets
 * + dataBindings) plus reads the testScripts repository for the
 * deleted-marker check. The hook is a SEAM between the generator
 * agent and the test-data subsystem — neither domain module should
 * know about the generator's flow.
 */

import {
  createTestDataSet,
  addColumn,
  appendRowsBulk,
  findById as findTestDataSetById,
  resolveColumnId,
  setFileCell,
  type ITestDataSet,
  type ITestDataSetColumn,
  type TestDataSetColumnType,
  type BulkRowInput,
} from '@server/domain/testDataSets/index.js'
import {
  createBinding,
  findByTestCaseId,
  updateBinding,
  setPendingDiff,
  computeBindingDiff,
} from '@server/domain/dataBindings/index.js'
import { discardFilesIfSetDeleted, pickRealisticValue, uploadFileCell } from '@server/domain/testDataSets/index.js'
import { getWorkspaceByIdActive } from '@server/domain/workspaces/index.js'
import * as testScriptRepo from '@server/domain/testScripts/scriptRepository.js'
import {
  isValidDataFieldKey,
  needsOwnColumn,
  PLANNED_DATA_CLASS_ORIGINS,
  type IPlannedDataField,
  type IPlannedDataClass,
} from '@server/db/models/plannedDataField.js'
import { generateSampleFile } from '@server/application/mcp/tools/sampleFile.js'
import type { VirusScanner } from '@server/infrastructure/virusScanning/index.js'
import { countSaid, logRunLine, type RunLog, type RunLogParts } from '@server/application/pipeline/runLogLines.js'

/** The creator stamp on a Set OttoTester made for a test. The generator
 * passes it as `createdBy` for every auto-created Set; a Set a person made,
 * by hand or from a spreadsheet file, carries their user id instead. Shared
 * with the generator so the stamp it writes and the check below can't drift
 * apart: if they did, every Set would read as a person's and variations
 * would stop without an error. */
export const SYSTEM_SET_CREATOR = 'system'

/** Whether OttoTester may add rows it generated (input variations) to this
 * Set. Only a Set OttoTester made qualifies. A person's Set keeps exactly
 * the rows they put in: other tests may read it under All rows, and a row
 * added for one test would run in all of them. This is the one check for
 * that rule; a new path that writes generated rows into an existing Set
 * calls it rather than writing its own. The columns OttoTester adds to a
 * test's own Set without asking (`addMissingColumns` with no Please
 * confirm) follow it too. */
export function acceptsGeneratedRows(set: { createdBy?: string | null }): boolean {
  return set.createdBy === SYSTEM_SET_CREATOR
}

/** Output shape — surfaced for tests + logging at the call site. */
export type AutoCreateOutcome =
  | { kind: 'skipped'; reason: 'no-fields' | 'operator-deleted' }
  | { kind: 'created'; setId: string; bindingId: string; columns: string[] }
  | { kind: 'no-changes' /* re-gen with no diff — pendingDiff cleared */ }
  | { kind: 'diff-stamped'; bindingId: string; entryCount: number; blocking: number }
  /** The test was linked to the Test Data Set the tester picked, each field
   * mapped to its column; `added` names the columns added to that Set. */
  | { kind: 'linked-picked'; setId: string; bindingId: string; added: string[] }
  /** The planner named a data field with a key that is
   * not usable (a `field_N` placeholder, or otherwise not
   * identifier-safe). We FAIL LOUD rather than silently inventing a
   * `field_1` column: the operator sees a plain-language diagnostic and
   * can re-plan. Surfaced as an outcome (logged at the call site), NOT a
   * thrown error — this hook stays best-effort and never rolls back the
   * already-emitted spec. */
  | { kind: 'failed'; reason: 'unnameable-field'; detail: string }

/** Public input shape — the generator agent gathers and passes. */
export interface AutoCreateInput {
  workspaceId: string
  scriptId: string
  /** Stable identity of the test. The binding is keyed
   * on this, NOT the content-hash `scriptId` — so regeneration (which
   * changes `scriptId`) reuses the one binding + Set rather than
   * spawning duplicates. */
  testCaseId: string
  /** Display name for the new TestDataSet when auto-creating. Pass
   * the test case name, NOT the script's file path — names read more
   * naturally in the catalog. */
  testCaseName: string
  /** The test's data fields: the planned ones and those found while it
   * was written or healed. The only source of the Set's columns and seed
   * values: the column name is each entry's `key` and the seed is its
   * `value` (falling back to the realistic-value hint table when the
   * planner gave no value). Absent or empty means the test has no data. */
  plannedDataFields?: IPlannedDataField[]
  /** Creator stamp for the new Set. */
  createdBy: string
  /** The Test Data Set the tester picked that this test reads, loaded and
   * checked against the variant by the generator. When present and the
   * test has no link yet, the test is linked to it instead of getting a
   * new Set. */
  chosenSet?: ITestDataSet
  /** Owning variant + app — stamped on the new Set so the
   * catalog can filter to "this app's / variant's data". Optional so
   * older call sites still compile; the generator always passes them. */
  variantId?: string
  applicationId?: string
  /** Optional logger. Defaults to a no-op so unit-tested call sites
   * don't need to pass one. */
  log?: RunLog
  /** The stage the test is in, for its lines: writing, by default, or a
   * repair. */
  stage?: 'write' | 'repair'
}

/** Hard cap on total rows one provision seeds into a Set — the
 * backstop above the per-field class cap, so a wide form (many fields ×
 * many classes) can't blow up a Set or a subsequent All-rows run.
 * Env-overridable via `MAX_TEST_DATA_ROWS_PER_SET`; built-in 50. Read per
 * call (not module-const) so tests can pin it. */
export function maxTestDataRowsPerSet(): number {
  const raw = process.env.MAX_TEST_DATA_ROWS_PER_SET?.trim()
  const n = raw ? Number(raw) : NaN
  return Number.isInteger(n) && n >= 1 ? n : 50
}

/** Build the ordered rows to seed for a test's input variations:
 * a baseline row (each field's primary value) followed by one one-variable-
 * at-a-time row per class — each varies ONLY its own field and holds every
 * other at baseline.
 *
 * The baseline row carries NO `variationKey` — it isn't a variation, it's the
 * primary row (byte-identical to the older single seed when no field has
 * classes). Only class rows get a `variationKey`; the append-only regen path
 * keys on that, so the baseline is never re-appended (a keyless row is skipped
 * by the caller's `r.variationKey && …` filter). This is also why the
 * no-classes / toggle-off path stays clean: a single plain row, no key.
 *
 * Class rows are ordered by origin trust (dom-constraint → refdoc → probed
 * → heuristic), then field order, then the planner's emitted class order, so
 * a downstream row cap drops the weakest first. A class whose value equals
 * the baseline is dropped (the baseline row already covers it). Reuses
 * `pickRealisticValue` for baseline values — no parallel value logic. Pure;
 * applies NO cap itself (the caller filters/caps per branch). */
export function buildInputVariationRows(
  flatFields: Array<{ name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean }>,
  classesByField: Map<string, IPlannedDataClass[]>,
): BulkRowInput[] {
  // Baseline values — identical rule to the older single seed row: skip
  // file columns (their cells are seeded separately), realistic value else.
  const baselineValues: Record<string, string> = {}
  for (const f of flatFields) {
    if (f.kind === 'file') continue
    baselineValues[f.name] = pickRealisticValue(f.name, f.value)
  }
  const rows: BulkRowInput[] = [{ values: { ...baselineValues }, consumed: false }]

  interface Candidate { originRank: number; fieldIndex: number; classIndex: number; row: BulkRowInput }
  const candidates: Candidate[] = []
  flatFields.forEach((f, fieldIndex) => {
    if (f.kind === 'file') return
    const classes = classesByField.get(f.name)
    if (!classes) return
    classes.forEach((c, classIndex) => {
      // The baseline row already covers a class equal to the primary value.
      if (c.value === baselineValues[f.name]) return
      const rank = PLANNED_DATA_CLASS_ORIGINS.indexOf(c.origin)
      const row: BulkRowInput = {
        values: { ...baselineValues, [f.name]: c.value },
        // Opaque, equality-only identity; NEVER the editable label.
        variationKey: `${f.name}::${c.key}`,
        label: c.label,
        consumed: false,
      }
      // Only stamp `needsReview` when true — a high-confidence row stays
      // clean (absent, not `false`), matching the additive-optional reads.
      if (c.confidence === 'low') row.needsReview = true
      candidates.push({
        originRank: rank < 0 ? PLANNED_DATA_CLASS_ORIGINS.length : rank,
        fieldIndex,
        classIndex,
        row,
      })
    })
  })
  candidates.sort(
    (a, b) => a.originRank - b.originRank || a.fieldIndex - b.fieldIndex || a.classIndex - b.classIndex,
  )
  for (const cand of candidates) rows.push(cand.row)
  return rows
}

/** Flatten the test's planned fields into ONE undifferentiated column
 * set — the values the test types in AND the values it checks, as plain
 * columns with NO role tagging (the generated spec encodes what's typed
 * vs checked, not the data model).
 *
 * Collision rule: two fields with the SAME name and the
 * SAME value collapse to one shared column (the common case — a fill
 * and an assertion on the same field). Same name with a DIFFERENT
 * value is genuinely distinct data sharing a label; we keep both under
 * a deterministic suffix (`<name>_2`, `_3`, …) rather than silently
 * dropping one or letting a Mongo dup-key swallow it.
 *
 * Order is preserved (fills first, then checked) so the column layout
 * is deterministic for a given script. */
export function toFlatColumns(
  fields: Array<{ name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean }>,
): Array<{ name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean }> {
  const byName = new Map<string, string>()
  const out: Array<{ name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean }> = []
  for (const f of fields) {
    const base = f.name
    const existing = byName.get(base)
    if (existing === undefined) {
      byName.set(base, f.value)
      // Only carry `kind` when it's a file field — text columns stay a
      // clean { name, value } (no metadata leak). Also
      // carry `freshPerRun` when set so the created column inherits it.
      const col: { name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean } = { name: base, value: f.value }
      if (f.kind === 'file') col.kind = 'file'
      if (f.freshPerRun) col.freshPerRun = true
      out.push(col)
      continue
    }
    if (existing === f.value) {
      // Same name + same value → one shared column (the create-then-verify
      // reuse case). A `file` field must never be silently downgraded to
      // text on collapse: file wins — its column
      // type is load-bearing. A fresh occurrence also wins —
      // if any occurrence collapsing here is create-fresh, the shared
      // column is fresh (the fill was already the only source that could
      // set it; the dispatcher dropped it from any assertion).
      const kept = out.find((o) => o.name === base)
      if (kept) {
        if (f.kind === 'file') kept.kind = 'file'
        if (f.freshPerRun) kept.freshPerRun = true
      }
      continue
    }
    // Same name, different value → distinct data under a suffix.
    let n = 2
    while (byName.has(`${base}_${n}`)) n++
    const suffixed = `${base}_${n}`
    byName.set(suffixed, f.value)
    const col: { name: string; value: string; kind?: 'text' | 'file'; freshPerRun?: boolean } = { name: suffixed, value: f.value }
    if (f.kind === 'file') col.kind = 'file'
    if (f.freshPerRun) col.freshPerRun = true
    out.push(col)
  }
  return out
}

/** Inflect a column type from a field's name/value combo. Same
 * conservative heuristics the matrix editor's first-row inference
 * would apply: numeric strings → number, ISO dates → date, else
 * string. v1 only emits string|number|date columns from auto-create
 * (file + boolean require operator intent to be useful). Exported so
 * writing a test gives an exploration value the same shape the column will
 * have before the column exists. */
export function inferColumnType(name: string, value: string): TestDataSetColumnType {
  const lower = name.toLowerCase()
  if (lower.includes('date') || lower.includes('birth') || lower.includes('dob')) {
    return 'date'
  }
  if (/^\d+(\.\d+)?$/.test(value.trim())) return 'number'
  return 'string'
}

/** Trusted clean scanner for provision-time seed bytes.
 *
 * The seed file comes from `generateSampleFile` — canonical, tiny,
 * fully-controlled bytes WE author, never operator input — so running
 * the upload stack's mandatory virus scan over it is pure ceremony,
 * and we don't want provisioning to fail just because clamd happens to
 * be unreachable at that moment. The `provider` it stamps onto the
 * FileRef keeps the audit honest: an investigator can see this cell's
 * bytes were seeded by the system, not scanned by a real engine.
 *
 * This is the ONLY sanctioned bypass of the scan gate — it is safe
 * precisely because the bytes never leave our control. Never widen it
 * to operator-supplied content. */
const SEED_FILE_SCANNER: VirusScanner = {
  provider: 'ottotester-seed',
  async scan() {
    return { kind: 'clean' }
  },
  async healthCheck() {
    return { reachable: true, provider: 'ottotester-seed', version: 'seed (trusted synthetic bytes)' }
  },
}

/** Seed each file column's cell on the freshly-created seed row with a
 * small valid sample file, so a just-generated upload test
 * passes on its FIRST run instead of failing on an empty cell. Reuses
 * the same `generateSampleFile` the agent's `make_sample_file` tool
 * uses, and the standard `uploadFileCell` pipeline (so the bytes land
 * in the file store AND a real FileRef persists on the cell — exactly
 * the shape the runtime resolver materializes at read time).
 *
 * Best-effort: a failure to seed one cell logs and moves on. A missing
 * seed file degrades to the older behavior (the operator uploads
 * the file themselves) — it never rolls back provisioning. Default
 * type is `png`: a generic image satisfies the common "upload a file"
 * control, passes the upload stack's magic-byte + MIME gates, and the
 * operator swaps in a domain-specific file when the test needs one. */
async function seedFileCells(params: {
  workspaceId: string
  setId: string
  rowId: string
  fileColumnNames: string[]
  actorUserId: string
  log: RunLog
}): Promise<void> {
  // orgId scopes the file store key + the per-org dedup. One lookup
  // for the whole row — every column shares the same owning org.
  const workspace = await getWorkspaceByIdActive(params.workspaceId)
  if (!workspace) {
    params.log('debug', `Skipping file-cell seed for set ${params.setId}: workspace not found`)
    return
  }
  for (const columnName of params.fileColumnNames) {
    try {
      const resolved = await resolveColumnId(params.workspaceId, params.setId, columnName)
      if (!resolved) {
        params.log('debug', `File-cell seed skipped: column "${columnName}" not found in set ${params.setId}`)
        continue
      }
      const sample = await generateSampleFile('png')
      const uploaded = await uploadFileCell(
        {
          orgId: workspace.orgId,
          setId: params.setId,
          columnId: resolved.id,
          originalName: `sample.${sample.ext}`,
          uploadedMime: sample.mimeType,
          buffer: sample.buffer,
        },
        { scanner: SEED_FILE_SCANNER },
      )
      if (uploaded.kind !== 'ok') {
        // Both non-ok variants carry an operator-readable `detail`; only
        // `rejected` carries the gate `stage`. Log the variant + stage so
        // an operator can tell a scanner outage (transient — retry later)
        // from a content rejection (the sample itself was refused).
        const stage = uploaded.kind === 'rejected' ? ` (${uploaded.stage})` : ''
        params.log('debug', `File-cell seed could not upload for column "${columnName}" in set ${params.setId} — ${uploaded.kind}${stage}: ${uploaded.detail}`)
        continue
      }
      const written = await setFileCell(
        params.workspaceId,
        params.setId,
        params.rowId,
        columnName,
        uploaded.ref,
        params.actorUserId,
        { fileGeneration: uploaded.fileGeneration },
      )
      if (!written.ok) {
        // The set may have been deleted while the sample was uploading.
        if (written.reason === 'not-found') {
          await discardFilesIfSetDeleted(params.workspaceId, workspace.orgId, params.setId)
        }
        params.log('debug', `File-cell seed write failed for column "${columnName}" in set ${params.setId}`, String(written.reason))
        continue
      }
      params.log('debug', `Seeded a sample file into column "${columnName}" of set ${params.setId}`)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      params.log('debug', `File-cell seed failed for column "${columnName}" in set ${params.setId}`, String(message))
    }
  }
}

/** One planned field as provisioning maps it: the name the script reads
 * (`data.<name>`), the column it reads, the value to give a new column,
 * and its kind. */
export interface FieldForColumn {
  name: string
  column: string
  value: string
  kind?: 'text' | 'file'
  /** The new column gets a new value each run. */
  freshPerRun?: boolean
}

/**
 * Give each field a column on `set` and say which column it reads.
 *
 * A field the link already maps keeps its column: the link decides once it
 * exists, so a tester's mapping change or a column rename isn't undone. A
 * field whose column the Set has is mapped to it. Any other field gets a new
 * column with its value as the column's default, so every row, existing and
 * future, reads that value, and no row is changed. `needsReview` marks the
 * new column "Please confirm" for the tester.
 *
 * The one way provisioning adds a column to a Set a test already reads.
 * Returns the mapping for every field it handled and the columns it added.
 */
export async function addMissingColumns(opts: {
  workspaceId: string
  set: Pick<ITestDataSet, '_id' | 'columns'>
  fields: readonly FieldForColumn[]
  mapped: Readonly<Record<string, string>>
  needsReview: boolean
  actorUserId?: string
  log: RunLog
  /** The test and its stage, for a line about a column it can't have. */
  test?: string
  stage?: 'write' | 'repair'
}): Promise<{ mappings: Record<string, string>; added: string[] }> {
  const mappings: Record<string, string> = {}
  const added: string[] = []
  const names = new Set(opts.set.columns.map((c) => c.name))
  for (const f of opts.fields) {
    const already = opts.mapped[f.name]
    if (already) {
      mappings[f.name] = already
      continue
    }
    if (names.has(f.column)) {
      mappings[f.name] = f.column
      continue
    }
    // A file column added here would have no file in any row, so the run
    // would have nothing to upload. The generator blocks such a test before
    // exploring; this keeps the column out if one gets here anyway.
    if (f.kind === 'file') {
      logRunLine(opts.log, 'warn', { stage: opts.stage ?? 'write', result: 'error', ...(opts.test ? { test: opts.test } : {}), said: [`its Test Data Set has no file column "${f.column}"`, 'add one with a file in each row'] })
      continue
    }
    const result = await addColumn(
      opts.workspaceId,
      opts.set._id,
      {
        name: f.column,
        type: inferColumnType(f.column, f.value),
        default: f.value,
        needsReview: opts.needsReview,
        ...(f.freshPerRun ? { freshPerRun: true } : {}),
      },
      opts.actorUserId,
    )
    if (result.ok || result.reason === 'duplicate') {
      mappings[f.name] = f.column
      names.add(f.column)
      if (result.ok) added.push(f.column)
    } else {
      opts.log('debug', `Couldn't add the column ${JSON.stringify(f.column)} to the Test Data Set`, String(result.reason))
    }
  }
  return { mappings, added }
}

/** The fields a test reading a picked Set needs columns for: each typed-in
 * or checked field with its own column (not one a prerequisite test
 * provides), reading its planned `column`, else its key. A new column's
 * value is the planned value, else the realistic-value hint. */
function fieldsForPickedSet(planned: readonly IPlannedDataField[]): FieldForColumn[] {
  return planned.filter(needsOwnColumn).map((f) => ({
    name: f.key,
    column: f.column?.trim() || f.key,
    value: f.kind === 'file' ? '' : pickRealisticValue(f.key, f.value),
    ...(f.kind === 'file' ? { kind: 'file' as const } : {}),
  }))
}

/** The run-log lines naming the Set a test reads and each field's column,
 * a column just added marked so. No values. */
/** What a test linked to a picked Set says: the Set, how many of its
 * fields read its columns, and the columns added to it. */
function pickedSetSaid(setName: string, mappings: Record<string, string>, added: readonly string[]): string[] {
  return [
    `reads the Test Data Set "${setName}", with ${countSaid(Object.keys(mappings).length, 'field')} mapped to its columns`,
    ...(added.length > 0 ? [`added ${countSaid(added.length, 'column')}: ${added.join(', ')}`, 'please confirm them'] : []),
  ]
}

function pickedSetLog(testName: string, setName: string, mappings: Record<string, string>, added: readonly string[]): string {
  const lines = Object.entries(mappings).map(
    ([field, column]) => `  ${field} → ${column}${added.includes(column) ? ' (added, please confirm)' : ''}`,
  )
  return [`${testName} reads Test Data Set "${setName}"`, ...lines].join('\n')
}

/**
 * Main entry. Idempotent + best-effort. Returns an outcome the caller
 * (the generator) logs at info/debug. NEVER throws — any unexpected
 * error is swallowed into a 'skipped' outcome with an error log so
 * the generator's success path stays clean.
 */
export async function autoCreateOrDiffTestData(
  input: AutoCreateInput,
): Promise<AutoCreateOutcome> {
  const log: RunLog = input.log ?? (() => undefined)
  // A line a tester reads about this test, in the stage it's in.
  const say = (level: 'info' | 'warn', result: RunLogParts['result'], said: string[]): void =>
    logRunLine(log, level, { stage: input.stage ?? 'write', result, test: input.testCaseName, said })

  try {
    // The fields that get a column. One whose value a prerequisite test
    // provides (`from`), or that this test hands on itself (`handOn`), gets
    // none: a value typed there would be ignored (ADR 0041). The run serves
    // those values without a Set.
    const planned = (input.plannedDataFields ?? []).filter(needsOwnColumn)
    // Hard-fail LOUD on an unnameable key — never silently mint a
    // `field_N` column. The hook stays best-effort (we return an
    // outcome, we don't throw, so the emitted spec is untouched), but
    // the operator gets a plain-language diagnostic instead of a
    // mystery column.
    const bad = planned.find((f) => !isValidDataFieldKey(f.key))
    if (bad) {
      const detail =
        `The planner named a data field "${bad.key}", which isn't a usable name. ` +
        `Every data field needs a meaningful name (like "organizationName") — re-plan this test so each one is named.`
      log('debug', `Test Data auto-create failed for script ${input.scriptId}: an unnameable data field`)
      say('warn', 'error', ["the planner named a data field that isn't a usable name", 're-plan this test so each data field has a meaningful name'])
      return { kind: 'failed', reason: 'unnameable-field', detail }
    }
    // key → column name; planner value → seed (the hint table fills a
    // realistic default when the planner gave no value). Carries the
    // create-fresh flag alongside name/value/kind so it can reach the
    // created column. The dispatcher already gated it to `fill` fields.
    const flatFields = toFlatColumns(
      planned.map((f) => ({ name: f.key, value: f.value ?? '', kind: f.kind, freshPerRun: f.freshPerRun })),
    )
    const fieldNames = flatFields.map((f) => f.name)

    // VALID input classes to expand into extra rows, keyed by
    // field/column name. Only fill, non-file, non-freshPerRun fields carry
    // them (a freshPerRun value is regenerated each run, so it can't also be
    // a fixed class representative). Empty when the run didn't ask for input
    // variations (planner emitted no classes) — provisioning then seeds the
    // single baseline row exactly as before.
    const classesByField = new Map<string, IPlannedDataClass[]>()
    for (const f of planned) {
      if (
        f.source === 'fill' &&
        f.kind !== 'file' &&
        !f.freshPerRun &&
        Array.isArray(f.classes) &&
        f.classes.length > 0
      ) {
        classesByField.set(f.key, f.classes)
      }
    }

    // Keyed on the stable testCaseId — a regeneration
    // (new content-hash scriptId) still finds the one binding for this
    // test rather than spawning a duplicate.
    const existing = await findByTestCaseId(input.workspaceId, input.testCaseId)
    // The binding follows the test across regen: refresh its
    // `scriptId` to the current script when the hash changed, so the
    // binding tracks the live script rather than a stale one.
    if (existing && existing.scriptId !== input.scriptId) {
      await updateBinding(input.workspaceId, existing._id, { scriptId: input.scriptId })
    }

    // ── A test with no data of its own ─────────────────────────
    // No Set and no link. A link it has is kept, its Set and mapping
    // untouched: the script may read the Set's columns, since a value it
    // typed that the Set holds reads its column (`parameterizeTypedValues`).
    // A field-change report on it goes: with no planned field there is
    // nothing to compare.
    if (flatFields.length === 0) {
      if (!existing) return { kind: 'skipped', reason: 'no-fields' }
      if (existing.pendingDiff) await setPendingDiff(input.workspaceId, existing._id, null)
      return { kind: 'no-changes' }
    }

    // ── Branch A: regeneration with existing binding ───────────
    if (existing) {
      // Derive the previous shape from the binding's mapping keys.
      //
      // KNOWN LIMITATION: this is a proxy, not the ground truth. A
      // previous script may have had fields the operator deliberately
      // left UNMAPPED (warning-add carried through prior regenerations
      // without resolution); those fields are absent from
      // `fieldMappings` and so a regeneration that drops them won't
      // surface an `informational` cleanup entry. Conversely, a
      // previously-unmapped field that's also in the new script
      // surfaces as an `add` warning every regeneration until the
      // operator either maps it or accepts a noisy banner.
      //
      // Why we ship with the proxy: persisting the previous script's
      // field SHAPE per binding would either (a) store every
      // regeneration's field-name array (cheap; but a new persisted
      // surface to maintain), or (b) re-extract from the prior
      // TestScript row BEFORE it's overwritten (free; but tightly
      // couples the order generator-success → script-persist →
      // auto-create-hook). v1 trades a small noise rate on
      // never-mapped fields against a clean implementation that
      // composes with existing primitives. A follow-up issue can
      // pick whichever shape lands cleanly when the operator
      // experience signal arrives.
      let previousFieldNames = Object.keys(existing.fieldMappings)
      // Need the bound Set's columns to detect blocking diffs.
      let set = existing.setId
        ? await findTestDataSetById(input.workspaceId, existing.setId)
        : null
      let fieldMappings = existing.fieldMappings

      // A test reading the Set the tester picked: a field the link doesn't
      // map yet gets its column, added if the Set lacks it and marked
      // Please confirm. The link's existing mapping is kept as it is.
      if (set && input.chosenSet && set._id === input.chosenSet._id) {
        const { mappings, added } = await addMissingColumns({
          test: input.testCaseName, stage: input.stage,
          workspaceId: input.workspaceId,
          set,
          fields: fieldsForPickedSet(planned),
          mapped: existing.fieldMappings,
          needsReview: true,
          log,
        })
        const merged = { ...existing.fieldMappings, ...mappings }
        if (Object.keys(merged).length !== Object.keys(existing.fieldMappings).length) {
          await updateBinding(input.workspaceId, existing._id, { fieldMappings: merged })
          // The new fields are mapped now, so they aren't reported as changes.
          previousFieldNames = Object.keys(merged)
          fieldMappings = merged
          if (added.length > 0) set = await findTestDataSetById(input.workspaceId, set._id)
          log('debug', pickedSetLog(input.testCaseName, set?.name ?? input.chosenSet.name, merged, added))
          say('info', 'done', pickedSetSaid(set?.name ?? input.chosenSet.name, merged, added))
        }
      } else if (set && acceptsGeneratedRows(set)) {
        // The test's own Set, one OttoTester made: a planned field it has no
        // column for, such as a value found while writing the test, gets one
        // now, before the field-change report, so the test reads it on its
        // next run and the report doesn't list it as pending. No Please
        // confirm: OttoTester made this Set and its values. A file field is
        // left to the report: each row needs its own file. A person's Set
        // keeps the report too.
        const { mappings, added } = await addMissingColumns({
          test: input.testCaseName, stage: input.stage,
          workspaceId: input.workspaceId,
          set,
          fields: planned
            .filter((f) => f.kind !== 'file')
            .map((f) => ({
              name: f.key,
              column: f.key,
              value: pickRealisticValue(f.key, f.value),
              ...(f.freshPerRun ? { freshPerRun: true } : {}),
            })),
          mapped: fieldMappings,
          needsReview: false,
          actorUserId: input.createdBy,
          log,
        })
        const merged = { ...fieldMappings, ...mappings }
        if (Object.keys(merged).length !== Object.keys(fieldMappings).length) {
          const updated = await updateBinding(input.workspaceId, existing._id, { fieldMappings: merged })
          if (updated.ok) {
            // The new fields are mapped now, so they aren't reported as changes.
            previousFieldNames = Object.keys(merged)
            fieldMappings = merged
          } else {
            log('debug', `Could not map the new Test Data fields for test "${input.testCaseName}"`, String(updated.reason))
          }
          if (added.length > 0) {
            set = (await findTestDataSetById(input.workspaceId, set._id)) ?? set
            say('info', 'done', [`added ${countSaid(added.length, 'column')} to its Test Data Set: ${added.join(', ')}`, 'please confirm them'])
          }
        }
      }
      const columns = set?.columns ?? []

      // Append-only input-variation rows on regeneration. Add rows
      // for classes NOT already present (matched by variationKey); NEVER
      // modify or delete an existing row, so an operator-renamed label, an
      // edited value, and a cleared "Please confirm" badge all survive, and
      // a class the planner no longer emits keeps its row until the operator
      // deletes it. Runs independently of the column diff below (classes add
      // ROWS, not columns). Best-effort; skipped when the Set is orphaned/
      // absent or the run carried no classes.
      //
      // Skipped too when a person made the Set: it gets no generated rows.
      // Only the rows are skipped. The link refresh above and the field-change
      // report below still run, so the tester still hears about new fields.
      if (set && classesByField.size > 0 && !acceptsGeneratedRows(set)) {
        say('info', 'skipped', [`no input variation rows were added: it reads the Test Data Set "${set.name}", which a person made`, 'OttoTester adds variation rows only to Sets it made itself'])
        log(
          'debug',
          `Input variations skipped for test "${input.testCaseName}".`,
        )
      } else if (set && classesByField.size > 0) {
        const ordered = buildInputVariationRows(flatFields, classesByField)
        const existingKeys = new Set(
          (set.rows ?? [])
            .map((r) => r.variationKey)
            .filter((k): k is string => typeof k === 'string' && k.length > 0),
        )
        const fresh = ordered.filter((r) => r.variationKey && !existingKeys.has(r.variationKey))
        const budget = maxTestDataRowsPerSet() - (set.rows?.length ?? 0)
        const toAppend = budget > 0 ? fresh.slice(0, budget) : []
        if (toAppend.length > 0) {
          const appendRes = await appendRowsBulk(input.workspaceId, set._id, toAppend, input.createdBy)
          if (appendRes.ok) {
            log('debug', `Input variations: appended ${toAppend.length} new class row(s) on regeneration for set ${set._id}`)
            const fileColumnNames = flatFields.filter((f) => f.kind === 'file').map((f) => f.name)
            for (const rowId of fileColumnNames.length > 0 ? appendRes.rowIds : []) {
              await seedFileCells({
                workspaceId: input.workspaceId,
                setId: set._id,
                rowId,
                fileColumnNames,
                actorUserId: input.createdBy,
                log,
              })
            }
          } else {
            log('debug', `Input variations: append failed on regeneration for set ${set._id}`, String(appendRes.reason))
          }
        }
        const droppedA = fresh.length - toAppend.length
        if (droppedA > 0) {
          log('debug', `Input variations: row cap ${maxTestDataRowsPerSet()} reached on regeneration; ${droppedA} new class row(s) not appended to set ${set._id}`)
        }
      }

      const diff = computeBindingDiff({
        scriptId: input.scriptId,
        previousFieldNames,
        nextFieldNames: fieldNames,
        fieldMappings,
        columns,
      })
      // Stamp (or clear) the diff. `null` clears any stale prior diff.
      await setPendingDiff(input.workspaceId, existing._id, diff)
      if (!diff) {
        log('debug', `Regeneration produced no Test Data changes for binding ${existing._id}`)
        return { kind: 'no-changes' }
      }
      const blocking = diff.entries.filter((e) => e.severity === 'blocking').length
      log(
        'debug',
        `Regeneration produced ${diff.entries.length} pending Test Data change(s) ` +
          `(${blocking} blocking) for binding ${existing._id}`,
      )
      return {
        kind: 'diff-stamped',
        bindingId: existing._id,
        entryCount: diff.entries.length,
        blocking,
      }
    }

    // ── Branch B: no binding — check the operator-deleted marker ─
    const script = await testScriptRepo.findOneByIdInWorkspace(
      input.scriptId,
      input.workspaceId,
    )
    if (script?.bindingDeletedAt) {
      log(
        'debug',
        `Skipping auto-create for script ${input.scriptId} — operator previously deleted the binding`,
      )
      return { kind: 'skipped', reason: 'operator-deleted' }
    }

    // ── Branch P: first link to the Set the tester picked ──────
    // No new Set: the test reads the picked one, each field mapped to its
    // column, a missing column added to the Set and marked Please confirm.
    // No rows are added. The link starts reusable, like every new link.
    if (input.chosenSet) {
      const set = input.chosenSet
      const { mappings, added } = await addMissingColumns({
          test: input.testCaseName, stage: input.stage,
        workspaceId: input.workspaceId,
        set,
        fields: fieldsForPickedSet(planned),
        mapped: {},
        needsReview: true,
        log,
      })
      const linked = await createBinding({
        workspaceId: input.workspaceId,
        scriptId: input.scriptId,
        testCaseId: input.testCaseId,
        setId: set._id,
        fieldMappings: mappings,
        consumption: 'reusable',
      })
      if (!linked.ok) {
        log('debug', `Couldn't link "${input.testCaseName}" to the Test Data Set`, String(linked.reason))
        say('warn', 'error', [`couldn't link it to the Test Data Set "${set.name}"`, 'link it by hand on the test'])
        return { kind: 'skipped', reason: 'no-fields' }
      }
      log('debug', pickedSetLog(input.testCaseName, set.name, mappings, added))
      say('info', 'done', pickedSetSaid(set.name, mappings, added))
      return { kind: 'linked-picked', setId: set._id, bindingId: linked.binding._id, added }
    }

    // ── Branch C: first-time auto-create ───────────────────────
    // Build column definitions matching the discovered fields.
    const columns: Array<Omit<ITestDataSetColumn, 'system'>> = flatFields.map((f) => ({
      name: f.name,
      // A planner-marked file field provisions a file-type column;
      // text fields keep the value-shape inference.
      type: f.kind === 'file' ? 'file' : inferColumnType(f.name, f.value),
      sensitive: false,
      // This joins the run-time fresh-value mechanism: a create-fresh
      // planned field lands as a "new value each run" column. Only on this
      // first-time-create branch; regeneration takes the diff branch and
      // never rewrites an existing column's flags (override invariant).
      // Defense-in-depth: a file column is never freshened at runtime (the
      // resolver skips type==='file'), so never mark one fresh even if an
      // upstream hop let the flag through.
      freshPerRun: f.kind === 'file' ? false : (f.freshPerRun ?? false),
    }))
    // Observability: name the columns that came through as
    // "new value each run" so an end-to-end propagation is visible in the
    // run log. A create-flow that logs zero here means a hop dropped the
    // flag between the planner and this branch (a silent no-op otherwise).
    const freshColumnNames = columns.filter((c) => c.freshPerRun).map((c) => c.name)
    if (freshColumnNames.length > 0) {
      log('debug', `Auto-create: ${freshColumnNames.length} column(s) set to new-value-each-run: ${freshColumnNames.join(', ')}`)
    }
    const setName = input.testCaseName?.trim() || 'Test Data'
    const set = await createTestDataSet({
      workspaceId: input.workspaceId,
      name: setName,
      createdBy: input.createdBy,
      variantId: input.variantId,
      applicationId: input.applicationId,
      columns,
    })

    // Seed the baseline row PLUS one row per derived input class
    // (one-variable-at-a-time). `buildInputVariationRows` owns baseline value
    // computation (via `pickRealisticValue`), so there is no parallel seed
    // logic; when the run carried no classes it returns JUST the baseline
    // row — byte-identical to the older single seed. The total-row cap
    // drops the lowest-priority class rows from the tail (deterministic).
    const orderedRows = buildInputVariationRows(flatFields, classesByField)
    const rowCap = maxTestDataRowsPerSet()
    const seededRows = orderedRows.slice(0, rowCap)
    const droppedRows = orderedRows.slice(rowCap)
    if (droppedRows.length > 0) {
      log(
        'debug',
        `Input variations: row cap ${rowCap} reached for set ${set._id}; dropped ${droppedRows.length} lower-priority class row(s): ${droppedRows.map((r) => r.variationKey).join(', ')}`,
      )
    }
    const rowResult = await appendRowsBulk(input.workspaceId, set._id, seededRows, input.createdBy)
    if (!rowResult.ok) {
      log('debug', `Auto-create seed row failed for set ${set._id}`, String(rowResult.reason))
      return { kind: 'skipped', reason: 'no-fields' }
    }

    // Seed each file column's cell on EVERY seeded row (a
    // multi-row Set needs a sample file per row so an upload test passes on
    // each All-rows iteration). Best-effort: failures degrade to "operator
    // uploads it themselves" and never roll back the Set/binding.
    const fileColumnNames = flatFields.filter((f) => f.kind === 'file').map((f) => f.name)
    for (const rowId of fileColumnNames.length > 0 ? rowResult.rowIds : []) {
      await seedFileCells({
        workspaceId: input.workspaceId,
        setId: set._id,
        rowId,
        fileColumnNames,
        actorUserId: input.createdBy,
        log,
      })
    }

    // Create the binding with the auto-mapper (field name == column name).
    const fieldMappings: Record<string, string> = {}
    for (const f of flatFields) fieldMappings[f.name] = f.name
    const bindingResult = await createBinding({
      workspaceId: input.workspaceId,
      scriptId: input.scriptId,
      testCaseId: input.testCaseId,
      setId: set._id,
      fieldMappings,
      consumption: 'reusable',
    })
    if (!bindingResult.ok) {
      // The repository's `duplicate` reason can only fire if a race
      // beat us to creating the binding — extremely unlikely on this
      // post-success path. Surface the same skipped-outcome shape;
      // the Set we created above is harmless and the operator can
      // re-use it if they re-bind later.
      log(
        'debug',
        `Auto-create binding failed for script ${input.scriptId}`,
      String(bindingResult.reason),
      )
      return { kind: 'skipped', reason: 'no-fields' }
    }

    log('debug', `Auto-created Test Data Set ${set._id} + binding for script ${input.scriptId}`)
    say('info', 'done', [`made the Test Data Set "${setName}" for it`])
    return {
      kind: 'created',
      setId: set._id,
      bindingId: bindingResult.binding._id,
      columns: columns.map((c) => c.name),
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    log('debug', `Test Data auto-create/diff failed for script ${input.scriptId}`, String(message))
    return { kind: 'skipped', reason: 'no-fields' }
  }
}
