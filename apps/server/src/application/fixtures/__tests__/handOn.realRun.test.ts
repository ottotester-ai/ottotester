/**
 * Values handed on between tests, checked against real Playwright (ADR
 * 0041).
 *
 * A prerequisite test and the tests that need it run as separate
 * Playwright projects, and the value travels through a file the spec
 * writes and the server reads. Whether that holds up across the two
 * processes, the folder a run executes in, and a heal check pass is not
 * something a unit test can show. So this runs small specs in a temp
 * folder, the way a run does: the config the run writes, the helper files
 * it writes beside the specs, and `readData` calling the real data route
 * and resolver over HTTP. Only the database reads behind the resolver are
 * stood in for.
 *
 * "Create an employee" provides `employee:exists`: it types in
 * `employeeFirstName`, new each run, and hands on `employeeId`. "Terminate
 * an employee" takes both with `from`. "Rehire an employee" takes
 * `employeeBadge`, which Create declares but never hands on. The specs use
 * no page, so no browser starts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { Server } from 'node:http'

const hoisted = vi.hoisted(() => ({ runDir: '' }))

const create = {
  _id: 'tc-create', name: 'Create an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'employee:exists',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill', freshPerRun: true },
    { key: 'employeeId', source: 'handOn' },
    { key: 'employeeBadge', source: 'handOn' },
  ],
}
const terminate = {
  _id: 'tc-terminate', name: 'Terminate an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeFirstName' } },
    { key: 'employeeId', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeId' } },
  ],
}
const rehire = {
  _id: 'tc-rehire', name: 'Rehire an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1',
  plannedDataFields: [{ key: 'employeeBadge', source: 'fill', from: { stateId: 'employee:exists', key: 'employeeBadge' } }],
}
const cases: Record<string, unknown> = { 'tc-create': create, 'tc-terminate': terminate, 'tc-rehire': rehire }

vi.mock('@server/infrastructure/auth/requireRunToken.js', () => ({
  requireRunToken: (_req: unknown, _res: unknown, next: () => void) => next(),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: async () => ({ _id: '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17', workspaceId: 'ws-1', variantId: 'var-1' }),
  addFileCellSnapshots: async () => undefined,
}))
vi.mock('@server/domain/testCases/index.js', () => ({
  testCaseRepo: {
    findById: async (id: string) => cases[id] ?? null,
    findProviderByStateId: async (_v: string, label: string) => (label === 'employee:exists' ? create : null),
  },
}))
vi.mock('@server/domain/dataBindings/index.js', async () => ({
  ...(await import('@server/domain/dataBindings/readByRuns.js')),
  findAllByTestCaseId: async (_w: string, id: string) =>
    (id === 'tc-create' ? [{ _id: 'b-1', setId: 'set-create', consumption: 'reusable', archived: false, wasOrphaned: false }] : []),
}))
vi.mock('@server/domain/testDataSets/index.js', () => ({
  findById: async () => ({
    _id: 'set-create', workspaceId: 'ws-1', name: 'Create an employee',
    columns: [{ id: 'col-first', name: 'employeeFirstName', type: 'string', system: false, sensitive: false, freshPerRun: true }],
    rows: [{ id: 'row-1', values: { employeeFirstName: 'AutoTestFirst' } }],
  }),
  pickRow: async () => null,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getWorkspaceByIdActive: async () => ({ orgId: 'org-1' }) }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findById: async () => ({ applicationId: 'app-1', workspaceId: 'ws-1' }) }))
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({ appRepoSlug: () => 'org1-app1' }))
// The run executes in its worktree; here, the temp folder.
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({ getWorktreePath: () => hoisted.runDir }))

const express = (await import('express')).default
const { dataRuntimeRouter } = await import('@server/routes/runtime/data.js')
const { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } = await import('@server/infrastructure/playwright/index.js')
const { ensureNodeModulesLink } = await import('@server/infrastructure/playwright/executor.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')
const { prepareRunFolder } = await import('@server/infrastructure/playwright/testUser.js')
const { buildRunGroups } = await import('@server/domain/testCases/stateFixtureGraph.js')
const { FIXTURE_OUTPUT_HELPER_SOURCE, SHARED_SET_HELPER_SOURCE, RUN_PASS_ENV } = await import('../runtime.js')
const { handedOnValueMissingMessage } = await import('@server/application/runs/runtimeDataResolver.js')

const rows = [
  { _id: 'tc-create', name: 'Create an employee', file: 'tests/create-an-employee.spec.ts', stateId: 'employee:exists', dependencies: [] },
  { _id: 'tc-terminate', name: 'Terminate an employee', file: 'tests/terminate-an-employee.spec.ts', dependencies: ['tc-create'] },
  { _id: 'tc-rehire', name: 'Rehire an employee', file: 'tests/rehire-an-employee.spec.ts', dependencies: ['tc-create'] },
]

const SPECS: Record<string, string> = {
  'tests/create-an-employee.spec.ts': `import { test } from '@playwright/test'
import * as fs from 'fs'
import { readData } from './shared-set'
import { writeFixtureOutput } from './fixture-output'
test('Create an employee', async () => {
  const data = await readData('tc-create')
  fs.appendFileSync(process.env.SEEN_LOG!, JSON.stringify({ test: 'create', first: data.employeeFirstName }) + '\\n')
  await writeFixtureOutput('employee:exists', { employeeId: 'E-' + (process.env.OTTOTESTER_RUN_PASS || 'first') })
})
`,
  'tests/terminate-an-employee.spec.ts': `import { test } from '@playwright/test'
import * as fs from 'fs'
import { readData } from './shared-set'
test('Terminate an employee', async () => {
  const data = await readData('tc-terminate')
  fs.appendFileSync(process.env.SEEN_LOG!, JSON.stringify({ test: 'terminate', first: data.employeeFirstName, id: data.employeeId }) + '\\n')
})
`,
  'tests/rehire-an-employee.spec.ts': `import { test } from '@playwright/test'
import { readData } from './shared-set'
test('Rehire an employee', async () => {
  await readData('tc-rehire')
})
`,
}

let dir: string
let server: Server
let backendUrl: string
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

/** Run the folder once, without blocking this process, which serves the
 * data route the specs call. Returns what each test saw and the report. */
async function run(env: Record<string, string> = {}): Promise<{ seen: Array<Record<string, string>>; errors: Record<string, string> }> {
  const log = path.join(dir, 'seen.log')
  fs.rmSync(log, { force: true })
  fs.rmSync(path.join(runOutputDir(dir), 'results.json'), { force: true })
  const out = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts'], {
      cwd: dir,
      env: {
        ...process.env, ...env, SEEN_LOG: log,
        OTTOTESTER_BACKEND_URL: backendUrl, OTTOTESTER_RUN_ID: '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17', OTTOTESTER_RUN_TOKEN: 'tok',
      },
    })
    let text = ''
    child.stdout.on('data', (d: Buffer) => { text += d.toString() })
    child.stderr.on('data', (d: Buffer) => { text += d.toString() })
    child.on('close', () => resolve(text))
  })
  if (!fs.existsSync(path.join(runOutputDir(dir), 'results.json'))) throw new Error('Playwright wrote no report:\n' + out)
  const report = JSON.parse(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8'))
  const errors: Record<string, string> = {}
  const walk = (suite: { specs?: Array<{ title: string; tests: Array<{ results: Array<{ errors?: Array<{ message?: string }> }> }> }>; suites?: unknown[] }) => {
    for (const sp of suite.specs ?? []) {
      const message = sp.tests[0]?.results[0]?.errors?.map(e => e.message ?? '').join('\n') ?? ''
      if (message) errors[sp.title] = message
    }
    for (const child of suite.suites ?? []) walk(child as never)
  }
  for (const suite of report.suites) walk(suite)
  const seen = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  return { seen, errors }
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-hand-on-'))
  hoisted.runDir = dir
  ensureNodeModulesLink(dir)
  // The output folder the configs write to, as a run's launch makes it.
  prepareRunFolder(dir, null)
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  for (const [file, source] of Object.entries(SPECS)) fs.writeFileSync(path.join(dir, file), source)
  fs.writeFileSync(path.join(dir, 'tests', 'fixture-output.ts'), FIXTURE_OUTPUT_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'shared-set.ts'), SHARED_SET_HELPER_SOURCE)
  const { groups, problem } = buildRunGroups(rows)
  expect(problem).toBeUndefined()
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), generatePlaywrightConfig({
    baseUrl: 'http://localhost:1', runGroups: groups, video: 'off', trace: 'off', screenshot: 'off',
  }))
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
  const app = express()
  app.use('/api/runtime/runs', dataRuntimeRouter)
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('values handed on in a real Playwright run', () => {
  it('gives Terminate the name Create typed and the id Create handed on', async () => {
    const { seen, errors } = await run()

    const created = seen.find(s => s.test === 'create')!
    const terminated = seen.find(s => s.test === 'terminate')!
    expect(created.first).toBeTruthy()
    expect(created.first).not.toBe('AutoTestFirst') // new for the run
    expect(terminated).toEqual({ test: 'terminate', first: created.first, id: 'E-first' })
    expect(errors['Terminate an employee']).toBeUndefined()
  }, 120_000)

  it('fails a test whose value was never handed on, naming the prerequisite test and the key', async () => {
    const { errors } = await run()

    expect(errors['Rehire an employee']).toContain(handedOnValueMissingMessage('Create an employee', 'employeeBadge'))
    expect(errors['Rehire an employee']).toContain('(backend returned 424)')
  }, 120_000)

  it('gives a heal check pass that pass\'s own values', async () => {
    const first = await run()
    const heal = await run({ [RUN_PASS_ENV]: 'heal-1' })

    const created = heal.seen.find(s => s.test === 'create')!
    expect(heal.seen.find(s => s.test === 'terminate')).toEqual({ test: 'terminate', first: created.first, id: 'E-heal-1' })
    expect(created.first).not.toBe(first.seen.find(s => s.test === 'create')!.first)
  }, 180_000)
})
