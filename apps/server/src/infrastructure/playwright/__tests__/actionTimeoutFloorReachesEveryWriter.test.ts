/**
 * Code-inspection guard: every writer of a Playwright config supplies the
 * action-timeout floor.
 *
 * The bug this guards against was a value that never arrived —
 * `actionTimeout` had a default and no caller, so the number the operator
 * set never reached the step that used it. The fix reintroduces the same
 * shape one level up: `actionTimeoutFloor` is supplied by callers, so a
 * writer that omits it silently falls back to the historical 10s and the
 * raise stops applying THERE while appearing to work everywhere else.
 *
 * That is invisible to a unit test of the generator, which is passed the
 * floor by the test itself. So this pins the call sites instead: find
 * every `generatePlaywrightConfig({` in the tree and require the floor in
 * its argument. A second writer added later fails here rather than
 * shipping a run whose clicks quietly stop at 10s.
 *
 * Anchored on the CALL, not the identifier: importing the constant proves
 * nothing about passing it.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve, join, relative } from 'path'

const here = dirname(fileURLToPath(import.meta.url))
const SRC = resolve(here, '../../..')

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (entry.endsWith('.ts')) out.push(full)
  }
  return out
}

/** Each `generatePlaywrightConfig({ … })` call in production source, as
 * `file:line` plus the argument text up to the closing `}))`. */
function callSites(): Array<{ where: string; arg: string }> {
  const sites: Array<{ where: string; arg: string }> = []
  for (const file of walk(SRC)) {
    // The generator declares the function; it does not call it.
    if (file.endsWith('configGenerator.ts')) continue
    const text = readFileSync(file, 'utf-8')
    const re = /generatePlaywrightConfig\(\{/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split('\n').length
      const end = text.indexOf('}))', m.index)
      sites.push({
        where: `${relative(SRC, file).replace(/\\/g, '/')}:${line}`,
        arg: text.slice(m.index, end === -1 ? m.index + 2000 : end),
      })
    }
  }
  return sites
}

describe('the action-timeout floor reaches every config writer', () => {
  it('finds the writers, so an empty scan cannot pass by checking nothing', () => {
    // One today, `writeRunConfig`, which every path writes its config
    // through. The assertion is "at least", not "exactly" — a new writer
    // should fail the NEXT test with a useful message, not this one with a
    // count.
    expect(callSites().length).toBeGreaterThanOrEqual(1)
  })

  it('every one passes actionTimeoutFloor', () => {
    const missing = callSites()
      .filter(s => !/actionTimeoutFloor\s*:/.test(s.arg))
      .map(s => s.where)
    expect(missing).toEqual([])
  })

  it('every one passes the shared constant rather than a number', () => {
    // A literal here would be a second declaration of a policy number,
    // which is what `runTimeouts.ts` exists to prevent.
    const literal = callSites()
      .filter(s => /actionTimeoutFloor\s*:\s*\d/.test(s.arg))
      .map(s => s.where)
    expect(literal).toEqual([])
  })
})
