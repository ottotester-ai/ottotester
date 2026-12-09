/**
 * Removing a prerequisite test's data once the pass's tests are done,
 * against real Playwright: the run's chains as the config writes them,
 * the cleanup helper the specs import, the run reading the pass's
 * evidence, and the cleanup step it starts between the two.
 *
 * The "app" is a JSON file of record names, plus a log of what was
 * deleted and in what order, so no spec starts a browser. "Create an
 * employee" provides `employee:exists` to two tests and to "Create a leave
 * request", which provides `leave-request:pending` to one more, and
 * "Terminate an employee" runs its own copy of the employee's chain. The
 * rest each play one case: a prerequisite whose record a test that needs
 * it deletes and says so, one that fails after creating its record, one
 * whose sign-in session is missing when the step runs, and a test that
 * cleans up right after itself.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { CLEANUP_HELPER_SOURCE, DOWNLOAD_HELPER_SOURCE } from '@server/application/fixtures/runtime.js'
import { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } from '@server/infrastructure/playwright/index.js'
import { ensureNodeModulesLink, streamedResultToTestResult } from '@server/infrastructure/playwright/executor.js'
import { cleanupPassKeyFromEnv } from '@server/infrastructure/playwright/cleanupOutcome.js'
import { recordResult } from '@server/application/pipeline/resultDedup.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { RunCleanups, finishPassCleanups } from '../cleanupEvidence.js'
import { readRunChains } from '../runArtifacts.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'
import { prepareRunFolder } from '@server/infrastructure/playwright/testUser.js'
type TestResult = import('@server/types/index.js').TestResult

const RUN_ID = 'run-prerequisite-cleanup-1'
let dir: string
let store: string
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

/** One spec. `body` runs as the test; the cleanup removes a name from the
 * app and logs that it did. `head` goes above the hook. */
const spec = (title: string, body: string, head = '') => `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
import { noteCreateAttempt, noteRemoved, cleanUpAfterTest } from './cleanup'
${head}
const STORE = process.env.APP_STORE!
const names = (): string[] => (fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : [])
const save = (n: string[]) => fs.writeFileSync(STORE, JSON.stringify(n))
test.afterEach(async () => {
  await cleanUpAfterTest({
    exists: async (name) => names().includes(name),
    remove: async (name) => {
      save(names().filter(n => n !== name))
      fs.appendFileSync(STORE + '.deleted', name + '\\n')
    },
  })
})
test(${JSON.stringify(title)}, async () => {
${body}
})
`

/** A test that creates `record`: in its own copy of a chain, a record of
 * that copy's own. */
const creates = (record: string) => `  {
    const copy = test.info().project.metadata?.copy
    const name = copy ? ${JSON.stringify(record)} + '-copy' : ${JSON.stringify(record)}
    noteCreateAttempt(name)
    save([...names(), name])
  }`
const needs = (record: string) => `  {
    const copy = test.info().project.metadata?.copy
    expect(names()).toContain(copy ? ${JSON.stringify(record)} + '-copy' : ${JSON.stringify(record)})
  }`

const specs: Record<string, string> = {
  'create-employee.spec.ts': spec('Create an employee', creates('Emp-1')),
  'update-employee.spec.ts': spec('Update an employee', needs('Emp-1')),
  'terminate-employee.spec.ts': spec('Terminate an employee', needs('Emp-1')),
  'create-leave.spec.ts': spec('Create a leave request', `${needs('Emp-1')}\n${creates('Leave-1')}`),
  'approve-leave.spec.ts': spec('Approve a leave request', needs('Leave-1')),
  'create-contractor.spec.ts': spec('Create a contractor', creates('Con-1')),
  'delete-contractor.spec.ts': spec('Delete the contractor', `  save(names().filter(n => n !== 'Con-1'))\n  noteRemoved('Con-1')`),
  'create-team.spec.ts': spec('Create a team', `${creates('Team-1')}\n  expect('the success message').toBe('shown')`),
  'rename-team.spec.ts': spec('Rename the team', needs('Team-1')),
  'create-location.spec.ts': spec('Create a location', creates('Loc-1'), "test.use({ storageState: '.auth/gone.json' })"),
  'move-location.spec.ts': spec('Move the location', needs('Loc-1')),
  'add-project.spec.ts': spec('Add a project', creates('Proj-1')),
  // A script in a folder under tests/, which imports its helpers from one
  // level up, as the helper imports are written for it.
  'admin/create-department.spec.ts': spec('Create a department', creates('Dept-1')).replace("from './cleanup'", "from '../cleanup'"),
  'staff-department.spec.ts': spec('Staff the department', needs('Dept-1')),
  // A chain split across folders: the branch at the root, the account made
  // for it in a folder. In path order the branch's copy would run first.
  'create-branch.spec.ts': spec('Create a branch', creates('Branch-1')),
  'hr/open-account.spec.ts': spec('Open an account', `${needs('Branch-1')}\n${creates('Acct-1')}`).replace("from './cleanup'", "from '../cleanup'"),
  'close-account.spec.ts': spec('Close the account', needs('Acct-1')),
}

const steps = [{ perform: 'Delete it', expect: [] }]
/** The variant's chains, as the database holds them. */
const provider = (id: string, file: string, name: string, stateId: string, dependencies: string[] = []) => ({
  _id: id, name, type: 'test' as const, stateId, file, dependencies, requires: [], unlinkedRequires: [], fields: [], cleanupSteps: steps,
})
const providers = [
  provider('p-emp', 'tests/create-employee.spec.ts', 'Create an employee', 'employee:exists'),
  provider('p-leave', 'tests/create-leave.spec.ts', 'Create a leave request', 'leave-request:pending', ['p-emp']),
  provider('p-con', 'tests/create-contractor.spec.ts', 'Create a contractor', 'contractor:exists'),
  provider('p-team', 'tests/create-team.spec.ts', 'Create a team', 'team:exists'),
  provider('p-loc', 'tests/create-location.spec.ts', 'Create a location', 'location:exists'),
  provider('p-dept', 'tests/admin/create-department.spec.ts', 'Create a department', 'department:exists'),
  provider('p-branch', 'tests/create-branch.spec.ts', 'Create a branch', 'branch:exists'),
  provider('p-acct', 'tests/hr/open-account.spec.ts', 'Open an account', 'account:open', ['p-branch']),
]
const dependent = (id: string, file: string, name: string, dependencies: string[], ownCopies?: Array<{ stateId: string }>) => ({
  _id: id, name, type: 'test' as const, file, dependencies, ...(ownCopies ? { ownCopies } : {}),
})
const dependents = [
  dependent('d-update', 'tests/update-employee.spec.ts', 'Update an employee', ['p-emp']),
  dependent('d-term', 'tests/terminate-employee.spec.ts', 'Terminate an employee', ['p-emp'], [{ stateId: 'employee:exists' }]),
  dependent('d-approve', 'tests/approve-leave.spec.ts', 'Approve a leave request', ['p-leave']),
  dependent('d-delete', 'tests/delete-contractor.spec.ts', 'Delete the contractor', ['p-con']),
  dependent('d-rename', 'tests/rename-team.spec.ts', 'Rename the team', ['p-team']),
  dependent('d-move', 'tests/move-location.spec.ts', 'Move the location', ['p-loc']),
  dependent('d-staff', 'tests/staff-department.spec.ts', 'Staff the department', ['p-dept']),
  dependent('d-close', 'tests/close-account.spec.ts', 'Close the account', ['p-acct']),
]

let results: TestResult[]
let live: Record<string, TestResult['cleanup']>
let beforeStep: { left: string[]; deleted: string[]; names: string[] }
let logged: string[]
let cleanups: RunCleanups
let afterPass: string[]

const left = (): string[] => JSON.parse(fs.readFileSync(store, 'utf8'))
const deleted = (): string[] => (fs.existsSync(store + '.deleted') ? fs.readFileSync(store + '.deleted', 'utf8').split('\n').filter(Boolean) : [])
const env = () => ({ APP_STORE: store, OTTOTESTER_RUN_ID: RUN_ID })
const passSettings = () => ({
  runUser: noRunUser, request: {} as never,
  browserConfig: { type: 'chromium', headless: true } as never,
  configFile: 'playwright.config.ts',
  env: env(),
})

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-prereq-cleanup-'))
  // The stand-in app's records, in the output folder: behind the fence,
  // test code writes nowhere else.
  store = path.join(runOutputDir(dir), 'app-store.json')
  ensureNodeModulesLink(dir)
  // The output folder the configs write to, as a run's launch makes it.
  prepareRunFolder(dir, null)
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'tests', 'cleanup.ts'), CLEANUP_HELPER_SOURCE.replace(/const CLEANUP_TIME_LIMIT_MS = \d+/, 'const CLEANUP_TIME_LIMIT_MS = 2000'))
  // Every run folder has it: the cleanup step runs through the executor,
  // which adds its download watcher to each spec and refuses a folder
  // without it.
  fs.writeFileSync(path.join(dir, 'tests', 'downloads.ts'), DOWNLOAD_HELPER_SOURCE)
  for (const [file, code] of Object.entries(specs)) {
    fs.mkdirSync(path.dirname(path.join(dir, 'tests', file)), { recursive: true })
    fs.writeFileSync(path.join(dir, 'tests', file), code)
  }

  // The chains as a run reads them, and the config written from them.
  vi.spyOn(testCaseRepo, 'findProvidersWithDependents').mockResolvedValue({ providers, dependents } as never)
  const chains = await readRunChains('v-1', undefined, ['d-term'])
  afterPass = chains.cleansUpAfterPass.map(t => t.name)
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
    baseUrl: 'http://localhost:1', runGroups: chains.groups, video: 'off', trace: 'off', screenshot: 'off',
  }))
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())

  // As the run step does: the list, the pass, then the pass's end.
  cleanups = new RunCleanups(new Set(['Add a project']), chains.cleansUpAfterPass)
  logged = []
  cleanups.writeList(dir, RUN_ID, (level, m) => logged.push(`${level} ${m}`))
  const text = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts', '--workers=1'], { cwd: dir, env: { ...process.env, ...env() } })
    let out = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { out += d.toString() })
    child.on('close', () => resolve(out))
  })
  results = []
  live = {}
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('TEST_RESULT:')) continue
    const r = streamedResultToTestResult(JSON.parse(line.trim().slice('TEST_RESULT:'.length)), RUN_ID, dir)
    if (r.copy === undefined) live[r.name] = r.cleanup
    recordResult(results, cleanups.arrived(cleanupPassKeyFromEnv({}), r))
  }
  if (results.length === 0) {
    const report = path.join(runOutputDir(dir), 'results.json')
    throw new Error('Playwright reported nothing:\n' + text + (fs.existsSync(report) ? JSON.stringify(JSON.parse(fs.readFileSync(report, 'utf8')).errors) : ''))
  }
  beforeStep = { left: left(), deleted: deleted(), names: results.map(r => r.name) }
  await finishPassCleanups(cleanups, results, dir, RUN_ID, cleanupPassKeyFromEnv({}), passSettings(), (level, m) => logged.push(`${level} ${m}`))
}, 240_000)

afterAll(async () => {
  vi.restoreAllMocks()
  if (!dir) return
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

const byName = (name: string) => results.find(r => r.name === name)

describe('the run\'s list of tests that clean up after the pass', () => {
  it('holds the prerequisite tests other tests need, in chain order', () => {
    expect(afterPass).toEqual([
      'Create an employee', 'Create a contractor', 'Create a team', 'Create a location', 'Create a department', 'Create a branch',
      'Create a leave request', 'Open an account',
    ])
  })
})

describe('a prerequisite test\'s data in a real Playwright run', () => {
  it('stays while the tests that need it run, with no warning on the live card', () => {
    expect(beforeStep.left).toEqual(expect.arrayContaining(['Emp-1', 'Emp-1-copy', 'Leave-1', 'Team-1', 'Loc-1']))
    for (const t of ['Update an employee', 'Terminate an employee', 'Create a leave request', 'Approve a leave request']) {
      expect(byName(t)?.status).toBe('passed')
    }
    expect(live['Create an employee']).toBeUndefined()
    expect(live['Create a leave request']).toBeUndefined()
  })

  it('is removed once, after the pass, and the test that made it records "cleaned up"', () => {
    expect(left()).not.toContain('Emp-1')
    expect(deleted().filter(n => n === 'Emp-1')).toHaveLength(1)
    expect(byName('Create an employee')!.cleanup).toMatchObject({ expected: true, outcome: 'cleaned-up' })
    expect(byName('Create an employee')!.cleanup!.unconfirmed).toBeUndefined()
  })

  it('removes a leave request before the employee it was made for', () => {
    const order = deleted()
    expect(order.indexOf('Leave-1')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('Leave-1')).toBeLessThan(order.indexOf('Emp-1'))
    expect(byName('Create a leave request')!.cleanup).toMatchObject({ outcome: 'cleaned-up' })
  })

  it('keeps that order when the two scripts sit in different folders', () => {
    const order = deleted()
    expect(byName('Close the account')?.status).toBe('passed')
    expect(order.indexOf('Acct-1')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('Acct-1')).toBeLessThan(order.indexOf('Branch-1'))
    expect(byName('Open an account')!.cleanup).toMatchObject({ outcome: 'cleaned-up' })
    expect(byName('Create a branch')!.cleanup).toMatchObject({ outcome: 'cleaned-up' })
  })

  it('removes what an own copy of the chain made too', () => {
    expect(beforeStep.left).toContain('Emp-1-copy')
    expect(left()).not.toContain('Emp-1-copy')
  })

  it('removes what a prerequisite in a folder under tests/ made', () => {
    expect(beforeStep.left).toContain('Dept-1')
    expect(byName('Staff the department')?.status).toBe('passed')
    expect(left()).not.toContain('Dept-1')
    expect(byName('Create a department')!.cleanup).toMatchObject({ expected: true, outcome: 'cleaned-up' })
  })

  it('reads "already gone" when a test that needs it deleted the record and said so', () => {
    expect(byName('Delete the contractor')?.status).toBe('passed')
    expect(byName('Create a contractor')!.cleanup).toMatchObject({ expected: true, outcome: 'already-gone' })
    expect(byName('Create a contractor')!.cleanup!.unconfirmed).toBeUndefined()
  })

  it('still removes the record of a prerequisite that failed after creating it, and keeps every result', () => {
    expect(byName('Create a team')).toMatchObject({ status: 'failed', cleanup: { outcome: 'cleaned-up' } })
    expect(byName('Rename the team')?.status).not.toBe('passed')
    expect(left()).not.toContain('Team-1')
  })

  it('never signs in again: a missing session leaves the record, "not confirmed", and says why', () => {
    expect(left()).toContain('Loc-1')
    expect(byName('Create a location')!.cleanup).toMatchObject({
      outcome: 'not-confirmed', unconfirmed: [{ record: 'Loc-1', reason: 'did-not-run' }],
    })
    expect(logged.join('\n')).toContain("warn run · error · test: Create a location · couldn't remove what it made: its sign-in from this run is missing")
  })

  it('adds no result and no count: the cleanup step is not a test', () => {
    expect(results.map(r => r.name).filter(n => n.startsWith('Clean up after'))).toEqual([])
    expect(results.map(r => r.name)).toEqual(beforeStep.names)
  })

  it('leaves alone a test that cleans up right after itself', () => {
    expect(byName('Add a project')!.cleanup).toMatchObject({ expected: true, outcome: 'cleaned-up' })
    expect(beforeStep.deleted).toContain('Proj-1')
    expect(deleted().filter(n => n === 'Proj-1')).toHaveLength(1)
  })

  it('leaves no cleanup copy behind', () => {
    const files = fs.readdirSync(path.join(dir, 'tests'), { recursive: true }).map(String)
    expect(files.filter(f => path.basename(f).startsWith('_cleanup-'))).toEqual([])
  })

  it('removes nothing twice: read again, a pass runs no step, and a later step takes only what still waits', async () => {
    const before = deleted()
    await finishPassCleanups(cleanups, results, dir, RUN_ID, cleanupPassKeyFromEnv({}), passSettings(), () => {})
    expect(deleted()).toEqual(before)

    // One more waiting record of the test's, beside the ones already removed.
    fs.writeFileSync(store, JSON.stringify([...left(), 'Emp-2']))
    const passDir = path.join(runOutputDir(dir), '.artifacts', 'cleanup', RUN_ID, 'first')
    fs.writeFileSync(path.join(passDir, 'late-1.json'), JSON.stringify({ testId: 'late-1', title: 'Create an employee', records: [{ record: 'Emp-2', later: true }] }))
    await finishPassCleanups(cleanups, results, dir, RUN_ID, cleanupPassKeyFromEnv({}), passSettings(), () => {})
    expect(deleted()).toEqual([...before, 'Emp-2'])
    expect(byName('Create an employee')!.cleanup).toMatchObject({ expected: true, outcome: 'cleaned-up' })
    expect(byName('Create an employee')!.cleanup!.unconfirmed).toBeUndefined()
  }, 120_000)
})
