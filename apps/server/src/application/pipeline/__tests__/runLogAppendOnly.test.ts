/**
 * A run's log only ever grows, in one place: `log()`'s push in the
 * orchestrator. The live view numbers lines by their place in the log
 * (`liveProgressFrom`, and `mergeLiveLogs` in the web app), so any other
 * write (an assignment, a splice, a trim, a sort) would make a watching page
 * miss lines or show them twice, with nothing else failing.
 *
 * A source guard over every server file: it finds each write to a `logs`
 * list and allows only the push and the two places that make a new, empty
 * progress. A new write fails here, and the comment at the push says why.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Every server source file that isn't a test. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full)
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : []
  })
}

/** A write to a `logs` list: an assignment, a method that changes it in
 * place, a length set, or a new list in an object. */
const WRITE = /\.logs\s*(?:=(?!=)|\+=)|\.logs\.(?:push|splice|pop|shift|unshift|fill|reverse|sort|copyWithin)\(|\.logs\.length\s*=(?!=)|\blogs:\s*\[/

/** The writes allowed, by file and line text. */
const ALLOWED = [
  ['application/pipeline/orchestrator.ts', 'progress.logs.push(entry)'],
  // A new run's progress, empty, at its start.
  ['application/pipeline/orchestrator.ts', 'logs: [],'],
  // A finished run read back from the database, empty: its lines are saved
  // apart and read by the log routes.
  ['application/pipeline/orchestrator.ts', 'logs: [],'],
]

describe("a run's log only ever grows, in one place", () => {
  it('has no write to a logs list but the push in log() and the two empty starts', () => {
    const found = sourceFiles(SRC).flatMap((file) =>
      fs.readFileSync(file, 'utf-8').split('\n')
        .filter((line) => WRITE.test(line) && !/^\s*(\/\/|\*)/.test(line))
        .map((line) => [path.relative(SRC, file).split(path.sep).join('/'), line.trim()]))
    expect(found).toEqual(ALLOWED)
  })

  it('catches the writes it is there to catch', () => {
    for (const line of ['progress.logs = []', 'progress.logs.splice(0, 10)', 'run.progress.logs.length = 0', 'progress.logs.sort(byTime)', 'Object.assign(p, { logs: [x] })']) {
      expect(WRITE.test(line)).toBe(true)
    }
    expect(WRITE.test('const n = progress.logs.length')).toBe(false)
    expect(WRITE.test('if (progress.logs === x) {}')).toBe(false)
  })
})
