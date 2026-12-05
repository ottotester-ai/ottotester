/**
 * Setting a test up before the generator explores it, against real
 * Playwright (ADR 0041).
 *
 * The setup writes a seed at the test's own file and asks the browser
 * tool to run it under the test's run group project. Which tests that
 * runs, and in which order, as which role, and whether the page stays
 * usable once the seed is gone, is the browser tool's doing, so this runs
 * `setUpForExploration` itself on small specs in a temp folder, the way a
 * run does: the run's config and helper files, a real browser tool
 * session, and the real data resolver over a hand-on file. Only the
 * database reads behind the resolver are stood in for, and a small local
 * page stands in for the app.
 *
 * Two roles sign in through the shared sign-in project, each saving its
 * own session. "Create an employee" runs as Admin and hands on an id made
 * from its pass. "Terminate an employee", being set up, runs as Clerk and
 * takes that id with `from`. "Rehire an employee" shares Terminate's run
 * group and must never run.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { prepareSpecForTestCode } from '@server/infrastructure/playwright/testUser.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

const hoisted = vi.hoisted(() => ({ runDir: '' }))
const RUN_ID = '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17'

const create = {
  _id: 'tc-create', name: 'Create an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'employee:exists',
  plannedDataFields: [{ key: 'employeeId', source: 'handOn' }],
}
const terminate = {
  _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', role: 'clerk',
  plannedDataFields: [{ key: 'employeeId', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeId' } }],
}

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: async () => ({ _id: RUN_ID, workspaceId: 'ws-1', variantId: 'var-1' }),
  addFileCellSnapshots: async () => undefined,
}))
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  testCaseRepo: {
    findById: async (id: string) => ({ 'tc-create': create, 'tc-terminate': terminate } as Record<string, unknown>)[id] ?? null,
    findProviderByStateId: async (_v: string, label: string) => (label === 'employee:exists' ? create : null),
  },
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getWorkspaceByIdActive: async () => ({ orgId: 'org-1' }) }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findById: async () => ({ applicationId: 'app-1', workspaceId: 'ws-1' }) }))
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({ appRepoSlug: () => 'org1-app1' }))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({ getWorktreePath: () => hoisted.runDir }))

const { setUpForExploration } = await import('../generator.js')
const { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } = await import('@server/infrastructure/playwright/index.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')
const { buildRunGroups, signInsBefore } = await import('@server/domain/testCases/stateFixtureGraph.js')
const { setupGroupFor, writeSeed, removeSeed } = await import('@server/application/pipeline/runArtifacts.js')
const { createAgentMcpClient } = await import('../mcpClientFactory.js')
const { FIXTURE_OUTPUT_HELPER_SOURCE } = await import('@server/application/fixtures/runtime.js')
const { handedOnValueMissingMessage } = await import('@server/application/runs/runtimeDataResolver.js')

let dir: string
let server: http.Server

const rows = [
  { _id: 'tc-create', name: 'Create an employee', file: 'tests/create-an-employee.spec.ts', stateId: 'employee:exists', dependencies: [], signIns: ['s-admin'] },
  { _id: 'tc-terminate', name: 'Terminate an employee', file: 'tests/terminate-an-employee.spec.ts', dependencies: ['tc-create'], signIns: ['s-clerk'] },
  { _id: 'tc-rehire', name: 'Rehire an employee', file: 'tests/rehire-an-employee.spec.ts', dependencies: ['tc-create'], signIns: ['s-clerk'] },
]
const steps = [
  { _id: 's-admin', role: 'admin', name: 'Sign in as admin', file: 'tests/_fixtures/sign-in-admin.spec.ts' },
  { _id: 's-clerk', role: 'clerk', name: 'Sign in as clerk', file: 'tests/_fixtures/sign-in-clerk.spec.ts' },
  // Nothing in the chain signs in as this role, so no setup runs it.
  { _id: 's-auditor', role: 'auditor', name: 'Sign in as auditor', file: 'tests/_fixtures/sign-in-auditor.spec.ts' },
]
const run = buildRunGroups(rows, steps)

const signIn = (role: string) => `import { test } from '@playwright/test'
test('Sign in as ${role}', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.setItem('who', '${role}'))
  await page.context().storageState({ path: '.auth/${role}.json' })
})
`
/** The log the specs write, named in full: the browser tool runs them in
 * the output folder, a run in the run folder. */
// In the output folder: behind the fence, test code writes nowhere else.
const ranLog = () => path.join(runOutputDir(dir), 'ran.log')
/** A spec that logs that it ran, as whom and in which pass. */
const logged = (name: string, role: string, body = '') => `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
import { writeFixtureOutput } from './fixture-output'
test.use({ storageState: '.auth/${role}.json' })
test(${JSON.stringify(name)}, async ({ page }) => {
  await page.goto('/')
  const who = await page.evaluate(() => localStorage.getItem('who'))
  fs.appendFileSync(${JSON.stringify(ranLog())}, ${JSON.stringify(name)} + ' as ' + who + ' in ' + process.env.OTTOTESTER_RUN_PASS + '\\n')
  expect(process.env.FAIL_CREATE ?? '').toBe('')
${body}})
`

let savedRuntimePort: string | undefined

beforeAll(async () => {
  server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><body><h1>App</h1></body></html>') })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // Behind the fence (run in the server's image), test code is refused
  // every port this process listens on but the run-key one. This process
  // stands in for the app too, so its port is named as that one.
  savedRuntimePort = process.env.TEST_RUNTIME_PORT
  process.env.TEST_RUNTIME_PORT = String((server.address() as AddressInfo).port)
  dir = await mkdtemp(path.join(tmpdir(), 'otto-explore-setup-'))
  hoisted.runDir = dir
  ensureNodeModulesLink(dir)
  fs.mkdirSync(path.join(dir, 'tests', '_fixtures'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tests/_fixtures/sign-in-admin.spec.ts'), signIn('admin'))
  fs.writeFileSync(path.join(dir, 'tests/_fixtures/sign-in-clerk.spec.ts'), signIn('clerk'))
  fs.writeFileSync(path.join(dir, 'tests/_fixtures/sign-in-auditor.spec.ts'), signIn('auditor'))
  fs.writeFileSync(path.join(dir, 'tests/create-an-employee.spec.ts'), logged('Create an employee', 'admin',
    "  if (!process.env.SKIP_HAND_ON) await writeFixtureOutput('employee:exists', { employeeId: 'E-' + process.env.OTTOTESTER_RUN_PASS })\n"))
  fs.writeFileSync(path.join(dir, 'tests/rehire-an-employee.spec.ts'), logged('Rehire an employee', 'clerk'))
  fs.writeFileSync(path.join(dir, 'tests/fixture-output.ts'), FIXTURE_OUTPUT_HELPER_SOURCE)
  expect(run.problem).toBeUndefined()
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
    baseUrl: base, signIns: run.signIns, runGroups: run.groups, video: 'off', trace: 'off', screenshot: 'off',
  }))
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
}, 60_000)

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  if (savedRuntimePort === undefined) delete process.env.TEST_RUNTIME_PORT
  else process.env.TEST_RUNTIME_PORT = savedRuntimePort
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

let passes = 0
/** One setup of Terminate, with `extraEnv` added to the run's data env. */
function setUp(extraEnv: Record<string, string> = {}) {
  const file = 'tests/terminate-an-employee.spec.ts'
  return setUpForExploration({
    ctx: { runId: RUN_ID, runDir: dir, browserConfig: { type: 'chromium', headless: true, timeout: 60_000 }, authEnv: {} } as never,
    services: {
      dataEnv: async () => ({ OTTOTESTER_RUN_ID: RUN_ID, ...extraEnv }),
      lockedOutRoles: new Set<string>(),
      nextPass: () => `explore-${++passes}`,
    },
    testCase: { _id: 'tc-terminate', name: 'Terminate an employee', role: 'clerk' },
    file,
    group: setupGroupFor(run.groups, file)!,
    namesByFile: new Map(rows.map(r => [r.file, r.name])),
    signInSteps: signInsBefore(run, setupGroupFor(run.groups, file)!.name).map(s => ({ role: s.role!, name: s.stepName, file: s.file })),
    plan: JSON.stringify({ name: 'Terminate an employee', file, steps: [] }),
    log: () => undefined,
  })
}
const ran = () => (fs.existsSync(ranLog()) ? fs.readFileSync(ranLog(), 'utf8').split('\n').filter(Boolean) : [])

describe('opening the start page in a real Playwright run', () => {
  const signInFile = path.join('tests', '_fixtures', 'sign-in-admin.spec.ts')
  const personsTests = ['tests/a-seed-list.spec.ts', 'tests/seed.spec.ts']
  let kept = ''
  beforeAll(() => {
    kept = fs.readFileSync(path.join(dir, signInFile), 'utf8')
    // Every sign-in step is broken, and a person has tests whose file names
    // hold "seed", which the browser tool would pick by itself.
    for (const s of steps) fs.writeFileSync(path.join(dir, s.file), "import { test } from '@playwright/test'\ntest('broken', () => { throw new Error('login is down') })\n")
    for (const file of personsTests) fs.writeFileSync(path.join(dir, file), logged(file, 'admin'))
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
    writeSeed(dir, '/start')
  })
  afterAll(() => {
    removeSeed(dir)
    for (const file of personsTests) fs.rmSync(path.join(dir, file), { force: true })
    for (const s of steps) fs.writeFileSync(path.join(dir, s.file), signIn(s.role))
    expect(fs.readFileSync(path.join(dir, signInFile), 'utf8')).toBe(kept)
  })

  it.each([
    ['planning', 'planner_setup_page', { project: 'Chromium' }],
    ['writing a test that requires nothing', 'generator_setup_page', { project: 'Chromium', plan: '{}' }],
    ['a call that names a person\'s test as its seed', 'planner_setup_page', { project: 'Chromium', seedFile: 'tests/seed.spec.ts' }],
  ])('opens it signed out for %s, running no sign-in step and no person\'s test', async (_case, tool, args) => {
    fs.rmSync(ranLog(), { force: true })
    fs.rmSync(path.join(runOutputDir(dir), '.auth'), { recursive: true, force: true })
    const client = await createAgentMcpClient({ runId: RUN_ID, runDir: dir, browserConfig: { headless: true, timeout: 60_000 }, authEnv: {} } as never)
    try {
      const opened = await client.callTool(tool, args, { timeoutMs: 120_000 })
      expect(opened.content).toMatch(/Paused at end of test/i)
      expect(opened.content).not.toContain('login is down')
      const where = await client.callTool('browser_evaluate', { intent: 'read the page address', function: '() => location.pathname' })
      expect(where.content).toContain('"/start"')
      expect(ran()).toEqual([])
      // No sign-in state was saved. (The browser tool's launch makes the
      // sign-in state folder, empty.)
      expect(fs.readdirSync(path.join(runOutputDir(dir), '.auth'))).toEqual([])
      // The agent is never offered a seed file to name.
      const setupTool = client.getSdkToolSchemas().find(t => t.type === 'function' && t.function.name === tool) as unknown as { function: { parameters: { properties: Record<string, unknown> } } }
      expect(Object.keys(setupTool.function.parameters.properties)).toContain('project')
      expect(Object.keys(setupTool.function.parameters.properties)).not.toContain('seedFile')
    } finally {
      await client.close()
    }
  }, 180_000)
})

describe('setting a test up in a real Playwright run', () => {
  it('runs sign-in and the prerequisite first, pauses on the test\'s own identity, and leaves the file to the generated test', async () => {
    fs.rmSync(ranLog(), { force: true })
    // As the generator does before setting a test up: the file the
    // browser tool will write the test to, made for the test user.
    prepareSpecForTestCode(dir, 'tests/terminate-an-employee.spec.ts', noRunUser)
    const setup = await setUp()
    expect(setup.ok).toBe(true)
    if (!setup.ok) return
    try {
      // The prerequisite ran as its own role, in this setup's pass; the
      // sibling in the seed's run group never ran.
      expect(ran()).toEqual([`Create an employee as admin in ${setup.pass}`])
      // Only the roles its group signs in as.
      expect(fs.readdirSync(path.join(runOutputDir(dir), '.auth')).sort()).toEqual(['admin.json', 'clerk.json'])
      // What the prerequisite handed on in this pass, read for the test.
      expect(setup.values).toEqual({ employeeId: `E-${setup.pass}` })
      // The paused page is signed in as the test's own role.
      const who = await setup.client.callTool('browser_evaluate', { intent: 'read who is signed in', function: "() => localStorage.getItem('who')" })
      expect(who.content).toContain('"clerk"')
      // The seed is gone, and the generated test can be written there: the
      // file the generator made for the browser tool is left, empty.
      const spec = path.join(dir, 'tests/terminate-an-employee.spec.ts')
      expect(fs.existsSync(spec) ? fs.readFileSync(spec, 'utf8') : '').toBe('')
      const code = "import { test } from '@playwright/test'\ntest('Terminate an employee', async () => {})\n"
      const write = await setup.client.callTool('generator_write_test', { fileName: 'tests/terminate-an-employee.spec.ts', code })
      expect(write.isError, JSON.stringify(write).slice(0, 1500)).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'tests/terminate-an-employee.spec.ts'), 'utf8')).toBe(code)
    } finally {
      await setup.client.close()
      fs.rmSync(path.join(dir, 'tests/terminate-an-employee.spec.ts'), { force: true })
    }
  }, 180_000)

  it('keeps 3b\'s reason when the prerequisite passed but handed nothing on in the setup\'s pass', async () => {
    const setup = await setUp({ SKIP_HAND_ON: '1' })
    expect(setup).toEqual({ ok: false, kind: 'generation', reason: handedOnValueMissingMessage('Create an employee', 'employeeId') })
    expect(fs.existsSync(path.join(dir, 'tests/terminate-an-employee.spec.ts'))).toBe(false)
  }, 180_000)

  it('names the prerequisite test that failed, and leaves no seed behind', async () => {
    const setup = await setUp({ FAIL_CREATE: '1' })
    expect(setup).toEqual({
      ok: false,
      kind: 'generation',
      reason: 'The prerequisite test "Create an employee" failed while setting up this test, so it wasn\'t explored.',
    })
    expect(fs.existsSync(path.join(dir, 'tests/terminate-an-employee.spec.ts'))).toBe(false)
  }, 180_000)
})
