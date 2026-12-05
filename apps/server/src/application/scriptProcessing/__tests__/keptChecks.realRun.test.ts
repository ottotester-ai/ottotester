/**
 * The checks of a migrated test, run in real Playwright on a page where the
 * team's check must fail.
 *
 * The write check reads a script, and what it takes must also fail when the
 * team's test would. So each right way to write one check is run and must
 * fail, and each looser way is run, must pass, and must be refused: a way
 * that passes there and is taken is a hole. The page is wrong while the check
 * stands and right afterwards, as a page that moves on is, so a check that
 * nothing waits for passes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { ensureNodeModulesLink } from '@server/infrastructure/playwright/executor.js'
import { keptTestOfSaved } from '../keptChecks.js'
import { evaluateSpecContract } from '../validation.js'

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 3,
  retries: 0,
  reporter: [['json', { outputFile: 'results.json' }]],
  expect: { timeout: 1000 },
})
`

const TITLE = 'The heading says "Results"'
const KEPT = keptTestOfSaved({
  name: 'T',
  mcpSteps: [{ expect: [{ kind: 'freeform', text: TITLE }] }],
  // As a zip read before the `await` was kept left it.
  sourceChecks: [{ words: TITLE, code: "expect(page.getByRole('heading')).toHaveText('Results')", runs: 'always' }],
})

/** The check as it is shown to the writer. */
const SHOWN = KEPT.checks[0]!.code!
const BARE = SHOWN.replace(/^await /, '')

const step = (body: string) => `await test.step('The heading says "Results"', async () => {\n    ${body}\n  })`
/** A whole script: what is above its test, and what is in it. */
const script = (inside: string, above = '', declare = "test('T', async ({ page }) => {") => `import { test, expect } from '@playwright/test'
${above}
${declare}
  await page.setContent('<h1>Error</h1><p>Wait</p>')
  ${inside}
  await page.setContent('<h1>Results</h1>')
  await page.getByRole('heading').click()
  // Long enough for a check nothing waits for to look at the page again.
  await page.waitForTimeout(400)
})
`

const RIGHT: Record<string, string> = {
  'as it is shown': script(step(SHOWN)),
  'with another way to the element': script(step("await expect(page.locator('h1')).toHaveText('Results')")),
  'returned by the step': script(`await test.step('The heading says "Results"', () => ${BARE})`),
  'in a Promise.all': script(step(`await Promise.all([${BARE}])`)),
  'kept and awaited later': script(step(`const shown = ${BARE}\n    await page.getByText('Wait').waitFor()\n    await shown`)),
  'pushed to a list that is awaited': script(step(`const all: Promise<void>[] = []\n    all.push(${BARE})\n    await Promise.all(all)`)),
  'in a function of its own': script(step('await look(page)'), `const look = async (page: any) => { ${SHOWN} }`),
  'returned by a function of its own': script(step('await look(page)'), `const look = (page: any) => ${BARE}`),
  'handed to a function that awaits it': script(step(`await settle(${BARE})`), 'const settle = async (what: Promise<void>) => { await what }'),
  'in a loop over a list': script(step(`for (const level of [1]) await expect(page.getByRole('heading', { level })).toHaveText('Results')`)),
  'one for each of a list': script(step(`await Promise.all([1].map(async level => { await expect(page.getByRole('heading', { level })).toHaveText('Results') }))`)),
  'tried again': script(step(`await expect(async () => { ${SHOWN} }).toPass({ timeout: 1500 })`)),
  'with what it waits for in a try': script(step(`try { await page.getByText('Wait').waitFor() } catch {}\n    ${SHOWN}`)),
}

const LOOSER: Record<string, string> = {
  'nothing waits for it': script(step(BARE)),
  'nothing waits for it, put after void': script(step(`void ${BARE}`)),
  'kept and never awaited': script(step(`const shown = ${BARE}`)),
  'kept and awaited on a condition': script(step(`const shown = ${BARE}\n    if (await page.getByText('Results').isVisible()) await shown`)),
  'kept and awaited after a way out': script(step(`const shown = ${BARE}\n    if (await page.getByText('Wait').isVisible()) return\n    await shown`)),
  'kept, and its failure caught where it is awaited': script(step(`const shown = ${BARE}\n    try { await shown } catch {}`)),
  'kept, and awaited with others that may fail': script(step(`const shown = ${BARE}\n    await Promise.allSettled([shown])`)),
  'pushed to a list nothing awaits': script(step(`const all: Promise<void>[] = []\n    all.push(${BARE})`)),
  'handed to a function that drops it': script(step(`ignore(${BARE})`), 'const ignore = (what: Promise<void>) => { void what }'),
  'in a forEach': script(step(`[1].forEach(async level => { await expect(page.getByRole('heading', { level })).toHaveText('Results') })`)),
  'in a map nothing awaits': script(step(`[1].map(level => expect(page.getByRole('heading', { level })).toHaveText('Results'))`)),
  'in a function nothing awaits': script(step('look(page)'), `const look = async (page: any) => { ${SHOWN} }`),
  'in a step nothing awaits': script(step(SHOWN).replace('await test.step', 'test.step')),
  'in a then nothing awaits': script(step(`Promise.resolve().then(async () => { ${SHOWN} })`)),
  'not waited for inside what is tried again': script(step(`await expect(async () => { ${BARE} }).toPass()`)),
  'in a function only named': script(step('look'), `const look = async (page: any) => { ${SHOWN} }`),
  'run by a timer': script(step(`setTimeout(async () => { ${SHOWN} }, 600_000)`)),
  'run by a page event': script(step(`page.on('popup', async () => { ${SHOWN} })`)),
  'under a condition': script(step(`if (await page.getByText('Results').isVisible()) { ${SHOWN} }`)),
  'after a way out': script(step(`if (await page.getByText('Wait').isVisible()) return\n    ${SHOWN}`)),
  'in a loop over what the page holds': script(step(`for (const row of await page.getByRole('row').all()) { await expect(row).toBeVisible(); ${SHOWN} }`)),
  'with its failure caught': script(step(`try { ${SHOWN} } catch {}`)),
  'with its failure dropped by a finally': script(step(`try { ${SHOWN} } finally { return }`)),
  'with its failure caught after it': script(step(`${SHOWN}.catch(() => {})`)),
  'with others that may fail': script(step(`await Promise.allSettled([${BARE}])`)),
  'the first of two to end': script(step(`await Promise.race([${BARE}, Promise.resolve()])`)),
  'for another text': script(step("await expect(page.getByRole('heading')).toHaveText('Error')")),
  'for a part of any text': script(step("await expect(page.getByRole('heading')).toContainText('r')")),
  'for anything there': script(step("await expect(page.getByRole('heading')).toBeVisible()")),
  'for not another text': script(step("await expect(page.getByRole('heading')).not.toHaveText('Sorry')")),
  'for a pattern': script(step("await expect(page.getByRole('heading')).toHaveText(/./)")),
  'by a promise, which is always something': script(step("expect(page.getByText('Results').isVisible()).toBeTruthy()")),
  'in a test that skips itself': script(`test.skip(true, 'later')\n  ${step(SHOWN)}`),
  'in a test that is to be fixed': script(step(SHOWN), '', "test.fixme('T', async ({ page }) => {"),
  'in a test that is to fail': script(`test.fail()\n  ${step(SHOWN)}`),
  'in a step that is skipped': script(step(SHOWN).replace('test.step(', 'test.step.skip(')),
}

let dir: string
const green = new Map<string, boolean>()
const refused = new Map<string, string | undefined>()

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-kept-checks-'))
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'))
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), CONFIG)
  const all = Object.entries({ ...RIGHT, ...LOOSER })
  all.forEach(([name, code], i) => {
    const file = path.join(dir, 'tests', `s${String(i).padStart(2, '0')}.spec.ts`)
    fs.writeFileSync(file, code)
    const verdict = evaluateSpecContract(file, { kept: { test: { ...KEPT, signsIn: false }, runsSignedIn: () => false } })
    refused.set(name, verdict.ok ? undefined : verdict.error)
  })

  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
  const run = spawnSync(process.execPath, [cli, 'test'], { cwd: dir, encoding: 'utf8', timeout: 240_000 })
  const reportPath = path.join(dir, 'results.json')
  if (!fs.existsSync(reportPath)) throw new Error('Playwright wrote no report (exit ' + run.status + '):\n' + run.stdout + run.stderr)
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { suites: Array<{ file: string; specs: Array<{ ok: boolean }> }> }
  for (const suite of report.suites) green.set(all[Number(suite.file.slice(1, 3))]![0], suite.specs[0]!.ok)
}, 240_000)

afterAll(async () => {
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('a check that must fail, in a real Playwright run', () => {
  it.each(Object.keys(RIGHT))('fails and is taken, written %s', (name) => {
    expect(green.get(name)).toBe(false)
    expect(refused.get(name)).toBeUndefined()
  })

  it.each(Object.keys(LOOSER))('passes and is refused, written %s', (name) => {
    expect(green.get(name)).toBe(true)
    expect(refused.get(name)).toMatch(/^(?:checks|await|validation): /)
  })
})
