/**
 * A test cleaning up what it created, against real Playwright: the cleanup
 * helper the specs import, the streaming reporter forwarding each test's
 * evidence, and the run reading the evidence files once the pass is over.
 *
 * The "app" is a JSON file of record names, so most specs start no
 * browser. Each plays one case: cleaned up, a record it can't find, one
 * the test deleted itself and said so (already gone), a save whose
 * success check failed, a test that failed before it created anything, a
 * remove that errored, a lookup that failed, and a worker that died
 * mid-cleanup. One more drives a real page in a browser, whose delete
 * never finishes, so the cleanup runs past its own time limit while the
 * browser is torn down around it. The helper is written with its limit
 * cut to two seconds, so that case doesn't wait thirty. Another ends on a
 * list still reloading after Search, as an app's list does, and its lookup
 * opens the list and searches for the record itself, as the generator is
 * told to: a lookup on the page the test left reads that list as empty.
 *
 * Each record gets its own time limit. Two specs show it: one whose two
 * records together take longer than one limit, and one whose first lookup
 * runs past its own limit and then fails, while the second record is
 * removed once it has ended.
 *
 * Only the tests on the run's list clean up. One spec still has a cleanup
 * but its test isn't listed, as a saved script whose test another test
 * came to require, and that later test checks its record is still there. A
 * second run, given no list, removes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { CLEANUP_HELPER_SOURCE } from '../runtime.js'
import { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } from '@server/infrastructure/playwright/index.js'
import { ensureNodeModulesLink, streamedResultToTestResult } from '@server/infrastructure/playwright/executor.js'
import { RunCleanups, finishPassCleanups } from '@server/application/pipeline/cleanupEvidence.js'
import { testKeyOf } from '@server/application/pipeline/resultParser.js'
import { cleanupPassKeyFromEnv } from '@server/infrastructure/playwright/cleanupOutcome.js'
import { recordResult } from '@server/application/pipeline/resultDedup.js'
type TestResult = import('@server/types/index.js').TestResult

const RUN_ID = 'run-cleanup-1'
const NO_LIST_RUN_ID = 'run-cleanup-2'
const PROVIDES = 'Create an employee for later tests'
/** The settings a pass ends with, which only the cleanup step for tests
 * other tests need reads: this run lists none. */
const NO_STEP = { request: {}, browserConfig: { type: 'chromium' }, configFile: 'playwright.config.ts', env: {} } as never
let dir: string
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

/** One spec: creates `record` (unless told not to), then cleans up with the
 * given exists and remove bodies. */
const spec = (title: string, body: string, cleanup: { exists?: string; remove?: string } = {}) => `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
import { noteCreateAttempt, noteRemoved, cleanUpAfterTest } from './cleanup'
const STORE = process.env.APP_STORE!
const names = (): string[] => (fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : [])
const save = (n: string[]) => fs.writeFileSync(STORE, JSON.stringify(n))
test.afterEach(async () => {
  await cleanUpAfterTest({
    exists: async (name) => { ${cleanup.exists ?? 'return names().includes(name)'} },
    remove: async (name) => { ${cleanup.remove ?? 'save(names().filter(n => n !== name))'} },
  })
})
test(${JSON.stringify(title)}, async () => {
${body}
})
`

/** The app's employees, for the list page below. */
const employees = new Set<string>()

/** A list page like an app's: Search empties the table, shows "Loading",
 * and fills it in a moment later, as an app's list does while it fetches. */
const LIST_PAGE = `<input type="search" aria-label="Search"><button id="go">Search</button><div id="out"></div>
<script>
const out = document.getElementById('out')
async function search() {
  out.innerHTML = '<p>Loading</p>'
  const q = document.querySelector('input').value
  const names = await (await fetch('/list?q=' + encodeURIComponent(q))).json()
  await new Promise(r => setTimeout(r, 300))
  out.innerHTML = names.length
    ? '<table>' + names.map(n => '<tr><td>' + n + '</td><td><button data-name="' + n + '">Delete</button></td></tr>').join('') + '</table>'
    : '<p>No records found</p>'
}
document.getElementById('go').onclick = search
out.onclick = async (e) => {
  const n = e.target.dataset && e.target.dataset.name
  if (n) { await fetch('/delete?name=' + encodeURIComponent(n)); search() }
}
</script>`

/** A spec that adds `record`, then opens the list and searches for it,
 * ending while the list reloads, and cleans up with the given lookup. */
const listSpec = (title: string, record: string, exists: string) => `import { test } from '@playwright/test'
import { noteCreateAttempt, cleanUpAfterTest } from './cleanup'
const LIST = process.env.APP_URL + 'employees'
test.afterEach(async ({ page }) => {
  const rowOf = (name: string) => page.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) })
  await cleanUpAfterTest({
    exists: ${exists},
    remove: async (name) => { await rowOf(name).getByRole('button', { name: 'Delete' }).click() },
  })
})
test(${JSON.stringify(title)}, async ({ page }) => {
  noteCreateAttempt(${JSON.stringify(record)})
  await page.request.get(process.env.APP_URL + 'add?name=' + ${JSON.stringify(record)})
  await page.goto(LIST)
  await page.getByRole('searchbox', { name: 'Search' }).fill(${JSON.stringify(record)})
  await page.getByRole('button', { name: 'Search' }).click()
})
`

const cases: Record<string, string> = {
  'cleaned.spec.ts': spec('Add a new employee', `  noteCreateAttempt('Casey-1')\n  save([...names(), 'Casey-1'])`),
  'gone.spec.ts': spec('Add a leave type', `  noteCreateAttempt('Leave-1')`),
  'removed.spec.ts': spec('Add and delete a holiday', `  noteCreateAttempt('Hol-1')\n  save([...names(), 'Hol-1'])\n  save(names().filter(n => n !== 'Hol-1'))\n  noteRemoved('Hol-1')`),
  'kept.spec.ts': spec('Add a team', `  noteCreateAttempt('Team-1')\n  save([...names(), 'Team-1'])\n  expect('the success message').toBe('shown')`),
  'early.spec.ts': spec('Add a job title', `  expect('the form').toBe('open')\n  noteCreateAttempt('Job-1')`),
  'remove-errors.spec.ts': spec('Add a location', `  noteCreateAttempt('Place-1')\n  save([...names(), 'Place-1'])`, { remove: `throw new Error('Delete failed: token=abc')` }),
  'lookup-fails.spec.ts': spec('Add a skill', `  noteCreateAttempt('Skill-1')\n  save([...names(), 'Skill-1'])`, { exists: `throw new Error('The list did not load')` }),
  'dies.spec.ts': spec('Add a department', `  noteCreateAttempt('Dept-1')\n  save([...names(), 'Dept-1'])`, { remove: `process.exit(1)` }),
  'two.spec.ts': spec('Add two offices', `  noteCreateAttempt('Office-1')\n  save([...names(), 'Office-1'])\n  noteCreateAttempt('Office-2')\n  save([...names(), 'Office-2'])`),
  'slow-lookup.spec.ts': spec('Add a region', `  noteCreateAttempt('Region-1')\n  save([...names(), 'Region-1'])`, {
    exists: `await new Promise(r => setTimeout(r, 3000)); return names().includes(name)`,
  }),
  // Each lookup takes 0.6 seconds, so each record's cleanup fits in its
  // own 2 seconds but the two together don't fit in one.
  'two-slow.spec.ts': spec('Add two branches', `  noteCreateAttempt('Branch-1')\n  save([...names(), 'Branch-1'])\n  noteCreateAttempt('Branch-2')\n  save([...names(), 'Branch-2'])`, {
    exists: `await new Promise(r => setTimeout(r, 600)); return names().includes(name)`,
  }),
  // The first lookup runs past its own time, then fails, which would read
  // "lookup failed" had it been in time. (One that finds the record late is
  // "Add a region".) Every call is written down, to show what ran and in
  // what order. The test's own limit is short, so it passes only if the
  // cleanup adds time for each record.
  'late-lookup.spec.ts': spec('Add two shifts', `  test.setTimeout(500)\n  noteCreateAttempt('Shift-1')\n  save([...names(), 'Shift-1'])\n  noteCreateAttempt('Shift-2')\n  save([...names(), 'Shift-2'])`, {
    exists: `fs.appendFileSync(STORE + '.calls', 'start ' + name + '\\n')
      try {
        if (name === 'Shift-1') {
          await new Promise(r => setTimeout(r, 3000))
          throw new Error('The list did not load')
        }
        return names().includes(name)
      } finally {
        fs.appendFileSync(STORE + '.calls', 'end ' + name + '\\n')
      }`,
    remove: `fs.appendFileSync(STORE + '.calls', 'remove ' + name + '\\n'); save(names().filter(n => n !== name))`,
  }),
  'search-list.spec.ts': listSpec('Add an employee and search for it', 'Emp-1', `async (name) => {
      await page.goto(LIST)
      await page.getByRole('searchbox', { name: 'Search' }).fill(name)
      await page.getByRole('button', { name: 'Search' }).click()
      await rowOf(name).or(page.getByText('No records found')).first().waitFor()
      return (await rowOf(name).count()) > 0
    }`),
  'provides.spec.ts': spec(PROVIDES, `  noteCreateAttempt('Kept-1')\n  save([...names(), 'Kept-1'])`),
  'reuses-employee.spec.ts': spec('Edit the employee made earlier', `  expect(names()).toContain('Kept-1')`),
  'slow.spec.ts': `import { test, expect } from '@playwright/test'
import { noteCreateAttempt, cleanUpAfterTest } from './cleanup'
test.afterEach(async ({ page }) => {
  await cleanUpAfterTest({
    exists: async (name) => (await page.getByRole('cell', { name, exact: true }).count()) > 0,
    remove: async (name) => {
      await page.getByRole('button', { name: 'Delete ' + name }).click()
      await page.waitForTimeout(60000)
    },
  })
})
test("Add a project", async ({ page }) => {
  await page.goto(process.env.APP_URL!)
  noteCreateAttempt('Proj-1')
  await expect(page.getByRole('cell', { name: 'Proj-1', exact: true })).toBeVisible()
})
`,
}

let results: TestResult[]
let liveCleanups: Record<string, TestResult['cleanup']>
let logged: string[]
let server: http.Server
let noList: { result: TestResult | undefined; left: string[] }
/** The run's record of the first run's cleanups. */
let runCleanups: InstanceType<typeof RunCleanups>

/** Run Playwright in the run folder, not blocking this process, which
 * serves the browser case's page. */
const runPlaywright = (env: Record<string, string>, args: string[] = []) => new Promise<string>((resolve) => {
  const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts', '--workers=1', ...args], { cwd: dir, env: { ...process.env, ...env } })
  let out = ''
  child.stdout.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr.on('data', (d: Buffer) => { out += d.toString() })
  child.on('close', () => resolve(out))
})

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-cleanup-'))
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  const shortLimit = CLEANUP_HELPER_SOURCE.replace(/const CLEANUP_TIME_LIMIT_MS = \d+/, 'const CLEANUP_TIME_LIMIT_MS = 2000')
  expect(shortLimit).not.toBe(CLEANUP_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'cleanup.ts'), shortLimit)
  // The app the browser cases open: the employee list and its calls, and
  // otherwise a page with one record and a delete button.
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://app.test')
    const name = url.searchParams.get('name') ?? ''
    if (url.pathname === '/employees') {
      res.setHeader('content-type', 'text/html')
      res.end(LIST_PAGE)
    } else if (url.pathname === '/list') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify([...employees].filter(n => n.includes(url.searchParams.get('q') ?? ''))))
    } else if (url.pathname === '/add' || url.pathname === '/delete') {
      if (url.pathname === '/add') employees.add(name)
      else employees.delete(name)
      res.end('ok')
    } else {
      res.setHeader('content-type', 'text/html')
      res.end('<table><tr><td>Proj-1</td><td><button>Delete Proj-1</button></td></tr></table>')
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  for (const [file, code] of Object.entries(cases)) fs.writeFileSync(path.join(dir, 'tests', file), code)
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({ baseUrl: 'http://localhost:1', runGroups: [], video: 'off', trace: 'off', screenshot: 'off' }))
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())

  const store = path.join(dir, 'app-store.json')
  // As the run step does: hand the helper the run's list, keep each
  // result's cleanup as it arrives, then read the pass's files once it is
  // over. Every test but the one another test requires is listed.
  const listed = new Set(Object.values(cases).map(c => /test\("([^"]+)"/.exec(c)![1]!).filter(t => t !== PROVIDES))
  const cleanups = new RunCleanups(listed)
  runCleanups = cleanups
  logged = []
  cleanups.writeList(dir, RUN_ID, m => logged.push(m))
  const text = await runPlaywright({ APP_STORE: store, APP_URL: appUrl, OTTOTESTER_RUN_ID: RUN_ID })
  results = []
  liveCleanups = {}
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('TEST_RESULT:')) continue
    const r = streamedResultToTestResult(JSON.parse(line.trim().slice('TEST_RESULT:'.length)), RUN_ID, dir)
    liveCleanups[r.name] = r.cleanup
    recordResult(results, cleanups.arrived(cleanupPassKeyFromEnv({}), r))
  }
  await finishPassCleanups(cleanups, results, dir, RUN_ID, cleanupPassKeyFromEnv({}), NO_STEP, m => logged.push(m))
  if (results.length === 0) throw new Error('Playwright reported nothing:\n' + text)

  // A run whose list was never written, with its own app.
  const noListStore = path.join(dir, 'app-store-2.json')
  const noListCleanups = new RunCleanups(new Set(['Add a new employee']))
  const noListResults: TestResult[] = []
  const noListText = await runPlaywright({ APP_STORE: noListStore, OTTOTESTER_RUN_ID: NO_LIST_RUN_ID }, ['--grep', 'Add a new employee'])
  for (const line of noListText.split('\n')) {
    if (!line.trim().startsWith('TEST_RESULT:')) continue
    recordResult(noListResults, noListCleanups.arrived(cleanupPassKeyFromEnv({}), streamedResultToTestResult(JSON.parse(line.trim().slice('TEST_RESULT:'.length)), NO_LIST_RUN_ID, dir)))
  }
  await finishPassCleanups(noListCleanups, noListResults, dir, NO_LIST_RUN_ID, cleanupPassKeyFromEnv({}), NO_STEP, () => {})
  noList = { result: noListResults[0], left: JSON.parse(fs.readFileSync(noListStore, 'utf8')) }
}, 240_000)

afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
  if (!dir) return
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

const byName = (name: string) => results.find(r => r.name === name)

describe('a test cleaning up after itself in a real Playwright run', () => {
  it('names its spec file in its evidence as its result does, so each pass\'s outcome is kept by test', () => {
    const added = byName('Add a new employee')!
    expect(added.file).toBeTruthy()
    expect(runCleanups.outcomeIn(testKeyOf(dir, added), cleanupPassKeyFromEnv({}))).toBe('cleaned-up')
  })

  it('removes what it created and records "cleaned up", keeping its result', () => {
    expect(byName('Add a new employee')).toMatchObject({ status: 'passed', cleanup: { expected: true, outcome: 'cleaned-up' } })
    expect(byName('Add a new employee')!.cleanup!.unconfirmed).toBeUndefined()
    // The live card saw the same outcome as the test ended.
    expect(liveCleanups['Add a new employee']).toMatchObject({ outcome: 'cleaned-up' })
  })

  it('records "not confirmed" when it can\'t find a record the test never said it removed', () => {
    expect(byName('Add a leave type')!.cleanup).toEqual({
      expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Leave-1', reason: 'not-found' }],
    })
  })

  it('records "already gone" only when the test deleted the record itself and said so', () => {
    expect(byName('Add and delete a holiday')).toMatchObject({ status: 'passed', cleanup: { expected: true, outcome: 'already-gone' } })
    expect(byName('Add and delete a holiday')!.cleanup!.unconfirmed).toBeUndefined()
  })

  it('removes a record whose save\'s success check failed, and the test stays failed', () => {
    expect(byName('Add a team')).toMatchObject({ status: 'failed', cleanup: { outcome: 'cleaned-up' } })
  })

  it('has nothing to clean up when the test failed before it tried to create anything', () => {
    expect(byName('Add a job title')).toMatchObject({ status: 'failed', cleanup: { expected: true } })
    expect(byName('Add a job title')!.cleanup!.outcome).toBeUndefined()
  })

  it('records "not confirmed" with a fixed reason when the remove errors, keeping the test passed and no error text', () => {
    expect(byName('Add a location')).toMatchObject({
      status: 'passed',
      cleanup: { outcome: 'not-confirmed', unconfirmed: [{ record: 'Place-1', reason: 'error' }] },
    })
    expect(JSON.stringify(byName('Add a location'))).not.toContain('token')
  })

  it('records "not confirmed" when the lookup fails', () => {
    expect(byName('Add a skill')!.cleanup).toMatchObject({ outcome: 'not-confirmed', unconfirmed: [{ record: 'Skill-1', reason: 'lookup-failed' }] })
  })

  it('keeps the name of a record whose cleanup died partway, as "not confirmed"', () => {
    const left = { record: 'Dept-1', reason: 'did-not-run' }
    if (byName('Add a department')) {
      expect(byName('Add a department')!.cleanup).toMatchObject({ outcome: 'not-confirmed', unconfirmed: [left] })
    } else {
      expect(logged.join('\n')).toContain('Dept-1')
    }
  })

  it('records "not confirmed" (timed out) when a delete in the browser runs past the limit, and the test stays passed', () => {
    expect(byName('Add a project')).toMatchObject({
      status: 'passed',
      cleanup: { expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Proj-1', reason: 'timed-out' }] },
    })
  })

  it('keeps and removes every record a test noted', () => {
    expect(byName('Add two offices')).toMatchObject({ status: 'passed', cleanup: { expected: true, outcome: 'cleaned-up' } })
    const left: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))
    expect(left).not.toContain('Office-1')
    expect(left).not.toContain('Office-2')
  })

  it('takes no further step once time is up: a lookup still running then never goes on to remove', () => {
    expect(byName('Add a region')!.cleanup).toMatchObject({ outcome: 'not-confirmed', unconfirmed: [{ record: 'Region-1', reason: 'timed-out' }] })
    const left: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))
    expect(left).toContain('Region-1')
  })

  it('gives each record its own time: two records that together take longer than one limit are both removed', () => {
    expect(byName('Add two branches')).toMatchObject({ status: 'passed', cleanup: { expected: true, outcome: 'cleaned-up' } })
    const left: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))
    expect(left).not.toContain('Branch-1')
    expect(left).not.toContain('Branch-2')
  })

  it('moves on once a record runs out of time, after its late lookup ends, and keeps it "timed out" when that lookup fails', () => {
    expect(byName('Add two shifts')).toMatchObject({
      status: 'passed',
      cleanup: { outcome: 'not-confirmed', unconfirmed: [{ record: 'Shift-1', reason: 'timed-out' }] },
    })
    const left: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))
    expect(left).toContain('Shift-1')
    expect(left).not.toContain('Shift-2')
    // The late lookup ended before the next record's began, and no removal
    // followed it.
    const calls = fs.readFileSync(path.join(dir, 'app-store.json.calls'), 'utf8').trim().split('\n')
    expect(calls).toEqual(['start Shift-1', 'end Shift-1', 'start Shift-2', 'end Shift-2', 'remove Shift-2', 'start Shift-2', 'end Shift-2'])
  })

  it('leaves the app with only what couldn\'t be removed, and what a test another test requires made', () => {
    const left: string[] = JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))
    expect(left.sort()).toEqual(['Dept-1', 'Kept-1', 'Place-1', 'Region-1', 'Shift-1', 'Skill-1'])
  })
})

describe('a lookup on a list that reloads after the test', () => {
  it('finds the record when it searches for it itself, removes it, and confirms it is gone', () => {
    expect(byName('Add an employee and search for it')).toMatchObject({ status: 'passed', cleanup: { expected: true, outcome: 'cleaned-up' } })
    expect(employees.has('Emp-1')).toBe(false)
  })
})

describe('a test the run doesn\'t list', () => {
  it('keeps what it made for the tests after it, though its script still has a cleanup', () => {
    expect(byName('Edit the employee made earlier')).toMatchObject({ status: 'passed' })
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'app-store.json'), 'utf8'))).toContain('Kept-1')
  })

  it('leaves no evidence and shows no cleanup', () => {
    expect(byName(PROVIDES)).toMatchObject({ status: 'passed' })
    expect(byName(PROVIDES)!.cleanup).toBeUndefined()
    expect(liveCleanups[PROVIDES]).toBeUndefined()
    expect(logged.join('\n')).not.toContain('Kept-1')
  })
})

describe('a run whose list can\'t be read', () => {
  it('removes nothing, and a test the run expects to clean up reads as "not confirmed"', () => {
    expect(noList.result).toMatchObject({
      status: 'passed',
      cleanup: { expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-1', reason: 'did-not-run' }] },
    })
    expect(noList.left).toEqual(['Casey-1'])
  })
})
