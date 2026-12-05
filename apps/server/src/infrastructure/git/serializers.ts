/**
 * serializers — Mongo → on-disk transforms for the per-app git repo and
 * the export built from it, and the reader for the test file. The test
 * file is the one format here read back: an export's reader checks it is
 * complete, and an import builds tests from it.
 *
 * Test-script-specific serialization moved to
 * `domain/testScripts/canonicalSerializer.ts`; this file retains
 * the TestCase YAML emitter and the shared `canonicalRelpath` helper
 * (which serves both the YAML and the spec). When TestCase consolidation
 * happens later, `canonicalRelpath` and `serializeTestCase`
 * will move into a `domain/testCases/` module — same shape as the
 * TestScript move.
 *
 * The emitted formats are deliberately small and stable — they're committed
 * verbatim, so subtle shape changes show up as noisy diffs across every
 * subsequent run. Keep additions append-only and newline-stable.
 */
import * as path from 'path'
import { parseDocument as parseYamlDocument, stringify as stringifyYaml } from 'yaml'
import { TestCase, type TestCaseRow } from '@server/db/models/TestCase.js'
import { isSafeRelpath } from '@server/db/models/reservedSpecFile.js'
import { COPY_LEAVES_OUT } from '@server/domain/testCases/copyFields.js'
import { renderAssertion } from '@server/db/models/mcpStep.js'
import type { TypedAssertion } from '@server/db/models/mcpStep.js'
import { testCaseFileBase } from './canonicalNames.js'
import Papa from 'papaparse'
import type { FormFieldIdPattern, ITestDataSet, ITestDataSetColumn, ITestDataSetRowRefusal } from '@server/db/models/TestDataSet.js'
import type { ICredential, ICredentialStep } from '@server/db/models/TestData.js'
import type { ITestSuite } from '@server/domain/testSuites/index.js'
import { fileRefsOf, type IFileRef } from '@server/domain/testDataSets/fileCell.js'
import { buildSetCsv, ROW_ID_COLUMN } from '@server/domain/testDataSets/csvExport.js'
import { loginKeyFor } from '@server/db/normalizeRole.js'

/** The version of the export's file formats: each test's file and
 * `export.json`. Raised when a reader of an older export would need to
 * treat something differently. An export from another version is never
 * refused; the reader keeps fields it doesn't know. */
export const EXPORT_FORMAT_VERSION = 1

/** Read and write dates as YAML timestamps, so a date reads back as a date.
 * The writer quotes any text that would read back as a date. */
const YAML_OPTIONS = { customTags: ['timestamp' as const] }

/** Fields a test's file leaves out, on top of what a copy leaves out:
 * - `workspaceId` names this install's workspace.
 * - `snapshots`: nothing reads them back, and they are large.
 * - The embedding fields: an install makes them again.
 * - `copiedFromTestCaseId` is written as `originId` instead.
 * `_id` is in the copy's list but the file keeps it, as `id`. */
const FILE_LEAVES_OUT = new Set<string>([
  ...COPY_LEAVES_OUT,
  'workspaceId',
  'snapshots',
  'vector', 'embeddingModel', 'embeddingDimensions', 'embeddedAt', 'pendingEmbed',
  'copiedFromTestCaseId',
])

/** The order fields are written in, so a diff shows real changes rather
 * than reordering. A field of the test not named here is still written,
 * after these, in name order: the file carries every field the test model
 * has unless {@link FILE_LEAVES_OUT} names it, so a new field can't be
 * dropped by being forgotten here. Old fields still stored on a row but
 * gone from the model are not written. */
const FIELD_ORDER: readonly string[] = [
  'name', 'suite', 'type', 'intent', 'priority', 'status', 'role', 'stateId', 'rerunPolicy',
  'categories', 'dependencies', 'deletedPrerequisites', 'ownCopies',
  'description', 'workflow', 'mcpSteps', 'cleanupSteps', 'noCleanupReason', 'plannedDataFields',
  'file', 'seedFile',
  'sourceLibraryId', 'sourceLibraryVersion', 'signInHelperFingerprint', 'signInHelperUpgradeAvailable',
  'signInSourceUrl', 'signInMatchedVia', 'signInMatchConfidence', 'signInMatchReason', 'signInResolvedAt',
  'signInEntryUrl', 'signInWalk', 'signInNavigation',
]

/** The fields a test's file holds, in the order they're written. Read
 * from the test model's schema, so it follows the model. */
export function testFileFields(): string[] {
  const modelFields = [...new Set(Object.keys(TestCase.schema.paths).map((p) => p.split('.')[0]))]
  const carried = modelFields.filter((f) => f !== '_id' && !FILE_LEAVES_OUT.has(f))
  const ordered = FIELD_ORDER.filter((f) => carried.includes(f))
  const rest = carried.filter((f) => !ordered.includes(f)).sort()
  return [...ordered, ...rest]
}

/** A test's link to the Test Data Set it reads, as its file holds it: the
 * fields a copy of the link carries. `setId` is null for a link to no Set. */
export interface TestCaseDataLink {
  setId: string | null
  /** Which column each field reads. */
  fieldMappings: Record<string, string>
  /** Per-field overrides. */
  overrides: Record<string, boolean>
  /** How the test uses rows. */
  consumption: 'reusable' | 'single-use'
  archived: boolean
}

/** A stored map, or a plain object, as a plain object in key order. */
function sortedRecord<T>(value: unknown): Record<string, T> {
  const out: Record<string, T> = {}
  if (value instanceof Map) {
    for (const k of [...value.keys()].map(String).sort()) out[k] = value.get(k) as T
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, T>
    for (const k of Object.keys(obj).sort()) out[k] = obj[k]
  }
  return out
}

/** A stored data link row, or a link read from a file, as a file holds it. */
export function dataLinkFromRow(row: Record<string, unknown>): TestCaseDataLink {
  return {
    setId: typeof row.setId === 'string' ? row.setId : null,
    fieldMappings: sortedRecord<string>(row.fieldMappings),
    overrides: sortedRecord<boolean>(row.overrides),
    consumption: row.consumption === 'single-use' ? 'single-use' : 'reusable',
    archived: row.archived === true,
  }
}

/**
 * Write a test's file: every field a copy between variants carries, the
 * full steps, its data link, and two ids. `id` is the test's own id, which
 * other tests' `dependencies` name. `originId` is the original test's id
 * when this one is a copy, and its own id otherwise. `formatVersion` says
 * which format wrote it, so a reader of two versions from history knows
 * which fields each could hold.
 *
 * A planned field's value that exactly equals one of `secrets` (the
 * test's secrets, see `buildTestCaseFiles`) is left out, because the
 * repository holds no secret. The export doesn't put it back.
 *
 * The repository's writers build it through `buildTestCaseFiles` in
 * `appRepo.ts`, which loads the data link, so they all write the same
 * file. {@link parseTestCase} reads it back.
 */
export function serializeTestCase(
  tc: TestCaseRow,
  dataLink: TestCaseDataLink | null = null,
  secrets: ReadonlySet<string> = new Set(),
): string {
  const row = tc as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {
    formatVersion: EXPORT_FORMAT_VERSION,
    id: tc._id,
    originId: tc.copiedFromTestCaseId ?? tc._id,
  }
  for (const field of testFileFields()) {
    if (row[field] !== undefined) out[field] = row[field]
  }
  if (Array.isArray(out.plannedDataFields) && secrets.size > 0) {
    out.plannedDataFields = (out.plannedDataFields as Array<Record<string, unknown>>).map((f) => {
      if (typeof f.value !== 'string' || !secrets.has(f.value)) return f
      const { value: _secret, ...rest } = f
      return rest
    })
  }
  if (dataLink) out.dataLink = dataLink
  // No line folding, so long text stays on one line.
  return stringifyYaml(out, { ...YAML_OPTIONS, lineWidth: 0 })
}

/** A file in an export the reader couldn't read. */
export class TestFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TestFileError'
  }
}

export interface ParsedTestCase {
  /** The test's fields under their stored names, with `_id`, and
   * `copiedFromTestCaseId` when the test is a copy. Fields the file
   * doesn't hold are absent. A field this version doesn't know is kept. */
  testCase: Record<string, unknown> & { _id: string; name: string }
  /** Its data link, or null when it has none. */
  dataLink: TestCaseDataLink | null
  /** The format that wrote it. 0 for a file from before formats had a
   * version, which held only the fields {@link firstFormatPlan} keeps. */
  formatVersion: number
}

/**
 * Read a test's file back. Every field equals the test's own, except the
 * ones the file leaves out. Reads a file from an older export too: one with
 * no `originId` reads as a test that isn't a copy.
 *
 * Throws {@link TestFileError} for a file that isn't YAML, isn't a set of
 * fields, or has no `id` or `name`.
 */
export function parseTestCase(text: string): ParsedTestCase {
  const doc = parseYamlDocument(text, YAML_OPTIONS)
  if (doc.errors.length > 0) throw new TestFileError(`Not a readable test file: ${doc.errors[0].message}`)
  const data: unknown = doc.toJS()
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new TestFileError('Not a readable test file: it holds no fields.')
  }
  const { formatVersion, id, originId, dataLink, ...fields } = data as Record<string, unknown>
  if (typeof id !== 'string' || id === '') throw new TestFileError('This test file has no id.')
  if (typeof fields.name !== 'string') throw new TestFileError(`Test file ${id} has no name.`)
  const testCase: ParsedTestCase['testCase'] = { ...fields, _id: id, name: fields.name }
  if (typeof originId === 'string' && originId !== '' && originId !== id) testCase.copiedFromTestCaseId = originId
  return {
    testCase,
    dataLink: dataLink && typeof dataLink === 'object' ? dataLinkFromRow(dataLink as Record<string, unknown>) : null,
    formatVersion: typeof formatVersion === 'number' ? formatVersion : 0,
  }
}

/** The check fields the first format wrote for each step's checks. */
const FIRST_FORMAT_CHECK_FIELDS = ['kind', 'target', 'value', 'pattern', 'text', 'measure', 'name', 'op', 'against']

/**
 * A test's fields as the first format (version 0) held them, filled in the
 * way it wrote them: it left out an empty description, workflow, suite,
 * role, file, category list or dependency list, and a step's empty checks.
 * Comparing two versions in different formats compares these, so a field
 * the older one couldn't hold doesn't read as a change. Two versions in
 * the same format compare every field.
 *
 * Only one older format exists. When the format changes again, this
 * should become "the fields the older of the two held".
 */
export function firstFormatPlan(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: fields.name,
    type: fields.type ?? 'test',
    intent: fields.intent ?? '',
    priority: fields.priority ?? '',
    status: fields.status ?? '',
  }
  for (const k of ['suite', 'role', 'description', 'workflow', 'file']) {
    if (fields[k]) out[k] = fields[k]
  }
  for (const k of ['categories', 'dependencies']) {
    const list = fields[k]
    if (Array.isArray(list) && list.length > 0) out[k] = list
  }
  const steps = Array.isArray(fields.mcpSteps) ? (fields.mcpSteps as Array<Record<string, unknown>>) : []
  out.mcpSteps = steps.map((step) => ({
    perform: step.perform ?? '',
    expect: (Array.isArray(step.expect) ? (step.expect as Array<Record<string, unknown>>) : []).map((check) => {
      const kept: Record<string, unknown> = {}
      for (const k of FIRST_FORMAT_CHECK_FIELDS) if (check[k] !== undefined) kept[k] = check[k]
      return kept
    }),
  }))
  return out
}

/** What `export.json` says about an export. */
export interface ExportManifest {
  formatVersion: number
  application: { id: string; name: string }
  /** Absent on the application download, which holds every variant.
   * `address` is the variant's saved app address, so an import can move
   * each login's sign-in page to the same page on its target. Absent on an
   * export made before it was written; such a login keeps its page. */
  variant?: { id: string; name: string; address?: string }
  /** When it was made, as an ISO date. */
  exportedAt: string
  /** The OttoTester version that made it. */
  ottotesterVersion: string
  /** Whether it holds secrets: true for Export Tests, which carries Test
   * Data secrets and login passwords; false for the application download,
   * which holds only what the repository and its history hold. Absent on
   * an export made before it was written, which held none. */
  secretsIncluded?: boolean
}

/** Write `export.json`, stamped with this version's format. */
export function serializeExportManifest(manifest: Omit<ExportManifest, 'formatVersion'> & { secretsIncluded: boolean }): string {
  const out: ExportManifest = { formatVersion: EXPORT_FORMAT_VERSION, ...manifest }
  return JSON.stringify(out, null, 2) + '\n'
}

/** Read `export.json` back. Throws {@link TestFileError} when it isn't one. */
export function parseExportManifest(text: string): ExportManifest {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new TestFileError('export.json is not readable.')
  }
  const m = data as Partial<ExportManifest> | null
  const named = (v: unknown): v is { id: string; name: string } =>
    !!v && typeof (v as { id?: unknown }).id === 'string' && typeof (v as { name?: unknown }).name === 'string'
  if (!m || typeof m.formatVersion !== 'number' || !named(m.application)
    || typeof m.exportedAt !== 'string' || typeof m.ottotesterVersion !== 'string'
    || (m.variant !== undefined && !named(m.variant))
    || (m.variant?.address !== undefined && typeof m.variant.address !== 'string')
    || (m.secretsIncluded !== undefined && typeof m.secretsIncluded !== 'boolean')) {
    throw new TestFileError('export.json is missing what the export holds.')
  }
  return m as ExportManifest
}

// ── Test Data Sets ──────────────────────────────────────────────────

/** The CSV rules a Set file uses: row ids first, saved values only, no
 * used-up column. Secret cells follow the caller's choice. */
const SET_CSV_RULES = { fillDefaults: false, includeUsedUp: false, includeRowIds: true } as const

/** A Set's folder name under `tests/_sets/<variantId>/`: its name, readable,
 * then the start of its id, so two Sets with one name don't share it. */
export function setFolderName(set: Pick<ITestDataSet, '_id' | 'name'>): string {
  const base = testCaseFileBase(set.name)
  const named = base && base !== 'unnamed' ? base : 'set'
  return `${named}-${String(set._id).slice(0, 8)}`
}

/** A stored file's name beside its Set: the start of its fingerprint, so
 * two files with one name don't collide, then its own name, made safe. */
export function setFileName(ref: Pick<IFileRef, 'sha256' | 'originalName'>): string {
  const safe = (ref.originalName || 'file').replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_')
  return `files/${ref.sha256.slice(0, 16)}-${safe}`
}

/** One stored file a Set's file cells hold, once however many cells hold
 * it. `path` is relative to the Set's folder. */
export interface SetFile {
  path: string
  columnId: string
  ref: IFileRef
}

/** A Set written out: its CSV, its settings file, and the stored files the
 * settings name. The repository writes the first two only; an export also
 * writes each file's bytes, read from storage, at its `path`. */
export interface SetFiles {
  folder: string
  csv: string
  settings: string
  files: SetFile[]
  /** On a Set made from a form schema, the uploaded schema files as text,
   * at paths relative to the Set's folder. Both the repository and an
   * export write them: they are text the Set already holds. */
  formSchemaFiles: Array<{ path: string; text: string }>
}

/** A Set as `serializeTestDataSet` reads one: the stored document's fields
 * it writes. `fileValues` maps a column id to its cell, as stored. */
export type SetForExport = Pick<ITestDataSet, '_id' | 'name' | 'columns' | 'rows' | 'copiedFromSetId' | 'formSchema' | 'refusedRowsOf'>

/** Where a form's uploaded file goes beside its Set: numbered, so two
 * files with one name, such as two `json_schema.json`, don't collide. */
export function formSchemaFilePath(index: number, name: string): string {
  const safe = (name || 'schema.json').replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_')
  return `form-schema/${index + 1}-${safe}`
}

/** A cell's stored value, whether the row came back with a Map or a plain
 * object. */
function storedFileCell(fileValues: unknown, columnId: string): unknown {
  return fileValues instanceof Map ? fileValues.get(columnId) : (fileValues as Record<string, unknown> | undefined)?.[columnId]
}

/** A row's saved values as a plain object, from a Map or an object. */
function valuesOf(values: unknown): Record<string, string> {
  if (values instanceof Map) return Object.fromEntries(values) as Record<string, string>
  return (values ?? {}) as Record<string, string>
}

/**
 * Write a Set: a CSV that opens in a spreadsheet, and a settings file that
 * holds what a CSV can't. The settings name:
 * - the Set's id and origin id (the Set it was copied from, else its own);
 * - every column as stored, with its type, default, secret flag and
 *   fresh-per-run flag;
 * - each row's label, variation key and needs-review flag;
 * - the cells saved empty on purpose (a blank CSV cell is otherwise one
 *   with no value, which reads its column's default);
 * - the files each file cell holds, in the shape the cell saved them: one
 *   file as an upload saves it, or a list, the older shape.
 *
 * With `secrets: 'blank'`, as the repository writes it, a secret column's
 * cells are blank, its default and file cells left out, and the settings
 * say secrets were left out. Which rows were used up is never written.
 * {@link parseTestDataSet} reads both files back.
 */
export function serializeTestDataSet(set: SetForExport, opts: { secrets: 'keep' | 'blank' }): SetFiles {
  const blank = opts.secrets === 'blank'
  const hidden = (c: ITestDataSetColumn) => blank && c.sensitive
  const rows = set.rows.map((r) => ({ ...r, values: valuesOf(r.values) }))
  const csv = buildSetCsv({ columns: set.columns, rows }, { ...SET_CSV_RULES, secretCells: opts.secrets })

  const columns = set.columns.map((c) => {
    const col: Record<string, unknown> = { ...c }
    if (hidden(c)) delete col.default
    return col
  })
  const files = new Map<string, SetFile>()
  const rowNotes: Record<string, Record<string, unknown>> = {}
  for (const row of set.rows) {
    const note: Record<string, unknown> = {}
    if (row.label !== undefined) note.label = row.label
    if (row.variationKey !== undefined) note.variationKey = row.variationKey
    if (row.needsReview !== undefined) note.needsReview = row.needsReview
    if (row.refusal !== undefined) note.refusal = row.refusal
    const values = valuesOf(row.values)
    const empty = set.columns
      .filter((c) => c.type !== 'file' && !c.system && !hidden(c) && values[c.name] === '')
      .map((c) => c.name)
    if (empty.length > 0) note.emptyCells = empty
    const cells: Record<string, unknown> = {}
    for (const c of set.columns) {
      if (c.type !== 'file' || hidden(c) || !c.id) continue
      const stored = storedFileCell(row.fileValues, c.id)
      const refs = fileRefsOf(stored)
      if (refs.length === 0) continue
      const entries = refs.map((ref) => {
        const path = setFileName(ref)
        if (!files.has(path)) files.set(path, { path, columnId: c.id!, ref })
        return { path, ...ref }
      })
      // A list for the older `{ files: [...] }` cell, one entry for an upload's.
      cells[c.name] = Array.isArray((stored as { files?: unknown }).files) ? entries : entries[0]
    }
    if (Object.keys(cells).length > 0) note.files = cells
    if (Object.keys(note).length > 0) rowNotes[row.id] = note
  }

  const settings: Record<string, unknown> = {
    formatVersion: EXPORT_FORMAT_VERSION,
    id: set._id,
    originId: set.copiedFromSetId ?? set._id,
    name: set.name,
    secretsLeftOut: blank,
    columns,
  }
  if (Object.keys(rowNotes).length > 0) settings.rows = rowNotes
  // A Set of rows a form should refuse names its main Set.
  if (set.refusedRowsOf) settings.refusedRowsOf = set.refusedRowsOf
  // A Set made from a form schema: the form's details, and its uploaded
  // files beside the Set, named here. Each column's field details are on
  // the column already.
  const formSchemaFiles = (set.formSchema?.sourceFiles ?? []).map((f, i) => ({ path: formSchemaFilePath(i, f.name), text: f.text }))
  if (set.formSchema) {
    const fs = set.formSchema
    settings.formSchema = {
      ...(fs.formId ? { formId: fs.formId } : {}),
      ...(fs.name ? { name: fs.name } : {}),
      ...(fs.version ? { version: fs.version } : {}),
      fieldIdPattern: fs.fieldIdPattern,
      importedAt: new Date(fs.importedAt).toISOString(),
      importedByUserId: fs.importedByUserId,
      files: (fs.sourceFiles ?? []).map((f, i) => ({ name: f.name, path: formSchemaFiles[i].path })),
    }
  }
  return {
    folder: setFolderName(set),
    csv,
    settings: stringifyYaml(settings, { ...YAML_OPTIONS, lineWidth: 0 }),
    files: [...files.values()],
    formSchemaFiles,
  }
}

/** A Set read back from its CSV and settings file. */
export interface ParsedTestDataSet {
  id: string
  /** The Set it was copied from, else its own id. */
  originId: string
  name: string
  /** True when the Set was written without its secrets. Its secret
   * columns then hold no values, default or files. */
  secretsLeftOut: boolean
  columns: ITestDataSetColumn[]
  rows: Array<{
    id: string
    values: Record<string, string>
    /** File cells by column id, in the shape they were saved: one file, or
     * `{ files: [...] }`. */
    fileValues?: Record<string, IFileRef | { files: IFileRef[] }>
    label?: string
    variationKey?: string
    needsReview?: boolean
    /** On a Set of rows a form should refuse: what the row breaks. */
    refusal?: ITestDataSetRowRefusal
  }>
  /** Each stored file, once, with its path in the Set's folder. */
  files: SetFile[]
  /** On a Set of rows a form should refuse: its main Set's id. */
  refusedRowsOf?: string
  /** On a Set made from a form schema, the form's details. Its uploaded
   * files are named with their paths in the Set's folder, for the caller
   * to read. */
  formSchema?: {
    formId?: string
    name?: string
    version?: string
    fieldIdPattern: FormFieldIdPattern
    importedAt: string
    importedByUserId: string
    files: Array<{ name: string; path: string }>
  }
}

/**
 * Read a Set back. Every row, row id, value, default, empty cell and file
 * cell equals the Set's own, except which rows were used up, and except
 * secrets when the settings say they were left out.
 *
 * Throws {@link TestFileError} when either file can't be read, the CSV's
 * first column isn't the row id, or it names a column the settings don't.
 */
export function parseTestDataSet(csvText: string, settingsText: string): ParsedTestDataSet {
  const doc = parseYamlDocument(settingsText, YAML_OPTIONS)
  if (doc.errors.length > 0) throw new TestFileError(`A Set's settings file is not readable: ${doc.errors[0].message}`)
  const s = doc.toJS() as Record<string, unknown> | null
  if (!s || typeof s.id !== 'string' || typeof s.name !== 'string' || !Array.isArray(s.columns)) {
    throw new TestFileError("A Set's settings file is missing its id, name or columns.")
  }
  const columns = s.columns as ITestDataSetColumn[]
  const byName = new Map(columns.map((c) => [c.name, c]))
  const secretsLeftOut = s.secretsLeftOut === true
  const notes = (s.rows ?? {}) as Record<string, Record<string, unknown>>

  // The separator is always a comma. Left to guess, papaparse refuses a CSV
  // with one column, which a Set with only file columns writes.
  const parsed = Papa.parse<string[]>(csvText, { header: false, skipEmptyLines: true, delimiter: ',' })
  if (parsed.errors.length > 0) throw new TestFileError(`Set ${s.id}'s CSV is not readable: ${parsed.errors[0].message}`)
  const [header, ...lines] = parsed.data
  if (!header || header[0] !== ROW_ID_COLUMN) throw new TestFileError(`Set ${s.id}'s CSV does not start with ${ROW_ID_COLUMN}.`)
  const csvCols = header.slice(1).map((name) => {
    const col = byName.get(name)
    if (!col) throw new TestFileError(`Set ${s.id}'s CSV has a column its settings don't name: ${name}`)
    return col
  })

  const files = new Map<string, SetFile>()
  const rows = lines.map((cells) => {
    const id = cells[0]
    const note = notes[id] ?? {}
    const empty = new Set(Array.isArray(note.emptyCells) ? (note.emptyCells as string[]) : [])
    const values: Record<string, string> = {}
    csvCols.forEach((col, i) => {
      if (secretsLeftOut && col.sensitive) return
      const cell = cells[i + 1] ?? ''
      if (cell !== '') values[col.name] = cell
      else if (empty.has(col.name)) values[col.name] = ''
    })
    const row: ParsedTestDataSet['rows'][number] = { id, values }
    const cellFiles = (note.files ?? {}) as Record<string, Record<string, unknown> | Array<Record<string, unknown>>>
    for (const [name, entry] of Object.entries(cellFiles)) {
      const col = byName.get(name)
      if (!col?.id) throw new TestFileError(`Set ${s.id} names files for a column it doesn't have: ${name}`)
      const refs = (Array.isArray(entry) ? entry : [entry]).map(({ path, ...ref }) => {
        if (typeof path !== 'string') throw new TestFileError(`Set ${s.id} names a file with no path.`)
        if (!files.has(path)) files.set(path, { path, columnId: col.id!, ref: ref as unknown as IFileRef })
        return ref as unknown as IFileRef
      })
      row.fileValues = { ...(row.fileValues ?? {}), [col.id]: Array.isArray(entry) ? { files: refs } : refs[0] }
    }
    if (typeof note.label === 'string') row.label = note.label
    if (typeof note.variationKey === 'string') row.variationKey = note.variationKey
    if (typeof note.needsReview === 'boolean') row.needsReview = note.needsReview
    if (note.refusal && typeof note.refusal === 'object') row.refusal = note.refusal as ParsedTestDataSet['rows'][number]['refusal']
    return row
  })

  return {
    id: s.id,
    originId: typeof s.originId === 'string' ? s.originId : s.id,
    name: s.name,
    secretsLeftOut,
    columns,
    rows,
    files: [...files.values()],
    ...(formSchemaOf(s.formSchema) ? { formSchema: formSchemaOf(s.formSchema) } : {}),
    ...(typeof s.refusedRowsOf === 'string' ? { refusedRowsOf: s.refusedRowsOf } : {}),
  }
}

/** A settings file's form details, or undefined when it has none or they
 * can't be read. */
function formSchemaOf(raw: unknown): ParsedTestDataSet['formSchema'] {
  if (!raw || typeof raw !== 'object') return undefined
  const f = raw as Record<string, unknown>
  if (typeof f.fieldIdPattern !== 'string' || typeof f.importedByUserId !== 'string') return undefined
  return {
    ...(typeof f.formId === 'string' ? { formId: f.formId } : {}),
    ...(typeof f.name === 'string' ? { name: f.name } : {}),
    ...(typeof f.version === 'string' ? { version: f.version } : {}),
    fieldIdPattern: f.fieldIdPattern as FormFieldIdPattern,
    importedAt: typeof f.importedAt === 'string' ? f.importedAt : '',
    importedByUserId: f.importedByUserId,
    files: Array.isArray(f.files)
      ? f.files.filter((x): x is { name: string; path: string } => !!x && typeof x.name === 'string' && typeof x.path === 'string')
      : [],
  }
}

// ── Logins ──────────────────────────────────────────────────────────

/** The fields of a login's step that hold a secret. */
const LOGIN_SECRET_FIELDS = ['password', 'token', 'totpSecret', 'clientSecret'] as const

/**
 * Write a variant's logins as `logins.yaml`: each login's id, label,
 * roles, key, its steps (each with its sign-in page) and its sign-in
 * helper choice. Made for one export and never kept in the repository.
 * With `secrets: 'blank'`, each step's password, token, one-time-code
 * secret and client secret are left out, and the file says so.
 * {@link parseLogins} reads it back.
 */
export function serializeLogins(credentials: readonly ICredential[], opts: { secrets: 'keep' | 'blank' }): string {
  const blank = opts.secrets === 'blank'
  const logins = credentials.map((c) => {
    const login: Record<string, unknown> = { id: c.id }
    if (c.label !== undefined) login.label = c.label
    login.roles = c.roles ?? []
    login.key = loginKeyFor(c)
    login.steps = (c.steps ?? []).map((step) => {
      const out: Record<string, unknown> = { ...step }
      if (blank) for (const f of LOGIN_SECRET_FIELDS) delete out[f]
      return out
    })
    if (c.loginFixtureBinding) login.loginFixtureBinding = c.loginFixtureBinding
    return login
  })
  return stringifyYaml(
    { formatVersion: EXPORT_FORMAT_VERSION, secretsLeftOut: blank, logins },
    { ...YAML_OPTIONS, lineWidth: 0 },
  )
}

/** Read `logins.yaml` back. Throws {@link TestFileError} when it isn't one. */
export function parseLogins(text: string): { secretsLeftOut: boolean; logins: ICredential[] } {
  const doc = parseYamlDocument(text, YAML_OPTIONS)
  if (doc.errors.length > 0) throw new TestFileError(`logins.yaml is not readable: ${doc.errors[0].message}`)
  const data = doc.toJS() as { secretsLeftOut?: unknown; logins?: unknown } | null
  if (!data || !Array.isArray(data.logins)) throw new TestFileError('logins.yaml has no logins.')
  const logins = (data.logins as Array<Record<string, unknown>>).map((l) => {
    if (typeof l.id !== 'string' || !Array.isArray(l.steps)) throw new TestFileError('logins.yaml has a login with no id or steps.')
    return { ...l, roles: Array.isArray(l.roles) ? l.roles : [], steps: l.steps as ICredentialStep[] } as unknown as ICredential
  })
  return { secretsLeftOut: data.secretsLeftOut === true, logins }
}

// ── Suites ──────────────────────────────────────────────────────────

/** A suite as `suites.yaml` holds it, and as a copy of tests reads it. */
export interface SuiteFile {
  name: string
  description?: string
  isWorkflow?: boolean
  onMemberFailure?: 'continue' | 'skip-rest'
  /** Whether deleting it needs a confirmation, because CI runs it. Kept
   * in the file so nothing about the suite is lost. A copy between
   * variants doesn't carry it: the target's CI isn't set up to run it. */
  ciProtected?: boolean
  /** Its member tests, by id, in order. */
  testCaseIds: string[]
  /** Each member's step label in a workflow, by test id. */
  workflowMetadata: Record<string, { stepLabel: string }>
}

const MEMBER_FAILURE = new Set(['continue', 'skip-rest'])

/** A stored suite as a {@link SuiteFile}. Its workflow labels are a Map on
 * a Mongoose document and a plain object on a lean read. */
export function suiteFileOf(
  s: Pick<ITestSuite, 'name' | 'description' | 'isWorkflow' | 'onMemberFailure' | 'testCaseIds'> & { ciProtected?: boolean; workflowMetadata?: unknown },
): SuiteFile {
  const meta = s.workflowMetadata instanceof Map
    ? Object.fromEntries(s.workflowMetadata)
    : ((s.workflowMetadata as Record<string, { stepLabel?: unknown }> | undefined) ?? {})
  const labels: Record<string, { stepLabel: string }> = {}
  for (const [id, m] of Object.entries(meta as Record<string, { stepLabel?: unknown }>)) {
    if (typeof m?.stepLabel === 'string') labels[id] = { stepLabel: m.stepLabel }
  }
  return {
    name: s.name,
    ...(s.description !== undefined ? { description: s.description } : {}),
    ...(s.isWorkflow !== undefined ? { isWorkflow: s.isWorkflow } : {}),
    ...(s.onMemberFailure !== undefined ? { onMemberFailure: s.onMemberFailure } : {}),
    ...(s.ciProtected !== undefined ? { ciProtected: s.ciProtected } : {}),
    testCaseIds: [...s.testCaseIds].map(String),
    workflowMetadata: labels,
  }
}

/**
 * Write a variant's suites as `suites.yaml`: each suite's name, its
 * settings and its member tests by id, in order. A suite's members, order
 * and settings live apart from each test's file, so they need a file of
 * their own. Made for one export and never kept in the repository, like
 * `logins.yaml`. {@link parseSuites} reads it back.
 */
export function serializeSuites(suites: readonly SuiteFile[]): string {
  return stringifyYaml(
    { formatVersion: EXPORT_FORMAT_VERSION, suites: suites.map((s) => suiteFileOf(s)) },
    { ...YAML_OPTIONS, lineWidth: 0 },
  )
}

/** Read `suites.yaml` back. A field this install doesn't know is left out,
 * and so is a setting with a value it doesn't know. Throws
 * {@link TestFileError} when it isn't one. */
export function parseSuites(text: string): SuiteFile[] {
  const doc = parseYamlDocument(text, YAML_OPTIONS)
  if (doc.errors.length > 0) throw new TestFileError(`suites.yaml is not readable: ${doc.errors[0].message}`)
  const data = doc.toJS() as { suites?: unknown } | null
  if (!data || !Array.isArray(data.suites)) throw new TestFileError('suites.yaml has no suites.')
  return (data.suites as Array<Record<string, unknown>>).map((s) => {
    const ids = s.testCaseIds
    if (typeof s.name !== 'string' || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new TestFileError('suites.yaml has a suite with no name or members.')
    }
    return suiteFileOf({
      name: s.name,
      description: typeof s.description === 'string' ? s.description : undefined,
      isWorkflow: typeof s.isWorkflow === 'boolean' ? s.isWorkflow : undefined,
      onMemberFailure: typeof s.onMemberFailure === 'string' && MEMBER_FAILURE.has(s.onMemberFailure)
        ? (s.onMemberFailure as SuiteFile['onMemberFailure'])
        : undefined,
      ciProtected: typeof s.ciProtected === 'boolean' ? s.ciProtected : undefined,
      testCaseIds: ids as string[],
      workflowMetadata: s.workflowMetadata && typeof s.workflowMetadata === 'object' ? s.workflowMetadata : {},
    })
  })
}

/**
 * Serialize a TestCase to human-readable Markdown that mirrors the app's
 * test-detail view: the name, description, a compact metadata line,
 * and each step's action followed by its typed assertions rendered with the
 * UI's own labels (`is visible`, `text contains`, `URL matches`, …).
 * Committed to `tests/_docs/<variantId>/<name>.md` alongside the YAML
 * canonical, so a downloaded repo reads the same as the screen. One-way
 * human view — the YAML stays the technical canonical the pipeline parses.
 */
export function serializeTestCaseMarkdown(tc: TestCaseRow): string {
  const lines: string[] = []
  lines.push(`# ${tc.name}`)
  lines.push('')
  if (tc.description) {
    lines.push(tc.description)
    lines.push('')
  }
  if (tc.workflow) lines.push(`- **Workflow:** ${tc.workflow}`)
  const meta: string[] = []
  if (tc.intent) meta.push(`**Intent:** ${tc.intent}`)
  if (tc.priority) meta.push(`**Priority:** ${tc.priority}`)
  if (tc.categories?.length) meta.push(`**Categories:** ${tc.categories.join(', ')}`)
  if (meta.length) lines.push(`- ${meta.join(' · ')}`)
  if (tc.workflow || meta.length) lines.push('')

  lines.push('## Steps')
  lines.push('')
  const steps = tc.mcpSteps ?? []
  if (steps.length === 0) {
    lines.push('_No steps yet._')
    lines.push('')
  }
  steps.forEach((step, i) => {
    lines.push(`### Step ${i + 1} — ${step.perform ?? ''}`)
    const expects = (step.expect ?? []) as Array<Record<string, unknown>>
    if (expects.length === 0) {
      lines.push('_No assertions for this step._')
    } else {
      lines.push('**Expected:**')
      for (const e of expects) {
        // Reuse the canonical human renderer — the same one the read-only UI
        // mirrors — so the doc reads exactly like the test-detail screen.
        const rendered = renderAssertion(e as unknown as TypedAssertion)
        lines.push(`- ${rendered ?? String((e as { text?: unknown }).text ?? e)}`)
      }
    }
    lines.push('')
  })
  return lines.join('\n')
}

/** Normalize separators to POSIX `/` and strip a leading `tests/`
 * segment from a `TestCase.file` value so the remainder can be
 * re-rooted under `_cases/<variantId>/`. Tolerates the field already
 * being relative-to-tests (no prefix). Backslashes are valid path
 * separators on Windows but plain filename characters on POSIX —
 * normalizing to `/` keeps the canonical layout the same on every
 * host. */
function normalizeAndStripTestsPrefix(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.startsWith('tests/')) return normalized.slice('tests/'.length)
  return normalized
}

/** Replace the trailing `.spec.ts` or `.yaml` extension with the
 * given one. Anchored to the actual end of the path via `endsWith`:
 * a regex anchored to `$` is correct in principle
 * but the explicit form is clearer at the call site and forecloses
 * any future "what about .spec.ts.bak?" worries. Returns the input
 * unchanged when neither extension matches. */
function swapKnownExt(rel: string, newExt: '.spec.ts' | '.yaml' | '.md'): string {
  const lower = rel.toLowerCase()
  if (lower.endsWith('.spec.ts')) return rel.slice(0, -'.spec.ts'.length) + newExt
  if (lower.endsWith('.yaml')) return rel.slice(0, -'.yaml'.length) + newExt
  // No recognized extension — append the new one (rare in practice;
  // would happen only if `tc.file` is malformed).
  return rel + newExt
}

/** Canonical path of a TestCase's serialization, relative to the
 * variant's case directory (`tests/_cases/<variantId>/`).
 *
 * Honors `TestCase.file` when present and safe (preserves the directory
 * structure: e.g. `tests/account-management/X.spec.ts` becomes
 * `account-management/X.spec.ts`). Falls back to `<name-slug>.<ext>` —
 * the legacy basename-only behavior — when `file` is missing or unsafe.
 *
 * Single source of truth: callers that read OR delete canonical files
 * must use this so the write path and the delete path agree on layout.
 *
 * Returns a relpath WITHIN the variant dir; the caller re-roots it under
 * `_cases/` (yaml + spec) or `_docs/` (md).
 *
 * @param kind 'yaml' (TestCase YAML) / 'spec' (TestScript code) — both under
 *   `_cases/<variantId>/`; or 'md' (human-readable doc) under `_docs/<variantId>/`.
 */
export function canonicalRelpath(
  tc: Pick<TestCaseRow, 'name' | '_id' | 'file'>,
  kind: 'yaml' | 'spec' | 'md',
): string {
  const ext: '.spec.ts' | '.yaml' | '.md' =
    kind === 'yaml' ? '.yaml' : kind === 'md' ? '.md' : '.spec.ts'

  // Preferred: use TestCase.file's structure.
  if (tc.file) {
    const stripped = normalizeAndStripTestsPrefix(tc.file)
    if (isSafeRelpath(stripped)) {
      // Swap the extension for yaml-vs-spec parity. The YAML sidecar
      // shares the parent directory and basename of the .spec.ts.
      return swapKnownExt(stripped, ext)
    }
  }

  // Fallback: legacy basename-only derivation from name (or _id8).
  const base = testCaseFileBase(tc.name)
  const usable = base && base !== 'unnamed' ? base : tc._id.slice(0, 8) || 'test'
  return `${usable}${ext}`
}

/** @deprecated use `canonicalRelpath(tc, 'yaml')`. Kept as a thin
 * wrapper to minimize call-site churn during refactors. */
export function testCaseFilename(tc: Pick<TestCaseRow, 'name' | '_id' | 'file'>): string {
  return canonicalRelpath(tc, 'yaml')
}

// `testScriptFilename` and `serializeTestScript` moved to
// `@server/domain/testScripts/canonicalSerializer.js`. Re-exported
// from `@server/domain/testScripts/index.js` for callers who need them.
