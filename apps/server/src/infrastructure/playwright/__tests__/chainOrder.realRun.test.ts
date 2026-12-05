/**
 * Chain order and chain skips, checked against real Playwright (ADR 0041).
 *
 * The run keeps chain order by giving each label its own Playwright
 * project, and each set of Requires another, that depend on each other.
 * Whether Playwright then runs them in order, and skips only the projects
 * below a failure, is Playwright's doing, so this runs the config the
 * generator writes on small specs in a temp folder, the way a run does.
 * The run groups come from `buildRunGroups`, the same builder a run uses.
 *
 * The chain: "Create an employee" provides `employee:exists`, "Make the
 * employee active" requires it and provides `employee:active`, and
 * "Terminate an employee" requires that. An older data setup step under
 * `_fixtures/` provides `leave:pending` for "Cancel a pending leave
 * request". "Search the directory" needs only the sign-in. "Read the help
 * page" needs nothing, and "Publish the draft" needs "Open a draft" with no
 * sign-in. The specs use no page, so no browser starts; each one writes its
 * name to a log, and fails when told to by an environment variable.
 *
 * Every check runs once per browser a run can choose, since each group's
 * project name, the one a report's badges show, names the browser. Then
 * the HTML report is opened in Chromium and its badges read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { BROWSER_TO_PROJECT_NAME, browserGroupProjectName, generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } from '../index.js'
import { chromium, type Browser } from 'playwright'
import { narrowedCheckConfigSource } from '../configGenerator.js'
import { ensureNodeModulesLink } from '../executor.js'
import { buildRunGroups } from '@server/domain/testCases/stateFixtureGraph.js'
import { readRunOutcomes, skippedByPrerequisite } from '@server/application/pipeline/postProcessor.js'
import { MISSING_PREREQUISITE_MESSAGE, writeMissingPrerequisiteStandIns } from '@server/application/pipeline/runArtifacts.js'
import { summarizeResults } from '@server/application/pipeline/resultDedup.js'
import { isSetupTestFile } from '../fixtureFilter.js'
import { runOutputDir } from '../runFolderNames.js'
import { prepareRunFolder } from '../testUser.js'

const signInStep = { _id: 'sign-in', name: 'Sign in as Admin', role: 'Admin', file: 'tests/_fixtures/sign-in.spec.ts' }
const signedIn = { signIns: ['sign-in'] }
const rows = [
  { _id: 'exists', name: 'Create an employee', file: 'tests/create-an-employee.spec.ts', stateId: 'employee:exists', dependencies: ['sign-in'], ...signedIn },
  { _id: 'active', name: 'Make the employee active', file: 'tests/make-the-employee-active.spec.ts', stateId: 'employee:active', dependencies: ['sign-in', 'exists'], ...signedIn },
  { _id: 'terminate', name: 'Terminate an employee', file: 'tests/terminate-an-employee.spec.ts', dependencies: ['sign-in', 'active'], ...signedIn },
  { _id: 'pending', name: 'Make a pending leave request', file: 'tests/_fixtures/leave-pending.spec.ts', stateId: 'leave:pending', dependencies: ['sign-in'], ...signedIn },
  { _id: 'cancel', name: 'Cancel a pending leave request', file: 'tests/cancel-a-pending-leave-request.spec.ts', dependencies: ['sign-in', 'pending'], ...signedIn },
  // Sorts first by file name, so a run in file-name order would run it first too.
  { _id: 'search', name: 'Search the directory', file: 'tests/a-search-the-directory.spec.ts', dependencies: ['sign-in'], ...signedIn },
  // Nothing before it: the browser's own project.
  { _id: 'help', name: 'Read the help page', file: 'tests/read-the-help-page.spec.ts', dependencies: [] },
  // A chain with no sign-in.
  { _id: 'draft', name: 'Open a draft', file: 'tests/open-a-draft.spec.ts', stateId: 'draft:open', dependencies: [] },
  { _id: 'publish', name: 'Publish the draft', file: 'tests/publish-the-draft.spec.ts', dependencies: ['draft'] },
]
const BROWSERS = Object.keys(BROWSER_TO_PROJECT_NAME) as Array<keyof typeof BROWSER_TO_PROJECT_NAME>

/** A spec that logs its name, then fails when `failVar` is set. */
const spec = (name: string, failVar: string) => `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
test(${JSON.stringify(name)}, () => {
  fs.appendFileSync(process.env.ORDER_LOG!, ${JSON.stringify(name)} + '\\n')
  expect(process.env.${failVar} ?? '').toBe('')
})
`

let dir: string
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

/** Run the folder once and return the order the tests ran in. */
function run(env: Record<string, string> = {}): string[] {
  const log = path.join(dir, 'order.log')
  fs.rmSync(log, { force: true })
  fs.rmSync(path.join(runOutputDir(dir), 'results.json'), { force: true })
  const res = spawnSync(process.execPath, [cli(), 'test', '--config=playwright.config.ts'], {
    cwd: dir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env, ORDER_LOG: log },
  })
  if (!fs.existsSync(path.join(runOutputDir(dir), 'results.json'))) {
    throw new Error('Playwright wrote no report (exit ' + res.status + '):\n' + res.stdout + res.stderr)
  }
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
}

const before = (order: string[], a: string, b: string) => order.indexOf(a) >= 0 && order.indexOf(a) < order.indexOf(b)

describe.each(BROWSERS)('in %s', (browser) => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), `otto-chain-order-${browser}-`))
    ensureNodeModulesLink(dir)
    // The output folder the configs write to, as a run's launch makes it.
    prepareRunFolder(dir, null)
    fs.mkdirSync(path.join(dir, 'tests', '_fixtures'), { recursive: true })
    const failVars: Record<string, string> = { exists: 'FAIL_EXISTS', active: 'FAIL_ACTIVE', pending: 'FAIL_PENDING' }
    for (const r of [signInStep, ...rows]) fs.writeFileSync(path.join(dir, r.file), spec(r.name, failVars[r._id] ?? 'FAIL_NONE'))
    const { groups, signIns, problem } = buildRunGroups(rows, [signInStep])
    expect(problem).toBeUndefined()
    fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
      baseUrl: 'http://localhost:1', browser, signIns, runGroups: groups, video: 'off', trace: 'off', screenshot: 'off',
    }))
    fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
    fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
  }, 60_000)

  afterAll(async () => {
    if (!dir) return
    // Remove the link itself first, never recursing through it into the
    // app's real node_modules, then the folder.
    await unlink(path.join(dir, 'node_modules')).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  describe('chain order in a real Playwright run', () => {
    it('runs every test, each prerequisite before the tests that require it', () => {
      const order = run()
      expect(order).toHaveLength(rows.length + 1)
      expect(order[0]).toBe('Sign in as Admin')
      expect(before(order, 'Create an employee', 'Make the employee active')).toBe(true)
      expect(before(order, 'Make the employee active', 'Terminate an employee')).toBe(true)
      expect(before(order, 'Make a pending leave request', 'Cancel a pending leave request')).toBe(true)
      expect(before(order, 'Open a draft', 'Publish the draft')).toBe(true)
      // Totals count the prerequisite tests: every test reported a result,
      // and the run's summary rule counts all but the two setup steps.
      expect(readRunOutcomes(dir).notRun).toEqual([])
      const report = JSON.parse(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8'))
      const specs: Array<{ file: string; tests: Array<{ results: Array<{ status: string }> }> }> = []
      const walk = (suite: { specs?: typeof specs; suites?: unknown[] }) => {
        specs.push(...(suite.specs ?? []))
        for (const child of suite.suites ?? []) walk(child as never)
      }
      for (const suite of report.suites) walk(suite)
      const summary = summarizeResults(specs.map(sp => ({
        status: sp.tests[0].results[0].status === 'passed' ? 'passed' : 'failed',
        setupStep: isSetupTestFile(path.join(dir, 'tests', sp.file), dir),
      })) as never)
      expect(summary).toMatchObject({ total: 8, passed: 8 })
    }, 120_000)

    it('skips only the tests below a failed prerequisite test, and names it as the reason', () => {
      const order = run({ FAIL_ACTIVE: '1' })
      expect(order).not.toContain('Terminate an employee')
      expect(order).toEqual(expect.arrayContaining(['Create an employee', 'Search the directory', 'Cancel a pending leave request', 'Publish the draft']))

      const { notRun } = readRunOutcomes(dir)
      expect(notRun.map(t => t.name)).toEqual(['Terminate an employee'])
      expect(skippedByPrerequisite(notRun)).toEqual([expect.objectContaining({
        name: 'Terminate an employee',
        reason: 'Didn\'t run because "Make the employee active" failed, and this test needs it to pass first.',
      })])
    }, 120_000)

    it('names the test that failed, not the skipped one between, when the chain breaks higher up', () => {
      run({ FAIL_EXISTS: '1' })
      const { notRun } = readRunOutcomes(dir)
      expect(notRun.map(t => t.name).sort()).toEqual(['Make the employee active', 'Terminate an employee'])
      const reasons = skippedByPrerequisite(notRun).map(s => s.reason)
      expect(reasons).toEqual([
        'Didn\'t run because "Create an employee" failed, and this test needs it to pass first.',
        'Didn\'t run because "Create an employee" failed, and this test needs it to pass first.',
      ])
    }, 120_000)

    it('skips only the tests that need a failed data setup step', () => {
      const order = run({ FAIL_PENDING: '1' })
      expect(order).not.toContain('Cancel a pending leave request')
      expect(order).toEqual(expect.arrayContaining(['Terminate an employee', 'Search the directory']))
      expect(readRunOutcomes(dir).notRun.map(t => t.name)).toEqual(['Cancel a pending leave request'])
    }, 120_000)

    it('skips the tests below a prerequisite test with no saved script, whose stand-in fails with a plain reason', () => {
      const file = path.join(dir, 'tests/make-the-employee-active.spec.ts')
      const real = fs.readFileSync(file, 'utf8')
      writeMissingPrerequisiteStandIns([{ name: 'Make the employee active', file: 'tests/make-the-employee-active.spec.ts' }], dir)
      try {
        const order = run()
        expect(order).not.toContain('Terminate an employee')
        expect(order).toContain('Search the directory')
        const report = fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8')
        expect(report).toContain(MISSING_PREREQUISITE_MESSAGE)
        const { notRun } = readRunOutcomes(dir)
        expect(notRun.find(t => t.name === 'Terminate an employee')!.blockedBy).toEqual([{ title: 'Make the employee active' }])
        expect(skippedByPrerequisite(notRun).map(s => s.name)).toEqual(['Terminate an employee'])
      } finally {
        fs.writeFileSync(file, real)
      }
    }, 120_000)
  })

  // The badge on each test in a report is its project's name. The report
  // is opened in Chromium whatever browser the run used, since only the
  // report's page is read, never the tests run.
  describe('the badges in a real Playwright report', () => {
    const plain = BROWSER_TO_PROJECT_NAME[browser]
    const group = (name: string) => browserGroupProjectName(browser, name)
    /** Each test's badge as the run's own report gives it, for the tests
     * the issue's table covers: a plain test, a sign-in step, a test after
     * a sign-in, and a chain with no sign-in. */
    const expected = () => ({
      'Read the help page': plain,
      'Sign in as Admin': group('Sign in as Admin'),
      'Search the directory': group('Signed in as Admin'),
      'Open a draft': group('Provides draft:open'),
      'Publish the draft': group('Requires draft:open'),
    })
    let viewer: Browser
    let projectOf: Map<string, string>
    beforeAll(async () => {
      run()
      const report = JSON.parse(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8'))
      projectOf = new Map()
      const walk = (suite: { specs?: Array<{ title: string; tests: Array<{ projectName: string }> }>; suites?: unknown[] }) => {
        for (const sp of suite.specs ?? []) for (const t of sp.tests) projectOf.set(sp.title, t.projectName)
        for (const child of suite.suites ?? []) walk(child as never)
      }
      for (const suite of report.suites) walk(suite)
      viewer = await chromium.launch()
    }, 120_000)
    afterAll(async () => { await viewer?.close() })

    const openReport = async () => {
      const page = await viewer.newPage()
      await page.goto(`file://${path.join(runOutputDir(dir), 'html-report', 'index.html')}`)
      await page.locator('.test-file-test').first().waitFor()
      return page
    }
    const listed = async (page: Awaited<ReturnType<typeof openReport>>) => new Map(await page.locator('.test-file-test').evaluateAll(rows =>
      rows.map(r => [r.querySelector('.test-file-title')?.textContent ?? '', r.querySelector('.label')?.textContent ?? ''] as [string, string])))

    it('names the browser on every badge, in the report data, on the list and on each test\'s page', async () => {
      for (const [title, badge] of Object.entries(expected())) expect(projectOf.get(title), title).toBe(badge)
      // Every test, not just the table's, ran in a project that names the browser.
      for (const name of projectOf.values()) expect(name === plain || name.startsWith(`${plain} · `), name).toBe(true)
      const page = await openReport()
      try {
        const onList = await listed(page)
        for (const [title, badge] of Object.entries(expected())) {
          expect(onList.get(title), title).toBe(badge)
          await page.locator('.test-file-test .test-file-title', { hasText: title }).click()
          await expect.poll(() => page.locator('.label').allTextContents(), { timeout: 10_000 }).toEqual([badge])
          await page.goBack()
          await page.locator('.test-file-test').first().waitFor()
        }
      } finally {
        await page.close()
      }
    }, 120_000)
  })

  // A heal check of cleanup repairs alone runs only the repaired tests
  // (`runPlaywright`'s `only`). It names their files and relies on Playwright
  // running each one's prerequisite projects in full, and writes its reports
  // to its own folder, so the run's own report stays as the last full pass
  // left it.
  describe('a narrowed check in a real Playwright run', () => {
    it('runs only the named test and the tests it needs first, and leaves the run\'s own report alone', () => {
      // The results reporter, swapped for one that leaves a mark: the check
      // must never run it, since it saves the run's history and totals.
      const marked = path.join(dir, 'results-reporter-ran')
      fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), `module.exports = class { onBegin() { require('fs').writeFileSync(${JSON.stringify(marked)}, '1') } }`)
      run()
      expect(fs.existsSync(marked)).toBe(true)
      fs.rmSync(marked)
      const ownReport = fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8')
      const ownHtml = fs.statSync(path.join(runOutputDir(dir), 'html-report', 'index.html')).mtimeMs
      const reportDir = path.join('.artifacts', 'check', 'heal-1')
      fs.writeFileSync(path.join(dir, 'playwright.config.check.ts'), narrowedCheckConfigSource('playwright.config.ts', reportDir))
      const log = path.join(dir, 'order.log')
      fs.rmSync(log, { force: true })
      const res = spawnSync(process.execPath, [cli(), 'test', '--config=playwright.config.check.ts', 'tests/terminate-an-employee.spec.ts'], {
        cwd: dir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ORDER_LOG: log },
      })
      const checkReport = path.join(runOutputDir(dir), reportDir, 'results.json')
      if (!fs.existsSync(checkReport)) throw new Error('The check wrote no report (exit ' + res.status + '):\n' + res.stdout + res.stderr)

      const order = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
      expect(order).toEqual(['Sign in as Admin', 'Create an employee', 'Make the employee active', 'Terminate an employee'])
      expect(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8')).toBe(ownReport)
      expect(fs.statSync(path.join(runOutputDir(dir), 'html-report', 'index.html')).mtimeMs).toBe(ownHtml)
      expect(fs.existsSync(path.join(runOutputDir(dir), reportDir, 'html-report', 'index.html'))).toBe(true)
      expect(fs.existsSync(marked)).toBe(false)
      expect(readRunOutcomes(dir, checkReport).notRun).toEqual([])
      fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
    }, 120_000)
  })
})
