/**
 * Every run log line a tester reads has a stage word and a result word
 * (ADR 0048). A line at info, warn or error level is built with
 * `logRunLine`, which gives it its words; anything else goes at debug.
 *
 * This reads the code that writes to a run's log and fails on a log call
 * at info, warn or error with a plain message. The few files listed below
 * log to the server's console, not a run's log.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join, relative, resolve } from 'path'

const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** The folders whose code writes to a run's log. */
const RUN_LOG_FOLDERS = [
  'application/pipeline',
  'application/agents',
  'application/bi',
  'application/mcp',
  'application/checkpoint',
  'application/fixtures',
  'application/analyzer/signalExtraction',
  'domain/hints/retrieval',
  'domain/testScripts',
]

/** Files whose log goes to the server's console, never a run's log. */
const CONSOLE_ONLY = new Set([
  // The proposer's judge, run by the proposal service.
  'application/agents/auditor/stages/proposer.ts',
  // Seeds the built-in sign-in steps at server start.
  'application/fixtures/seed.ts',
  // The run's analytics rollup: the run passes it no log.
  'application/bi/materialization.ts',
])

/** Lines in code another change owns, given their words there. Each is
 * named by its file and the start of its message. */
const OWNED_ELSEWHERE = [
  ['application/agents/generator.ts', 'Failed to set aside'],
  ['application/agents/generator.ts', 'Failed to record why'],
  ['application/agents/generator.ts', 'Kept ${testCase.file}'],
]

const PLAIN_LINE = /\b([A-Za-z_.]*[lL]og[A-Za-z]*)\??\.?\(\s*(?:progress,\s*)?'(info|warn|error)'\s*,\s*/g

function filesUnder(folder: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__') out.push(...filesUnder(path))
    } else if (name.endsWith('.ts')) {
      out.push(path)
    }
  }
  return out
}

/** The plain log calls at info, warn or error in one file. */
function plainLinesIn(file: string): string[] {
  const rel = relative(src, file).replace(/\\/g, '/')
  const code = readFileSync(file, 'utf-8')
  const plain: string[] = []
  for (const m of code.matchAll(PLAIN_LINE)) {
    if (/RunLine|^console/.test(m[1]!)) continue
    const message = code.slice(m.index! + m[0].length, m.index! + m[0].length + 80).replace(/^[`'"]/, '')
    if (OWNED_ELSEWHERE.some(([f, start]) => f === rel && message.startsWith(start!))) continue
    const line = code.slice(0, m.index).split('\n').length
    plain.push(`${rel}:${line} ${message.split('\n')[0]}`)
  }
  return plain
}

describe('the run log', () => {
  it('gets no plain line at info, warn or error from the code that writes it', () => {
    const plain: string[] = []
    for (const folder of RUN_LOG_FOLDERS) {
      for (const file of filesUnder(join(src, folder))) {
        if (CONSOLE_ONLY.has(relative(src, file).replace(/\\/g, '/'))) continue
        plain.push(...plainLinesIn(file))
      }
    }
    expect(plain).toEqual([])
  })

  it('finds the plain lines in a file that has them', () => {
    // The seed logs to the server's console in plain lines, so this check
    // must find them there.
    expect(plainLinesIn(join(src, 'application/fixtures/seed.ts')).length).toBeGreaterThan(0)
  })
})
