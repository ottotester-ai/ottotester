/**
 * results.csv — the raw record AND the resume journal. Rows are
 * appended as each run completes, so a crash or Ctrl-C never loses
 * finished work; a re-run reads the keys already present and skips them.
 *
 * Deliberately hand-rolled (no CSV dependency): the columns are fixed and
 * the only values needing quoting are the free-text `task` / `model`,
 * handled by `csvField`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ResultRow } from './types.js'

/** Column order — also the header line. Keep in sync with `rowToLine`. */
export const CSV_COLUMNS = [
  'task',
  'agent',
  'templateId',
  'model',
  'repeat',
  'outcome',
  'testsPassed',
  'testsFailed',
  'testsSkipped',
  'passRate',
  'tqi',
  'pqi',
  'hqi',
  'costCents',
  'totalTokens',
  'durationMs',
  'runId',
  'startedAt',
] as const

const HEADER = CSV_COLUMNS.join(',')

/** The resume key for a unit of work — a (task, agent, model, repeat)
 * tuple. A row already in the CSV with this key is treated as done and
 * skipped. */
export function jobKey(task: string, agent: string, model: string, repeat: number): string {
  return [task, agent, model, repeat].join('  ')
}

function csvField(v: string | number | null): string {
  if (v === null) return ''
  const s = String(v)
  // Quote when the value contains a comma, quote, or newline.
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

function rowToLine(r: ResultRow): string {
  return [
    r.task,
    r.agent,
    r.templateId,
    r.model,
    r.repeat,
    r.outcome,
    r.testsPassed,
    r.testsFailed,
    r.testsSkipped,
    r.passRate,
    r.tqi,
    r.pqi,
    r.hqi,
    r.costCents,
    r.totalTokens,
    r.durationMs,
    r.runId,
    r.startedAt,
  ]
    .map(csvField)
    .join(',')
}

/** Read the set of already-recorded job keys from an existing results.csv
 * (empty set if the file doesn't exist). Used to skip finished work on a
 * re-run. Parses only the four key columns; tolerant of partial/garbled
 * trailing lines (a crash mid-write). */
export function readDoneKeys(csvPath: string): Set<string> {
  const done = new Set<string>()
  if (!existsSync(csvPath)) return done
  const lines = readFileSync(csvPath, 'utf8').split('\n')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = parseCsvLine(line)
    // Column order: task, agent, templateId, model, repeat, ...
    const task = cols[0]
    const agent = cols[1]
    const model = cols[3]
    const repeat = Number(cols[4])
    if (task !== undefined && agent !== undefined && model !== undefined && Number.isInteger(repeat)) {
      done.add(jobKey(task, agent, model, repeat))
    }
  }
  return done
}

/** Append one result row, writing the header first if the file is new.
 * Creates the output directory if needed. Synchronous so a row is on disk
 * before the next run is launched — the durability the resume contract
 * depends on. */
export function appendRow(csvPath: string, row: ResultRow): void {
  const fresh = !existsSync(csvPath)
  if (fresh) {
    mkdirSync(dirname(csvPath), { recursive: true })
    writeFileSync(csvPath, HEADER + '\n')
  }
  appendFileSync(csvPath, rowToLine(row) + '\n')
}

/** Read every data row of a results.csv into column-keyed objects (empty
 * array if the file is missing). Used by the report command. */
export function readResultRows(csvPath: string): Array<Record<string, string>> {
  if (!existsSync(csvPath)) return []
  const lines = readFileSync(csvPath, 'utf8').split('\n')
  const header = lines[0] ? parseCsvLine(lines[0]) : []
  const out: Array<Record<string, string>> = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim()
    if (!line) continue
    const cols = parseCsvLine(line)
    const row: Record<string, string> = {}
    header.forEach((h, j) => (row[h] = cols[j] ?? ''))
    out.push(row)
  }
  return out
}

/** Minimal CSV line parser — handles the double-quote escaping
 * `csvField` produces. Sufficient for reading back our own output. */
function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}
