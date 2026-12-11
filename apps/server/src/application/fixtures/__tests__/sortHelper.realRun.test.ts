/**
 * The sort helper on real pages, run by real Playwright the way a run does.
 *
 * The spec is written without its import and passed through
 * `ensureHelperImports`, as the generator's specs are, so this shows the
 * import is added and resolves. The helper files and the spec also go
 * through the generator's real typecheck (`typeCheckSpec`). Then two
 * tests run on a table: one that sorts after a moment, which must pass,
 * and one with a year-202 date out of place, whose failure must name the
 * two rows.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { NUMBER_HELPER_SOURCE, SORT_HELPER_SOURCE } from '../runtime.js'
import { ensureHelperImports } from '@server/application/scriptProcessing/ensureHelperImports.js'
import { ensureNodeModulesLink } from '@server/infrastructure/playwright/executor.js'
import { typeCheckSpec } from '@server/infrastructure/playwright/typeCheck.js'

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  reporter: [['json', { outputFile: 'results.json' }]],
  use: { trace: 'off' },
})
`

const table = (dates: string[]) =>
  '<table><thead><tr><th>Title</th><th>Posted</th></tr></thead><tbody>'
  + dates.map((d, i) => '<tr><td>Post ' + i + '</td><td>' + d + '</td></tr>').join('')
  + '</tbody></table>'

// No import of expectSorted: ensureHelperImports adds it.
const SPEC = `import { test } from '@playwright/test'

test('sorted after a moment', async ({ page }) => {
  await page.setContent(${JSON.stringify(table(['Jan 3, 2026', 'Mar 2, 2026', '']))})
  // The app sorts newest first, 700ms after the page shows.
  await page.evaluate(() => setTimeout(() => {
    const body = document.querySelector('tbody')!
    const rows = Array.from(body.querySelectorAll('tr'))
    body.append(rows[1]!, rows[0]!, rows[2]!)
  }, 700))
  await expectSorted(page.getByRole('row').locator('td:nth-child(2)'), { by: 'date', direction: 'descending', blanks: 'last' })
})

test('out of order', async ({ page }) => {
  await page.setContent(${JSON.stringify(table(['Mar 2, 2026', 'Mar 1, 202', 'Jan 3, 1920']))})
  await expectSorted(page.getByRole('row').locator('td:nth-child(2)'), { by: 'date', direction: 'descending', timeout: 1000 })
})
`

interface ReportStep { title: string; error?: unknown; steps?: ReportStep[] }
interface ReportResult { status: string; errors: Array<{ message?: string }>; steps: ReportStep[] }

let dir: string
let spec: string
const results = new Map<string, ReportResult>()

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-sort-check-'))
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'))
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), CONFIG)
  fs.writeFileSync(path.join(dir, 'tests', 'numbers.ts'), NUMBER_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'sorting.ts'), SORT_HELPER_SOURCE)
  spec = ensureHelperImports(SPEC, 'tests/sort.spec.ts')
  fs.writeFileSync(path.join(dir, 'tests', 'sort.spec.ts'), spec)

  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
  const run = spawnSync(process.execPath, [cli, 'test'], { cwd: dir, encoding: 'utf8', timeout: 120_000 })
  const reportPath = path.join(dir, 'results.json')
  if (!fs.existsSync(reportPath)) {
    throw new Error('Playwright wrote no report (exit ' + run.status + '):\n' + run.stdout + run.stderr)
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    suites: Array<{ specs: Array<{ title: string; tests: Array<{ results: ReportResult[] }> }> }>
  }
  for (const s of report.suites[0]!.specs) results.set(s.title, s.tests[0]!.results[0]!)
}, 150_000)

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

describe('the sort helper in a real run', () => {
  it('has its import added to a spec that calls expectSorted', () => {
    expect(spec).toContain(`import { expectSorted } from './sorting'`)
  })

  it('passes the generator\'s typecheck, helper files and spec alike', async () => {
    for (const file of ['tests/numbers.ts', 'tests/sorting.ts', 'tests/sort.spec.ts']) {
      expect((await typeCheckSpec(dir, file)).diagnostics).toEqual([])
    }
  }, 120_000)

  it('passes once a page that sorts after a moment has sorted, and says so in a step', () => {
    const r = results.get('sorted after a moment')!
    expect(r.status).toBe('passed')
    expect(r.steps.map(s => s.title)).toContain('Sort check passed: 3 cells in descending date order')
  })

  it('fails a table out of order naming the two rows and the values read', () => {
    const r = results.get('out of order')!
    expect(r.status).toBe('failed')
    expect(r.errors[0]!.message).toContain(
      'Rows 2 and 3 are out of descending date order: "Mar 1, 202" comes before "Jan 3, 1920". Values read: "Mar 2, 2026", "Mar 1, 202", "Jan 3, 1920"',
    )
    expect(r.errors[0]!.message).not.toContain('Received: false')
  })
})
