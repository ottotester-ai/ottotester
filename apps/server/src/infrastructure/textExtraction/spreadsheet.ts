/**
 * Excel workbook (`.xlsx`) to text, for the reference-document reader
 * in `./index.ts`.
 *
 * Each sheet becomes a `## <sheet name>` heading and a Markdown table
 * whose header is the sheet's first filled row. The Word reader also
 * writes Markdown with tables, so the two read the same way downstream.
 * Every sheet row stays on one line, so a passage quoted from the
 * document can be a single row.
 *
 * Kept apart from `index.ts` so that file stays a dispatcher. It returns
 * an outcome instead of throwing the module's user-facing errors, which
 * live in `index.ts` beside the PDF ones; throwing them from here would
 * make the two files import each other.
 *
 * Two limits run before the library's result is used:
 *
 *   - Unpacked size. An `.xlsx` is a zip, and a 5 MB zip can unpack to
 *     gigabytes. The file is unpacked once, a small slice at a time,
 *     counting the bytes that come out and stopping past the limit. The
 *     sizes a zip records for itself are never trusted, since a crafted
 *     file can understate them. Only after the count passes does the
 *     library unpack the same entries again to read them.
 *   - Filled rows across all sheets, like the page cap on PDFs.
 *
 * A password-protected workbook is not a zip at all but an Office
 * "compound file", the same container an old `.xls` uses. The two can't
 * be told apart cheaply, so both get one refusal.
 *
 * The library (`read-excel-file`) was chosen over SheetJS's npm package,
 * which is stuck on a release with published security flaws, and over
 * Apache Tika, a separate Java service, for one format.
 */
import { Unzip, UnzipInflate } from 'fflate'
import readExcelFile, { InvalidInputError, InvalidSpreadsheetError } from 'read-excel-file/node'
import { sniffContent } from '@server/infrastructure/contentSniff/index.js'

/** Most bytes a workbook may unpack to. Real workbooks of a size worth
 * reading as a reference document unpack to a few MB. */
export const SPREADSHEET_MAX_UNPACKED_BYTES = 50 * 1024 * 1024

/** Most filled rows across all sheets. Most sheets this large would
 * overrun the per-app saved-text cap anyway; refusing here stops the
 * work sooner and says why. */
export const SPREADSHEET_MAX_ROWS = 10_000

/** Compressed bytes handed to the unpacker per step. Deflate expands at
 * most about 1,000 to 1, so one step yields at most ~16 MB before the
 * running count is checked again. */
const UNPACK_STEP_BYTES = 16 * 1024

export type WorkbookOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'unreadable' }
  | { kind: 'encrypted' }
  | { kind: 'unpacks-too-large' }
  | { kind: 'too-many-rows'; rows: number }

/** Read a workbook's sheets as Markdown, or say why it can't be read.
 * `text` may be empty (a workbook with no filled cells), and
 * `unreadable` covers an empty, broken or mislabeled file; the caller
 * decides what each means for the person uploading. */
export async function readWorkbook(buffer: Buffer): Promise<WorkbookOutcome> {
  const { extension } = await sniffContent(buffer)
  if (extension === 'cfb') return { kind: 'encrypted' }

  let tooLarge: boolean
  try {
    tooLarge = unpacksPast(buffer, SPREADSHEET_MAX_UNPACKED_BYTES)
  } catch {
    // The unpacker only fails on damaged compressed data.
    return { kind: 'unreadable' }
  }
  if (tooLarge) return { kind: 'unpacks-too-large' }

  let sheets: Awaited<ReturnType<typeof readExcelFile>>
  try {
    sheets = await readExcelFile(buffer)
  } catch (err) {
    // The library's own "this isn't a workbook" errors: empty input,
    // not a zip, a zip it can't open, or a zip missing a workbook's parts.
    if (err instanceof InvalidInputError || err instanceof InvalidSpreadsheetError) return { kind: 'unreadable' }
    throw err
  }
  const filled = sheets.map(sheet => ({ name: sheet.sheet, rows: sheet.data.filter(isFilledRow) }))
  const rows = filled.reduce((sum, sheet) => sum + sheet.rows.length, 0)
  if (rows > SPREADSHEET_MAX_ROWS) return { kind: 'too-many-rows', rows }

  const text = filled
    .filter(sheet => sheet.rows.length > 0)
    .map(sheet => sheetToMarkdown(sheet.name, sheet.rows))
    .join('\n\n')
  return { kind: 'text', text }
}

/** Whether a zip unpacks to more than `limit` bytes, found by unpacking
 * it a slice at a time and counting. Stops at the first byte past the
 * limit, so memory stays bounded however far the file would expand. */
function unpacksPast(buffer: Uint8Array, limit: number): boolean {
  let total = 0
  const stop = new Error('unpacked size limit reached')
  const unzip = new Unzip((entry) => {
    entry.ondata = (err, chunk) => {
      if (err) throw err
      total += chunk.length
      if (total > limit) throw stop
    }
    entry.start()
  })
  unzip.register(UnzipInflate)
  try {
    for (let at = 0; at < buffer.length; at += UNPACK_STEP_BYTES) {
      const end = at + UNPACK_STEP_BYTES
      unzip.push(buffer.subarray(at, end), end >= buffer.length)
    }
  } catch (err) {
    if (err === stop) return true
    throw err
  }
  return false
}

function isFilled(cell: unknown): boolean {
  if (cell === null || cell === undefined) return false
  return typeof cell !== 'string' || cell.trim().length > 0
}

function isFilledRow(row: readonly unknown[]): boolean {
  return row.some(isFilled)
}

/** Columns up to and including the row's last filled cell. */
function filledWidth(row: readonly unknown[]): number {
  for (let i = row.length - 1; i >= 0; i--) {
    if (isFilled(row[i])) return i + 1
  }
  return 0
}

/** One sheet as a heading and a table. The table is as wide as the
 * sheet's last filled column, so empty columns at the right edge drop
 * out; shorter rows are padded to that width. */
function sheetToMarkdown(name: string, rows: readonly (readonly unknown[])[]): string {
  const width = Math.max(...rows.map(filledWidth))
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const [header, ...body] = rows.map(row => line(Array.from({ length: width }, (_, i) => cellText(row[i]))))
  return [`## ${name}`, '', header, line(Array(width).fill('---')), ...body].join('\n')
}

/** A cell as table text. A formula cell arrives as its last saved
 * result, never the formula. Line breaks become spaces and `|` is
 * escaped, so a row never breaks out of its table line. */
function cellText(cell: unknown): string {
  if (cell instanceof Date) return dateText(cell)
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE'
  if (typeof cell === 'number') return String(cell)
  if (typeof cell !== 'string') return ''
  return cell.replace(/\s*(?:\r\n|\r|\n)\s*/g, ' ').replace(/\|/g, '\\|')
}

/** `YYYY-MM-DD`, with ` HH:MM` when the time isn't midnight. The library
 * gives dates in UTC. Excel stores a time as a fraction of a day, which
 * lands a hair off the second (14:30 reads as 14:29:59.999), so it is
 * rounded to the nearest second first, as Excel does when it shows one.
 * A time-only cell arrives on Excel's day zero in 1899, so a date before
 * 1900 is written as just its time. */
function dateText(cell: Date): string {
  if (Number.isNaN(cell.getTime())) return ''
  const date = new Date(Math.round(cell.getTime() / 1000) * 1000)
  const two = (n: number) => String(n).padStart(2, '0')
  const day = `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`
  const time = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}`
  if (date.getUTCFullYear() < 1900) return time
  const midnight = date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0
  return midnight ? day : `${day} ${time}`
}
