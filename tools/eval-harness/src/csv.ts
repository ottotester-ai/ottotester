/**
 * Minimal CSV parse / serialize for the eval harness.
 *
 * Zero dependencies — RFC 4180 subset sufficient for the harness's
 * input + output shape. Quoted fields are supported (including embedded
 * commas and escaped `""` quotes), CRLF / LF line endings are both
 * accepted, trailing newline tolerated.
 *
 * Not supported (out of scope for the harness's CSVs):
 *   - Unicode line separators other than \r and \n
 *   - Embedded literal newlines inside quoted fields (the input CSV's
 *     aiInstructions column can hit this — quote it AND avoid raw
 *     newlines; use spaces instead, same as `csv-parse`'s default)
 *
 * If a future input CSV needs embedded newlines, switch to `csv-parse`
 * + `csv-stringify`. This module is intentionally small so the upgrade
 * cost is low.
 */

/** Parse a CSV string into a header row and an array of record objects
 * keyed by the header columns. Empty trailing newline is tolerated.
 * Returns `{ headers, rows }` so callers can inspect the column order
 * — preserving that order matters for the output CSV. */
export function parseCsv(text: string): {
  headers: string[]
  rows: Record<string, string>[]
} {
  // Empty / whitespace-only input is a real edge case (e.g. an empty
  // file or one with only a trailing newline). `splitCsvLines('')`
  // returns `['']` (not `[]`), so the lines.length check below would
  // never fire — special-case it here so callers see truly empty
  // headers + rows instead of `headers: ['']`.
  if (text.trim().length === 0) return { headers: [], rows: [] }
  const lines = splitCsvLines(text)
  if (lines.length === 0) return { headers: [], rows: [] }
  const headers = parseCsvLine(lines[0]!)
  const rows: Record<string, string>[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line.length === 0) continue
    const cols = parseCsvLine(line)
    const row: Record<string, string> = {}
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]!] = cols[c] ?? ''
    }
    rows.push(row)
  }
  return { headers, rows }
}

/** Serialize an array of records to a CSV string, honoring the
 * supplied column order. Cells containing comma, double-quote, or
 * line break are wrapped in double quotes with internal quotes
 * doubled (RFC 4180). */
export function stringifyCsv(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, string | number | undefined>>,
): string {
  const out: string[] = []
  out.push(columns.map(escapeCell).join(','))
  for (const row of rows) {
    out.push(columns.map((c) => escapeCell(row[c] ?? '')).join(','))
  }
  return out.join('\n')
}

function splitCsvLines(text: string): string[] {
  // Strip a single trailing newline so we don't emit an empty final
  // line. Don't strip ALL trailing newlines — a quoted multiline cell
  // (unsupported by parseCsvLine anyway) would lose data.
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '')
  return normalized.split('\n')
}

function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i <= line.length) {
    let cell = ''
    if (line[i] === '"') {
      // Quoted cell. Walk until the matching unescaped close quote.
      i++
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            cell += '"'
            i += 2
          } else {
            i++
            break
          }
        } else {
          cell += line[i]
          i++
        }
      }
    } else {
      // Unquoted cell — read until next comma or EOL.
      while (i < line.length && line[i] !== ',') {
        cell += line[i]
        i++
      }
    }
    out.push(cell)
    if (i >= line.length) break
    if (line[i] === ',') i++
  }
  return out
}

function escapeCell(value: string | number | undefined): string {
  if (value === undefined || value === null) return ''
  const s = typeof value === 'string' ? value : String(value)
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}
