import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendRow, CSV_COLUMNS, jobKey, readDoneKeys } from '../csv.js'
import type { ResultRow } from '../types.js'

const row = (over: Partial<ResultRow> = {}): ResultRow => ({
  task: 'Login',
  agent: 'generator',
  templateId: 'tpl_login',
  model: 'anthropic:claude-opus-4-8',
  repeat: 1,
  outcome: 'pass',
  testsPassed: 11,
  testsFailed: 1,
  testsSkipped: 0,
  passRate: 0.917,
  tqi: 86,
  pqi: 78,
  hqi: null,
  costCents: 118,
  totalTokens: 486210,
  durationMs: 83000,
  runId: 'run-1',
  startedAt: '2026-06-20T14:00:00Z',
  ...over,
})

let dir: string
let csvPath: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bakeoff-csv-'))
  csvPath = join(dir, 'results.csv')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('csv', () => {
  it('writes the header once, then appends rows', () => {
    appendRow(csvPath, row({ runId: 'run-1', repeat: 1 }))
    appendRow(csvPath, row({ runId: 'run-2', repeat: 2 }))
    const lines = readFileSync(csvPath, 'utf8').trim().split('\n')
    expect(lines[0]).toBe(CSV_COLUMNS.join(','))
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain('run-1')
    expect(lines[2]).toContain('run-2')
  })

  it('renders a null score as an empty field', () => {
    appendRow(csvPath, row({ hqi: null }))
    const dataLine = readFileSync(csvPath, 'utf8').trim().split('\n')[1]!
    // hqi is the 13th column (index 12) after `agent` was inserted at 1.
    expect(dataLine.split(',')[12]).toBe('')
  })

  it('quotes a field containing a comma', () => {
    appendRow(csvPath, row({ task: 'Login, then checkout' }))
    expect(readFileSync(csvPath, 'utf8')).toContain('"Login, then checkout"')
  })

  it('readDoneKeys returns the (task, agent, model, repeat) keys, tolerating a quoted task', () => {
    appendRow(csvPath, row({ task: 'Login, x', agent: 'planner', model: 'm1', repeat: 1 }))
    appendRow(csvPath, row({ task: 'Login, x', agent: 'planner', model: 'm1', repeat: 2 }))
    const done = readDoneKeys(csvPath)
    expect(done.has(jobKey('Login, x', 'planner', 'm1', 1))).toBe(true)
    expect(done.has(jobKey('Login, x', 'planner', 'm1', 2))).toBe(true)
    expect(done.has(jobKey('Login, x', 'planner', 'm1', 3))).toBe(false)
  })

  it('readDoneKeys is empty for a non-existent file', () => {
    expect(readDoneKeys(join(dir, 'nope.csv')).size).toBe(0)
  })
})
