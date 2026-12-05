/**
 * Signing in only for the tests that need it, checked against real
 * Playwright.
 *
 * Whether a failed sign-in stops only the tests behind it is Playwright's
 * doing, from the projects the run step's config writes. So this fills a
 * run folder the way a run does, writes the config with the function every
 * run uses (`writeRunStepConfig`), and runs it. Only the repositories are
 * stood in for. The specs use no page, so no browser starts: each writes
 * its name to a log, and fails when its name is in FAIL.
 *
 * The chain: "Create an employee" provides `employee:exists` and runs as
 * Admin, "Make the employee active" requires it and provides
 * `employee:active`, and "View an employee" and "Terminate an employee"
 * require that. Neither of the last three has a role. "Terminate an
 * employee" asks for its own copy of the chain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { v4 as uuid } from 'uuid'

const data = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  testCaseRepo: {
    findByIds: async (ids: string[]) => data.rows.filter(r => ids.includes(r._id as string)),
    findFixturePlans: async () => data.rows.filter(r => r.type === 'fixture'),
  },
}))

const { writeRunStepConfig, writeSeed, removeSeed, writeMissingPrerequisiteStandIns } = await import('../runArtifacts.js')
const { postProcess, readRunOutcomes, skippedByPrerequisite } = await import('../postProcessor.js')
const { summarizeResults } = await import('../resultDedup.js')
const { resultsReporterSource, STREAMING_REPORTER_CODE } = await import('@server/infrastructure/playwright/index.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')
const { prepareRunFolder } = await import('@server/infrastructure/playwright/testUser.js')
const { narrowedCheckConfigSource } = await import('@server/infrastructure/playwright/configGenerator.js')
const { isSetupTestFile } = await import('@server/infrastructure/playwright/fixtureFilter.js')
const { ensureProvenanceHeader } = await import('@server/domain/testScripts/provenanceHeader.js')
const { bundleSkipRestWorkflow } = await import('@server/domain/testScripts/scriptWriter.js')
const { runSummaryHasFailure } = await import('@ottotester/shared-types')

const VARIANT = 'var-1'
const kebab = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
const row = (name: string, more: Record<string, unknown> = {}) =>
  ({ _id: `tc-${kebab(name)}`, name, type: 'test', workspaceId: 'ws-1', variantId: VARIANT, file: `tests/${kebab(name)}.spec.ts`, dependencies: [], ...more })
const step = (role: string) => row(`Log in as ${role}`, { type: 'fixture', role, file: `tests/_fixtures/${kebab(role)}.spec.ts` })

const CREATE = row('Create an employee', { role: 'Admin', stateId: 'employee:exists' })
const ACTIVATE = row('Make the employee active', { stateId: 'employee:active', dependencies: [CREATE._id] })
const VIEW = row('View an employee', { dependencies: [ACTIVATE._id] })
const TERMINATE = row('Terminate an employee', { dependencies: [ACTIVATE._id], ownCopies: [{ stateId: 'employee:active' }] })
const LEAVE = row('Open a leave period', { type: 'fixture', stateId: 'leave:open', file: 'tests/_fixtures/leave.spec.ts' })

/** A spec that logs its name, then fails when FAIL names it. */
const body = (name: string, before = '') => `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
${before}
test(${JSON.stringify(name)}, () => {
  fs.appendFileSync(process.env.ORDER_LOG!, ${JSON.stringify(name)} + '\\n')
  expect((process.env.FAIL ?? '').split('|')).not.toContain(${JSON.stringify(name)})
})
`

let dir: string
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')
const request = { id: 'run-1', variant: { id: VARIANT, baseUrl: 'http://localhost:1' }, captureTrace: 'off', captureScreenshot: 'off' } as never
const browser = { type: 'chromium', headless: true, timeout: 30_000 } as never

const put = (file: string, source: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), source)
}
/** Save a test and put its spec in the folder, as a run does. */
function add(r: ReturnType<typeof row>, before = '') {
  data.rows.push(r)
  put(r.file as string, ensureProvenanceHeader(body(r.name, before), r._id))
}
const opens = (...roles: string[]) => roles.map(r => `test.use({ storageState: '.auth/${r}.json' })`).join('\n')

interface Ran { order: string[]; statuses: Record<string, string>; projects: string[]; summary: ReturnType<typeof summarizeResults> }

/** Write the run step's config and run the folder once. `statuses` holds
 * every test the report lists, "did not run" for one that never started. */
async function run(opts: { fail?: string[]; only?: string[] } = {}): Promise<Ran> {
  await writeRunStepConfig(dir, request, browser)
  return runAsIs(opts)
}

function runAsIs({ fail = [], only }: { fail?: string[]; only?: string[] } = {}): Ran {
  const log = path.join(dir, 'order.log')
  fs.rmSync(log, { force: true })
  let config = 'playwright.config.ts'
  let reportDir = ''
  if (only) {
    reportDir = path.join('.artifacts', 'check', 'heal-1')
    config = 'playwright.config.check.ts'
    put(config, narrowedCheckConfigSource('playwright.config.ts', reportDir))
  }
  const results = path.join(runOutputDir(dir), reportDir, 'results.json')
  fs.rmSync(results, { force: true })
  const res = spawnSync(process.execPath, [cli(), 'test', `--config=${config}`, ...(only ?? [])], {
    cwd: dir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ORDER_LOG: log, FAIL: fail.join('|') },
  })
  if (!fs.existsSync(results)) throw new Error(`Playwright wrote no report (exit ${res.status}):\n${res.stdout}${res.stderr}`)
  const report = JSON.parse(fs.readFileSync(results, 'utf8'))
  const statuses: Record<string, string> = {}
  const streamed: Array<{ name: string; status: string; setupStep?: boolean }> = []
  const walk = (suite: { specs?: Array<{ title: string; file: string; tests: Array<{ projectName: string; results: Array<{ status: string }> }> }>; suites?: unknown[] }) => {
    for (const s of suite.specs ?? []) {
      for (const t of s.tests) {
        const status = t.results.at(-1)?.status
        const copy = /\(copy for .*\)$/.exec(t.projectName)?.[0]
        statuses[copy ? `${s.title} ${copy}` : s.title] = status ?? 'did not run'
        if (status) streamed.push({ name: s.title, status, ...(isSetupTestFile(path.join(dir, 'tests', s.file), dir) ? { setupStep: true } : {}) })
      }
    }
    for (const child of (suite.suites ?? []) as typeof suite[]) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  return {
    order: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
    statuses,
    projects: report.config.projects.map((p: { name: string }) => p.name),
    summary: summarizeResults(streamed as never),
  }
}
const before = (order: string[], a: string, b: string) => order.indexOf(a) >= 0 && order.indexOf(a) < order.indexOf(b)

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-sign-in-needed-'))
  ensureNodeModulesLink(dir)
  // The output folder the configs write to, as a run's launch makes it.
  prepareRunFolder(dir, null)
  put('streaming-reporter.cjs', STREAMING_REPORTER_CODE)
  put('results-reporter.cjs', resultsReporterSource())
  data.rows = []
  // Every setup step of the variant is in the folder, needed or not.
  for (const role of ['Admin', 'Member']) {
    const s = step(role)
    data.rows.push(s)
    put(s.file as string, ensureProvenanceHeader(`${body(s.name)}`.replace('expect((', `fs.mkdirSync('.auth', { recursive: true })
  fs.writeFileSync('.auth/${role}.json', JSON.stringify({ cookies: [], origins: [] }))
  expect((`), s._id))
  }
  data.rows.push(LEAVE)
  put(LEAVE.file as string, body(LEAVE.name))
}, 60_000)

afterEach(async () => {
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

const SEARCH = row('Search the directory')
const PROFILE = row('Open my profile', { role: 'Member' })
const USERS = row('List the users', { role: 'Admin' })

describe('signing in, in a real Playwright run', () => {
  it('runs no sign-in or data setup step for a test that needs none', async () => {
    add(SEARCH)
    const ran = await run()
    expect(ran.order).toEqual(['Search the directory'])
    expect(ran.statuses).toEqual({ 'Search the directory': 'passed' })
    expect(ran.projects).toEqual(['Chromium'])
    // No sign-in state was saved. (The sign-in state folder itself is made
    // with the output folder, before any test runs.)
    expect(fs.readdirSync(path.join(runOutputDir(dir), '.auth'))).toEqual([])
  }, 120_000)

  it('in a mixed run, a failed sign-in skips its own test only, and the run still reads as failed', async () => {
    add(SEARCH)
    add(PROFILE, opens('Member'))
    expect((await run()).statuses).toEqual({ 'Log in as Member': 'passed', 'Search the directory': 'passed', 'Open my profile': 'passed' })

    const ran = runAsIs({ fail: ['Log in as Member'] })
    expect(ran.statuses).toEqual({ 'Log in as Member': 'failed', 'Search the directory': 'passed', 'Open my profile': 'did not run' })
    expect(ran.summary).toEqual({ total: 1, passed: 1, failed: 0, skipped: 0, setupFailed: 1 })
    expect(runSummaryHasFailure(ran.summary)).toBe(true)
    // A failed sign-in is never named as a prerequisite test that failed.
    const { notRun } = readRunOutcomes(dir)
    expect(notRun.map(t => [t.name, t.blockedBy])).toEqual([['Open my profile', []]])
    expect(skippedByPrerequisite(notRun)).toEqual([])
  }, 180_000)

  it('with two roles, one role\'s failed sign-in leaves the other role\'s tests running', async () => {
    add(PROFILE, opens('Member'))
    add(USERS, opens('Admin'))
    const ran = await run({ fail: ['Log in as Admin'] })
    expect(ran.statuses).toEqual({ 'Log in as Admin': 'failed', 'Log in as Member': 'passed', 'Open my profile': 'passed', 'List the users': 'did not run' })
  }, 120_000)

  it('signs in once for a role several tests and a chain need', async () => {
    add(CREATE, opens('Admin'))
    add(ACTIVATE)
    add(VIEW)
    add(USERS, opens('Admin'))
    const ran = await run()
    expect(ran.order.filter(n => n === 'Log in as Admin')).toHaveLength(1)
    expect(ran.order).not.toContain('Log in as Member')
    expect(ran.order).toHaveLength(5)
    expect(ran.summary).toEqual({ total: 4, passed: 4, failed: 0, skipped: 0 })
  }, 120_000)

  it('signs in before the provider of a test with no role, in its own copy of the chain too', async () => {
    for (const r of [CREATE, ACTIVATE, VIEW, TERMINATE, SEARCH]) add(r, r === CREATE ? opens('Admin') : '')
    const ran = await run()
    expect(ran.order[0] === 'Log in as Admin' || before(ran.order, 'Search the directory', 'Log in as Admin')).toBe(true)
    expect(before(ran.order, 'Log in as Admin', 'Create an employee')).toBe(true)
    expect(before(ran.order, 'Create an employee', 'Make the employee active')).toBe(true)
    expect(before(ran.order, 'Make the employee active', 'View an employee')).toBe(true)
    // Once shared, once in Terminate's own copy; one sign-in for both.
    expect(ran.order.filter(n => n === 'Create an employee')).toHaveLength(2)
    expect(ran.order.filter(n => n === 'Log in as Admin')).toHaveLength(1)
    expect(ran.statuses['Terminate an employee (copy for Terminate an employee)']).toBe('passed')

    // A failed sign-in stops the whole chain and its copy, and nothing else.
    const failed = runAsIs({ fail: ['Log in as Admin'] })
    expect(failed.order.sort()).toEqual(['Log in as Admin', 'Search the directory'])
    expect(Object.entries(failed.statuses).filter(([, s]) => s === 'did not run')).toHaveLength(6)
    expect(readRunOutcomes(dir).notRun.every(t => t.blockedBy.length === 0)).toBe(true)

    // A failed prerequisite is still named, past the sign-in it waited for.
    runAsIs({ fail: ['Create an employee'] })
    const view = readRunOutcomes(dir).notRun.find(t => t.name === 'View an employee')!
    expect(skippedByPrerequisite([view]).map(s => s.reason)).toEqual(['Didn\'t run because "Create an employee" failed, and this test needs it to pass first.'])
  }, 240_000)

  it('runs both sign-ins first for a script that opens two sessions, and every one for a script no one can read', async () => {
    add(row('Approve a request'), "const admin = '.auth/Admin.json'\nconst member = '.auth/Member.json'")
    let ran = await run()
    expect(ran.order).toEqual(['Log in as Admin', 'Log in as Member', 'Approve a request'])

    add(row('Approve a request'), 'const file = `.auth/${process.env.WHO ?? "Member"}.json`\ntest.use({ storageState: file })')
    ran = await run()
    expect(ran.order).toEqual(['Log in as Admin', 'Log in as Member', 'Approve a request'])
  }, 180_000)

  it('runs a data setup step before the test that needs it, and not for one that doesn\'t', async () => {
    add(SEARCH)
    add(row('Cancel a leave request', { dependencies: [LEAVE._id] }))
    const ran = await run()
    expect(before(ran.order, 'Open a leave period', 'Cancel a leave request')).toBe(true)
    fs.rmSync(path.join(dir, 'tests', 'cancel-a-leave-request.spec.ts'))
    expect((await run()).order).toEqual(['Search the directory'])
  }, 180_000)

  it('skips a whole skip-the-rest bundle when a sign-in one member needs fails, and no test outside it', async () => {
    add(SEARCH)
    const members = [row('Open the directory'), row('Edit my profile', { role: 'Member' })]
    data.rows.push(...members)
    const bundle = bundleSkipRestWorkflow({
      suite: { _id: 'suite-1', name: 'My profile', testCaseIds: members.map(m => m._id) },
      scripts: members.map(m => ({ _id: `sc-${m._id}`, testCaseId: m._id, name: m.name, scriptCode: body(m.name) })),
    })
    put(bundle.filename, bundle.code)
    const ran = await run()
    expect(before(ran.order, 'Log in as Member', 'Open the directory')).toBe(true)
    expect(Object.values(ran.statuses)).toEqual(['passed', 'passed', 'passed', 'passed'])

    const failed = runAsIs({ fail: ['Log in as Member'] })
    expect(failed.statuses).toMatchObject({ 'Search the directory': 'passed', 'Open the directory': 'did not run', 'Edit my profile': 'did not run' })
  }, 180_000)

  it('skips only the tests that need a prerequisite with no saved script, and still signs in for the rest', async () => {
    data.rows.push(CREATE)
    writeMissingPrerequisiteStandIns([{ name: CREATE.name, file: CREATE.file as string }], dir)
    add(row('Delete an employee', { dependencies: [CREATE._id] }))
    add(PROFILE, opens('Member'))
    const ran = await run()
    expect(ran.statuses).toMatchObject({ 'Create an employee': 'failed', 'Delete an employee': 'did not run', 'Open my profile': 'passed' })
    expect(skippedByPrerequisite(readRunOutcomes(dir).notRun).map(s => s.name)).toEqual(['Delete an employee'])
  }, 120_000)

  it('checks a healed signed-out test alone with no sign-in, and signs in for a session the heal added', async () => {
    add(SEARCH)
    add(PROFILE, opens('Member'))
    await run()
    expect(runAsIs({ only: [SEARCH.file as string] }).order).toEqual(['Search the directory'])

    put(SEARCH.file as string, ensureProvenanceHeader(body(SEARCH.name, opens('Admin')), SEARCH._id))
    expect((await run({ only: [SEARCH.file as string] })).order).toEqual(['Log in as Admin', 'Search the directory'])
  }, 180_000)
})

describe('a run of setup steps alone, in a real Playwright run', () => {
  it('runs the one it was asked for', async () => {
    await writeRunStepConfig(dir, request, browser, { runTestCaseIds: ['tc-log-in-as-member'] })
    const ran = runAsIs()
    expect(ran.order).toEqual(['Log in as Member'])
    expect(ran.summary).toEqual({ total: 0, passed: 0, failed: 0, skipped: 0 })
  }, 120_000)
})

describe('the seed, in a real Playwright run', () => {
  it('never runs as a test, and a person\'s test called "seed" keeps its result', async () => {
    const seed = row('seed', { file: 'tests/seed.spec.ts' })
    add(seed)
    add(row('seed-list search'))
    writeSeed(dir, 'http://localhost:1/')
    removeSeed(dir)
    const ran = await run()
    expect(ran.statuses).toEqual({ seed: 'passed', 'seed-list search': 'passed' })
    expect(ran.summary).toEqual({ total: 2, passed: 2, failed: 0, skipped: 0 })
    expect(postProcess(dir, uuid()).results.map(r => r.name).sort()).toEqual(['seed', 'seed-list search'])
    expect(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8')).not.toContain('_ottotester-seed')
  }, 120_000)

  it('lists a person\'s test called "seed" that never started, as any other', async () => {
    add(CREATE, opens('Admin'))
    add(row('seed', { file: 'tests/seed.spec.ts', dependencies: [CREATE._id] }))
    await run({ fail: ['Create an employee'] })
    expect(skippedByPrerequisite(readRunOutcomes(dir).notRun).map(s => s.name)).toEqual(['seed'])
  }, 120_000)
})
