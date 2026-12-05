/**
 * The one CSV builder for a Test Data Set.
 *
 * Two CSVs come from it, with different rules:
 *
 * - The Test Data page's download fills a missing cell with its column's
 *   default, writes the used-up column, and writes secret values in clear
 *   (under a warning the route adds). It is for a person to read.
 * - An export writes each row's id first, saved values only (no defaults
 *   filled in, no used-up column), so the format's reader can rebuild the
 *   Set exactly. The repository's copy writes secret cells blank.
 *
 * Both leave out file columns: a cell holds a stored file, not text. The
 * export lists them in the Set's settings file instead.
 *
 * Lives beside `csvImport.ts`, which checks a CSV coming in. Pure: no
 * database, no storage.
 */
// From the model, not the repository: the git mirror reads this builder, and
// the repository imports the git mirror to keep it current.
import { SYSTEM_CONSUMED_COLUMN, type ITestDataSetColumn, type ITestDataSetRow } from '@server/db/models/TestDataSet.js'

/** The header of the row id column an export writes first. `$` names are
 * reserved for the system, so no column a person makes can share it. */
export const ROW_ID_COLUMN = '$ROW_ID'

export interface SetCsvOptions {
  /** Fill a missing cell with its column's default. */
  fillDefaults: boolean
  /** Write the used-up column (`$CONSUMED`). */
  includeUsedUp: boolean
  /** Write each row's id as the first column. */
  includeRowIds: boolean
  /** Write secret cells as saved, or blank. */
  secretCells: 'keep' | 'blank'
}

/** The page's download: what a person reads in a spreadsheet. */
export const PAGE_CSV: SetCsvOptions = { fillDefaults: true, includeUsedUp: true, includeRowIds: false, secretCells: 'keep' }

/** The columns a CSV built with these options holds, in order. File
 * columns are never in it; the used-up column only when asked for. */
export function csvColumns(columns: readonly ITestDataSetColumn[], options: SetCsvOptions): ITestDataSetColumn[] {
  return columns.filter((c) => c.type !== 'file' && (options.includeUsedUp || c.name !== SYSTEM_CONSUMED_COLUMN))
}

/** Build a Set's CSV: a header line, then one line per row, in the Set's
 * row order. Lines are joined with `\n`, with no line after the last. */
export function buildSetCsv(
  set: { columns: readonly ITestDataSetColumn[]; rows: readonly ITestDataSetRow[] },
  options: SetCsvOptions,
): string {
  const columns = csvColumns(set.columns, options)
  const headers = [...(options.includeRowIds ? [ROW_ID_COLUMN] : []), ...columns.map((c) => c.name)]
  const lines = [headers.map(csvEscape).join(',')]
  for (const row of set.rows) {
    const cells = columns.map((c) => {
      if (c.name === SYSTEM_CONSUMED_COLUMN) return row.consumed ? 'true' : 'false'
      if (c.sensitive && options.secretCells === 'blank') return ''
      const saved = row.values?.[c.name]
      return csvEscape(saved ?? (options.fillDefaults ? c.default ?? '' : ''))
    })
    lines.push([...(options.includeRowIds ? [csvEscape(row.id)] : []), ...cells].join(','))
  }
  return lines.join('\n')
}

/** Quote a cell that holds a comma, quote or line break, and double its
 * quotes. Enough for papaparse and spreadsheets to read it back. */
export function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}
