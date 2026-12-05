/**
 * CSV import normalization for TestDataSets.
 *
 * Pure-function gate that runs BEFORE the bulk-write helpers
 * (`appendRowsBulk`, `replaceAllRows`, `mergeRowsByKey`). The
 * client parses the CSV with papaparse and posts an already-
 * structured `{ headers, rows }` payload; this helper enforces
 * the conflict-handling matrix:
 *
 *   1. Headers must match the Set's columns. Unknown headers
 *      are surfaced as `unknownHeaders` so the route can return
 *      400 with a per-header list. Missing columns (Set has a
 *      column the CSV omits) are not an error — those cells
 *      land empty / default.
 *   2. Duplicate keys in the uploaded CSV (merge mode) reject
 *      the entire upload with the colliding keys. Defensive in
 *      every mode (append/replace) because a CSV that mentions
 *      `$CONSUMED` and the same row id twice is also wrong.
 *   3. Type coercion failures (e.g. `"abc"` for a `number`
 *      column) skip the row and surface in the summary with the
 *      row number.
 *   4. Blank keys (merge mode) skip with a warning.
 *   5. `$CONSUMED` parsing — accepts `true`/`false`/`1`/`0`
 *      (case-insensitive). Anything else is a coercion failure
 *      on that row.
 *
 * Returns either `{ ok: true, rows, summary }` for callers to
 * pass straight to the repository write helpers, or
 * `{ ok: false, reason }` carrying the kind of failure that
 * blocked the whole upload (header mismatch / merge-mode
 * duplicate keys).
 */

import { SYSTEM_CONSUMED_COLUMN, isSystemColumnName, type ITestDataSetColumn, type BulkRowInput } from './testDataSetRepository.js'
import { ROW_ID_COLUMN } from './csvExport.js'

export type CsvUploadMode = 'append' | 'replace' | 'merge'

export interface CsvImportInput {
  /** The Set's current columns — the authoritative shape we
   * validate the CSV against. The `$CONSUMED` column is always
   * included (the schema invariant guarantees it). */
  columns: ITestDataSetColumn[]
  /** Header row from the uploaded CSV, in the order the operator
   * uploaded. Used both for header-matching and for telling the
   * importer which columns to populate. */
  headers: string[]
  /** Each row is a Record<header, rawString> — straight from
   * papaparse with `{ header: true }`. */
  rows: Array<Record<string, string>>
  mode: CsvUploadMode
  /** Merge-by-key column name (mode === 'merge' only). Must be a
   * non-system column on the Set. */
  keyColumn?: string
}

/** Per-row skip with its 1-indexed row number (the operator's CSV
 * line minus the header row), the reason it was skipped, and the
 * specific column when the skip is column-scoped (type coercion). */
export interface CsvImportSkip {
  row: number
  reason: 'type-coercion' | 'blank-key' | 'duplicate-key'
  column?: string
  detail: string
}

export interface CsvImportSummary {
  /** Total rows the importer accepted for write. */
  accepted: number
  /** Total rows skipped (per `skipped[]`). */
  skippedCount: number
  /** Per-row skip detail for the import summary UI. */
  skipped: CsvImportSkip[]
  /** Headers from the CSV the Set doesn't have. Empty when none. */
  unknownHeaders: string[]
}

export type CsvImportResult =
  | {
      ok: true
      rows: BulkRowInput[]
      summary: CsvImportSummary
    }
  | {
      ok: false
      reason: 'unknown-headers' | 'duplicate-keys-in-csv' | 'missing-key-column' | 'key-system-locked'
      detail: string
      /** When reason is `duplicate-keys-in-csv`, the colliding
       * key values so the UI can show them. */
      duplicates?: string[]
      /** When reason is `unknown-headers`, the per-header list. */
      unknownHeaders?: string[]
    }

/** Parse a stringly-typed cell into the column's declared type.
 * Returns `{ ok: true, value }` (string-form value to persist —
 * the storage layer is stringly-typed) or `{ ok: false, reason }`
 * when the value can't be coerced. */
export function coerceCell(
  type: ITestDataSetColumn['type'],
  raw: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: '' }
  switch (type) {
    case 'string':
      return { ok: true, value: raw }
    case 'number': {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) {
        return { ok: false, reason: `"${trimmed}" is not a number` }
      }
      return { ok: true, value: String(n) }
    }
    case 'boolean': {
      const lc = trimmed.toLowerCase()
      if (lc === 'true' || lc === '1') return { ok: true, value: 'true' }
      if (lc === 'false' || lc === '0') return { ok: true, value: 'false' }
      return { ok: false, reason: `"${trimmed}" is not true/false` }
    }
    case 'date': {
      const d = new Date(trimmed)
      if (Number.isNaN(d.getTime())) {
        return { ok: false, reason: `"${trimmed}" is not a date` }
      }
      // Round-trip to ISO so the on-disk value is stable
      // regardless of the operator's locale spelling.
      return { ok: true, value: d.toISOString() }
    }
    case 'file':
      // File columns can't be populated from a CSV (the cell holds
      // a FileRef pointing at S3, not a string). Treat any non-
      // empty cell as a coercion failure with a clear hint.
      return {
        ok: false,
        reason: `File columns can't be loaded from CSV — upload files via the cell editor`,
      }
    default:
      return { ok: true, value: raw }
  }
}

/** Parse a CSV cell into the `$CONSUMED` boolean. Same shape as
 * `coerceCell` but specifically for the system column. */
function coerceConsumed(raw: string | undefined): { ok: true; value: boolean } | { ok: false; reason: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: false }
  const lc = raw.trim().toLowerCase()
  if (lc === 'true' || lc === '1') return { ok: true, value: true }
  if (lc === 'false' || lc === '0') return { ok: true, value: false }
  return { ok: false, reason: `"${raw}" is not true/false for $CONSUMED` }
}

/** Run the full CSV import gate: header validation, type
 * coercion, duplicate-key detection, blank-key handling. The
 * result is a `BulkRowInput[]` ready to hand to the repository
 * write helpers. */
export function normalizeCsvImport(input: CsvImportInput): CsvImportResult {
  const { columns, headers, rows, mode, keyColumn } = input

  // ── 1. Header validation ────────────────────────────────────
  // The Set's column NAMES are the authoritative shape. Headers
  // that aren't recognized reject the whole upload — operators
  // expect the strict-mode contract from the help-panel callout. An
  // export's row id column is skipped, so its CSV loads here as is; each
  // row it adds gets an id of its own.
  const knownColumnNames = new Set(columns.map((c) => c.name))
  const unknownHeaders = headers.filter((h) => h !== ROW_ID_COLUMN && !knownColumnNames.has(h))
  if (unknownHeaders.length > 0) {
    return {
      ok: false,
      reason: 'unknown-headers',
      detail: `CSV has headers not on the Set: ${unknownHeaders.join(', ')}`,
      unknownHeaders,
    }
  }

  // ── 2. Mode-specific key column validation (merge only) ─────
  if (mode === 'merge') {
    if (!keyColumn) {
      return {
        ok: false,
        reason: 'missing-key-column',
        detail: 'Merge mode requires a key column',
      }
    }
    if (isSystemColumnName(keyColumn)) {
      return {
        ok: false,
        reason: 'key-system-locked',
        detail: `Key column cannot be ${SYSTEM_CONSUMED_COLUMN} (system-managed)`,
      }
    }
    if (!knownColumnNames.has(keyColumn)) {
      return {
        ok: false,
        reason: 'unknown-headers',
        detail: `Key column "${keyColumn}" is not on the Set`,
        unknownHeaders: [keyColumn],
      }
    }
  }

  // ── 3. Per-row processing ───────────────────────────────────
  // The result accumulator. The user-column-only `columns` array
  // is the per-cell coercion driver; the `$CONSUMED` column has
  // its own dedicated parser.
  const userColumns = columns.filter((c) => !c.system)
  const userColumnByName = new Map(userColumns.map((c) => [c.name, c]))

  const accepted: BulkRowInput[] = []
  const skipped: CsvImportSkip[] = []
  // Merge-mode duplicate-key detection — track the values we've
  // seen in THIS upload so a CSV that mentions key "x" twice
  // rejects the whole upload.
  const mergeKeySeen = new Set<string>()
  const mergeDuplicates = new Set<string>()

  rows.forEach((raw, idx) => {
    const rowNum = idx + 2 // header is line 1; first data row is 2

    // Per-cell coercion for every user column the CSV touches.
    // Cells the CSV omits aren't an error; they land as absent
    // entries and the runtime falls back to the column default
    // (or empty).
    const values: Record<string, string> = {}
    let coercionFailed = false
    for (const [header, rawValue] of Object.entries(raw)) {
      if (header === SYSTEM_CONSUMED_COLUMN) continue // handled separately
      const col = userColumnByName.get(header)
      if (!col) continue // header validation above caught unknown headers
      const coerced = coerceCell(col.type, rawValue ?? '')
      if (!coerced.ok) {
        skipped.push({
          row: rowNum,
          reason: 'type-coercion',
          column: header,
          detail: `Row ${rowNum}, column "${header}": ${coerced.reason}`,
        })
        coercionFailed = true
        break
      }
      // Preserve original null / undefined intent — empty string
      // is a valid cell value; omitting the key means "use
      // default."
      if (coerced.value !== '') values[header] = coerced.value
    }
    if (coercionFailed) return

    // $CONSUMED — optional. When absent, falls through to false.
    const consumedRaw = raw[SYSTEM_CONSUMED_COLUMN]
    const consumed = coerceConsumed(consumedRaw)
    if (!consumed.ok) {
      skipped.push({
        row: rowNum,
        reason: 'type-coercion',
        column: SYSTEM_CONSUMED_COLUMN,
        detail: `Row ${rowNum}, ${SYSTEM_CONSUMED_COLUMN}: ${consumed.reason}`,
      })
      return
    }
    const consumedValue = consumed.value

    // Merge-mode key gates
    if (mode === 'merge') {
      const keyValue = keyColumn ? values[keyColumn] : undefined
      if (keyValue === undefined || keyValue === '') {
        skipped.push({
          row: rowNum,
          reason: 'blank-key',
          column: keyColumn,
          detail: `Row ${rowNum}: blank value in key column "${keyColumn}"`,
        })
        return
      }
      if (mergeKeySeen.has(keyValue)) {
        mergeDuplicates.add(keyValue)
        return
      }
      mergeKeySeen.add(keyValue)
    }

    accepted.push({
      values,
      // Only stamp consumed when the CSV explicitly carried it —
      // an undefined value lets the merge path preserve the
      // existing row's flag instead of clobbering with false.
      consumed: consumedRaw !== undefined && consumedRaw.trim() !== '' ? consumedValue : undefined,
    })
  })

  if (mergeDuplicates.size > 0) {
    return {
      ok: false,
      reason: 'duplicate-keys-in-csv',
      detail: `Merge mode: duplicate keys in CSV — ${[...mergeDuplicates].join(', ')}`,
      duplicates: [...mergeDuplicates],
    }
  }

  return {
    ok: true,
    rows: accepted,
    summary: {
      accepted: accepted.length,
      skippedCount: skipped.length,
      skipped,
      unknownHeaders: [],
    },
  }
}
