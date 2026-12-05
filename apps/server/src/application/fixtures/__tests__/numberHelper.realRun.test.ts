/**
 * The number helper's steps, checked against real Playwright.
 *
 * Generated tests call `saved.save(...)` without await, so the helper
 * does not await that save's step either. Where Playwright then puts the
 * step, inside the step that saved even when the save is its last line,
 * or at the top of the test, is Playwright's doing, and the recorder in
 * numberHelper.test.ts cannot show it. So this runs Playwright on a small
 * spec in a temp folder, the way a run does, and reads the step list from
 * both the JSON report and the trace file. That spec reads from stand-in
 * locators, so it needs no browser.
 *
 * A second spec counts rows on real pages: which rows are a table's header
 * is the page's doing, and the check for a result row that the writer is
 * taught is run as it is taught.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import JSZip from 'jszip'
import { NUMBER_HELPER_SOURCE } from '../runtime.js'
import { RESULT_ROW_CHECK } from '@server/application/agents/prompts/playwrightCodeRules.js'
import { ensureNodeModulesLink } from '@server/infrastructure/playwright/executor.js'

const CONFIG = `import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests',
  outputDir: './out',
  workers: 1,
  retries: 0,
  reporter: [['json', { outputFile: 'results.json' }]],
  expect: { timeout: 400 },
  use: { trace: 'on' },
})
`

const SPEC = `import { test } from '@playwright/test'
import { expectNumber, readNumber, savedNumbers } from './numbers'

// Enough of a Locator for readNumber.
const showing = (text: string, count = 1) => ({
  evaluateAll: async () => count,
  first: () => ({ waitFor: async () => undefined, innerText: async () => text }),
}) as any

test('passes', async () => {
  const saved = savedNumbers()
  const total = showing('L1: 4945562 results found.')
  await test.step('Save on the last line', async () => {
    saved.save('implicit OR total', await readNumber(total, 'shown', { pick: 'first' }))
  })
  await test.step('Save, then keep going', async () => {
    saved.save('items', await readNumber(showing('', 2), 'elements'))
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  await test.step('Compare', async () => {
    await expectNumber(() => readNumber(total, 'shown', { pick: 'first' }), 'equals', saved.get('implicit OR total'))
  })
  saved.save('last line of the test', 12.5)
})

test('fails', async () => {
  await test.step('Compare', async () => {
    await expectNumber(async () => 4945560, 'equals', 4945562, { timeout: 300 })
  })
})
`

const RESULT = '<tr><td>Lamp</td><td>12</td></tr>'
const HEADER = '<tr><th>Name</th><th>Price</th></tr>'
const grid = (rows: string) => '<div role="grid"><div role="row"><div role="columnheader">Name</div><div role="columnheader">Price</div></div>' + rows + '</div>'

/** A page, the locator a script counts with, the count it must get, and
 * whether the check for a result row passes there. The check is left out
 * where there is no table, and where a result is marked as a header. */
const ROWS: Array<[what: string, html: string, locator: string, count: number, result?: boolean]> = [
  ['a header and no result', `<table><thead>${HEADER}</thead><tbody></tbody></table>`, "page.getByRole('row')", 0, false],
  ['a header and one result', `<table><thead>${HEADER}</thead><tbody>${RESULT}</tbody></table>`, "page.getByRole('row')", 1, true],
  ['the same, by tag', `<table><thead>${HEADER}</thead><tbody>${RESULT}${RESULT}</tbody></table>`, "page.locator('table tr')", 2, true],
  ['a thead of plain cells', `<table><thead><tr><td>Name</td><td>Price</td></tr></thead><tbody>${RESULT}</tbody></table>`, "page.getByRole('row')", 1, true],
  ['a thead of plain cells and no result', '<table><thead><tr><td>Name</td></tr></thead></table>', "page.getByRole('row')", 0, false],
  ['header cells with no thead', `<table>${HEADER}${RESULT}</table>`, "page.getByRole('row')", 1, true],
  ['header cells with no thead, and no result', `<table>${HEADER}</table>`, "page.locator('tr')", 0, false],
  ['results that each name themselves in a header cell', `<table>${HEADER}<tr><th scope="row">Lamp</th><td>12</td></tr></table>`, "page.getByRole('row')", 1, true],
  ['a result of row headers only', `<table>${HEADER}<tr><th scope="row">Lamp</th></tr></table>`, "page.getByRole('row')", 1, true],
  ['results that each name themselves in a plain header cell', `<table>${HEADER}<tr><th>Lamp</th><td>12</td></tr></table>`, "page.getByRole('row')", 1, true],
  ['a header holding a table', `<table><tr><th>Name</th><th><table><tr><td>Help</td></tr></table></th></tr>${RESULT}</table>`, "page.locator('body > table > tbody > tr')", 1, true],
  ['a grid with no result', grid(''), "page.getByRole('row')", 0, false],
  ['a grid with one result', grid('<div role="row"><div role="rowheader">Lamp</div><div role="gridcell">12</div></div>'), "page.getByRole('row')", 1, true],
  ['a grid whose result is led by a column header', grid('<div role="row"><div role="columnheader">Lamp</div><div role="gridcell">12</div></div>'), "page.getByRole('row')", 1],
  ['rows that are not a table', '<ul><li>Lamp</li><li>Desk</li></ul>', "page.getByRole('listitem')", 2],
  ['a row with no cells', '<div role="table"><div role="row">Lamp</div></div>', "page.getByRole('row')", 1, true],
  ['header cells themselves', `<table>${HEADER}</table>`, "page.getByRole('columnheader')", 2, false],
]

/** One test over every page, since a page each would take a browser context
 * and a trace each. What it found goes to a file. */
const ROWS_SPEC = `import { test, expect, type Page } from '@playwright/test'
import * as fs from 'fs'
import { readNumber } from './numbers'
const PAGES: Array<[html: string, count: (page: Page) => Promise<number>]> = [
${ROWS.map(([, html, locator]) => `  [${JSON.stringify(html)}, page => readNumber(${locator}, 'elements')],`).join('\n')}
]
const resultRow = async (page: Page) => {
  ${RESULT_ROW_CHECK}
}
test.use({ trace: 'off' })
test('counts rows', async ({ page }) => {
  const found = []
  for (const [html, count] of PAGES) {
    await page.setContent(html)
    const rows = await count(page)
    found.push({ rows, check: await resultRow(page).then(() => 'passed', error => String(error.message)) })
  }
  fs.writeFileSync('rows.json', JSON.stringify(found))
})
`

/** A step as both the report and the trace can give it: its title,
 * whether it failed, and the steps inside it. */
interface StepNode { title: string; failed?: true; steps?: StepNode[] }

interface ReportStep { title: string; error?: unknown; steps?: ReportStep[] }
interface ReportResult {
  status: string
  errors: unknown[]
  steps: ReportStep[]
  attachments: Array<{ name: string; path?: string }>
}

function fromReport(steps: ReportStep[]): StepNode[] {
  return steps.map(s => ({
    title: s.title,
    ...(s.error ? { failed: true as const } : {}),
    ...(s.steps?.length ? { steps: fromReport(s.steps) } : {}),
  }))
}

/** The test.step entries of a trace's test.trace file, as a tree. */
async function fromTrace(zipPath: string): Promise<StepNode[]> {
  const zip = await JSZip.loadAsync(fs.readFileSync(zipPath))
  const text = await zip.file('test.trace')!.async('string')
  const events = text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  const nodes = new Map<string, StepNode>()
  const roots: StepNode[] = []
  for (const e of events) {
    if (e.type === 'before' && e.class === 'Test' && e.method === 'test.step') {
      const node: StepNode = { title: e.title as string }
      nodes.set(e.callId as string, node)
      const parent = e.parentId ? nodes.get(e.parentId as string) : undefined
      if (parent) (parent.steps ??= []).push(node)
      else roots.push(node)
    }
    if (e.type === 'after' && e.error) {
      const node = nodes.get(e.callId as string)
      if (node) node.failed = true
    }
  }
  return roots
}

const PASSING_STEPS: StepNode[] = [
  { title: 'Save on the last line', steps: [{ title: 'Saved "implicit OR total": 4,945,562' }] },
  { title: 'Save, then keep going', steps: [{ title: 'Saved "items": 2' }] },
  { title: 'Compare', steps: [{ title: 'Number check passed: 4,945,562 equals 4,945,562' }] },
  { title: 'Saved "last line of the test": 12.5' },
]

const FAILING_STEPS: StepNode[] = [
  {
    title: 'Compare',
    failed: true,
    steps: [{ title: 'Number check failed: Expected the number to equal 4945562, but it was 4945560.', failed: true }],
  },
]

let dir: string
let rows: Array<{ rows: number; check: string }> = []
const results = new Map<string, ReportResult>()

beforeAll(async () => {
  // tmpdir is outside the app tree, like a run's folder on its own mount;
  // the link is how a run reaches @playwright/test from there.
  dir = await mkdtemp(path.join(tmpdir(), 'otto-number-steps-'))
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'))
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), CONFIG)
  fs.writeFileSync(path.join(dir, 'tests', 'numbers.ts'), NUMBER_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'steps.spec.ts'), SPEC)
  fs.writeFileSync(path.join(dir, 'tests', 'rows.spec.ts'), ROWS_SPEC)

  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
  const run = spawnSync(process.execPath, [cli, 'test'], { cwd: dir, encoding: 'utf8', timeout: 120_000 })
  const reportPath = path.join(dir, 'results.json')
  if (!fs.existsSync(reportPath)) {
    throw new Error('Playwright wrote no report (exit ' + run.status + '):\n' + run.stdout + run.stderr)
  }
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as {
    suites: Array<{ specs: Array<{ title: string; tests: Array<{ results: ReportResult[] }> }> }>
  }
  for (const spec of report.suites.flatMap(s => s.specs)) results.set(spec.title, spec.tests[0].results[0])
  rows = JSON.parse(fs.readFileSync(path.join(dir, 'rows.json'), 'utf8'))
}, 120_000)

afterAll(async () => {
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('number steps in a real Playwright run', () => {
  it('puts each save inside the step that made it, even on its last line, and the last save of the test at the top', () => {
    const passing = results.get('passes')!
    expect(passing.status).toBe('passed')
    expect(fromReport(passing.steps)).toEqual(PASSING_STEPS)
  })

  it('records the same steps in the trace file', async () => {
    const trace = results.get('passes')!.attachments.find(a => a.name === 'trace')
    expect(trace?.path).toBeTruthy()
    expect(await fromTrace(trace!.path!)).toEqual(PASSING_STEPS)
  })

  it('marks a failed comparison as a failed step and reports its error once', async () => {
    const failing = results.get('fails')!
    expect(failing.status).toBe('failed')
    expect(failing.errors).toHaveLength(1)
    expect(fromReport(failing.steps)).toEqual(FAILING_STEPS)
    const trace = failing.attachments.find(a => a.name === 'trace')
    expect(await fromTrace(trace!.path!)).toEqual(FAILING_STEPS)
  })
})

describe('counting rows on a real page', () => {
  it.each(ROWS.map(([what, , locator, count], i) => [what, locator, count, i] as const))('%s: %s is %i', (_what, _locator, count, i) => {
    expect(rows[i]!.rows).toBe(count)
  })

  it.each(ROWS.flatMap(([what, , , , result], i) => (result === undefined ? [] : [[what, result, i] as const])))('%s: a result row is found is %s', (_what, found, i) => {
    if (found) expect(rows[i]!.check).toBe('passed')
    // What failed is the check, and not the page.
    else expect(rows[i]!.check).toContain('toBeVisible')
  })
})
