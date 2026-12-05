/**
 * Own copies of a prerequisite chain, checked against real Playwright (ADR
 * 0041).
 *
 * "Create an employee" provides `employee:exists`: it types in a first name
 * (new each run) and a city, and hands on an id it makes up from the copy
 * it ran in. "Terminate an employee" asks for its own copy with Houston as
 * the city, "Update an employee" asks for its own copy with no details, and
 * "Rehire an employee" shares the chain. Each reads the name, city and id
 * with `from`. "Fire an employee" also asks for its own copy but is not in
 * this run, so it must cause no extra run.
 *
 * Everything a run uses runs for real: the run groups from `readRunChains`
 * and the config the run writes, the helper files beside the specs,
 * `readData` calling the real data route and resolver over HTTP, both
 * reporters, the results reporter saving through the real results route
 * over HTTP, the run's result merge, the skip records and the failure
 * parser. Only the database reads behind them, and the two saves behind
 * the results route, are stood in for: each save is recorded instead of
 * written. The specs use no page, so a run starts no browser.
 *
 * The last part sets tests up as the generator does before exploring them:
 * `setUpForExploration` with a real browser tool session, under the group
 * the config was written from, and the real explore-value read.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { Server } from 'node:http'
import { resultKeyOf } from '@server/infrastructure/playwright/resultKey.js'
import { browserGroupProjectName } from '@server/infrastructure/playwright/configGenerator.js'

/** A save the results reporter sent, as the results route handed it on. */
interface MongoWrite { model: string; filter: { testName?: string }; update: { $set: Record<string, any>; $unset?: Record<string, 1> } }
const hoisted = vi.hoisted(() => ({ runDir: '', writes: [] as MongoWrite[] }))
const RUN_ID = '3f2b9c1e-5d4a-4e7b-9a1c-2b8d6e0f4a17'

const from = (key: string) => ({ key, source: 'fill', from: { stateId: 'employee:exists', key } })
const reads = [from('employeeFirstName'), from('city'), from('employeeId')]
const create = {
  _id: 'tc-create', name: 'Create an employee', type: 'test', workspaceId: 'ws-1', variantId: 'var-1', stateId: 'employee:exists', dependencies: [],
  file: 'tests/create-an-employee.spec.ts',
  plannedDataFields: [{ key: 'employeeFirstName', source: 'fill', freshPerRun: true }, { key: 'city', source: 'fill' }, { key: 'employeeId', source: 'handOn' }],
}
const dependent = (id: string, name: string, ownCopies?: Array<{ stateId: string; details?: Array<{ stateId: string; key: string; value: string }> }>) => ({
  _id: id, name, type: 'test', workspaceId: 'ws-1', variantId: 'var-1', dependencies: ['tc-create'], file: `tests/${id.slice(3)}-an-employee.spec.ts`,
  plannedDataFields: reads, ...(ownCopies ? { ownCopies } : {}),
})
const terminate = dependent('tc-terminate', 'Terminate an employee', [{ stateId: 'employee:exists', details: [{ stateId: 'employee:exists', key: 'city', value: 'Houston' }] }])
const update = dependent('tc-update', 'Update an employee', [{ stateId: 'employee:exists' }])
const rehire = dependent('tc-rehire', 'Rehire an employee')
const fire = dependent('tc-fire', 'Fire an employee', [{ stateId: 'employee:exists' }])
const cases: Record<string, unknown> = Object.fromEntries([create, terminate, update, rehire, fire].map(c => [c._id, c]))
const providerRow = { _id: 'tc-create', name: 'Create an employee', type: 'test', stateId: 'employee:exists', file: create.file, dependencies: [], requires: [], fields: [] }

vi.mock('@server/infrastructure/auth/requireRunToken.js', () => ({
  // As the real gate leaves a checked request: the run, its workspace and variant.
  requireRunToken: (req: { params: { runId?: string }; runId?: string; workspaceId?: string; variantId?: string }, _res: unknown, next: () => void) => {
    req.runId = req.params.runId
    req.workspaceId = 'ws-1'
    req.variantId = 'var-1'
    next()
  },
}))
// The results route's two saves record what reached them, in order.
vi.mock('@server/domain/testExecutions/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  saveExecution: async (_scope: unknown, save: { filter: MongoWrite['filter']; update: MongoWrite['update'] }) => {
    hoisted.writes.push({ model: 'TestExecution', filter: save.filter, update: save.update })
  },
  saveRunTotals: async (_scope: unknown, save: { update: MongoWrite['update'] }) => {
    hoisted.writes.push({ model: 'RunExecutionSummary', filter: {}, update: save.update })
  },
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: async () => ({ _id: RUN_ID, workspaceId: 'ws-1', variantId: 'var-1' }),
  addFileCellSnapshots: async () => undefined,
}))
vi.mock('@server/domain/testCases/index.js', async (importOriginal) => ({
  // The real label rules, for the generator's setup; only the reads are stood in for.
  ...(await importOriginal<Record<string, unknown>>()),
  testCaseRepo: {
    findById: async (id: string) => cases[id] ?? null,
    findProviderByStateId: async (_v: string, label: string) => (label === 'employee:exists' ? create : null),
    findProvidersForVariant: async () => [providerRow],
    findProvidersWithDependents: async () => ({ providers: [providerRow], dependents: [terminate, update, rehire, fire] }),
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
    columns: [
      { id: 'col-first', name: 'employeeFirstName', type: 'string', system: false, sensitive: false, freshPerRun: true },
      { id: 'col-city', name: 'city', type: 'string', system: false, sensitive: false },
    ],
    rows: [{ id: 'row-1', values: { employeeFirstName: 'AutoTestFirst', city: 'Austin' } }],
  }),
  pickRow: async () => null,
}))
vi.mock('@server/domain/workspaces/workspaceRepository.js', () => ({ getWorkspaceByIdActive: async () => ({ orgId: 'org-1' }) }))
vi.mock('@server/domain/variants/variantRepository.js', () => ({ findById: async () => ({ applicationId: 'app-1', workspaceId: 'ws-1' }) }))
vi.mock('@server/infrastructure/git/canonicalNames.js', () => ({ appRepoSlug: () => 'org1-app1' }))
vi.mock('@server/infrastructure/git/stateLayout.js', () => ({ getWorktreePath: () => hoisted.runDir }))

const express = (await import('express')).default
const { dataRuntimeRouter } = await import('@server/routes/runtime/data.js')
const { resultsRuntimeRouter } = await import('@server/routes/runtime/results.js')
const { generatePlaywrightConfig, resultsReporterSource, STREAMING_REPORTER_CODE } = await import('@server/infrastructure/playwright/index.js')
const { ensureNodeModulesLink, streamedResultToTestResult, RUN_PROJECTS_FILE } = await import('@server/infrastructure/playwright/executor.js')
const { runOutputDir } = await import('@server/infrastructure/playwright/runFolderNames.js')
const { prepareRunFolder } = await import('@server/infrastructure/playwright/testUser.js')
const { readRunChains, setupGroupFor } = await import('@server/application/pipeline/runArtifacts.js')
/** The run groups a config writer gets, with own copies for `copiesFor`. */
const runGroupsFor = async (copiesFor: string[]) => (await readRunChains('var-1', undefined, copiesFor)).groups
const { setUpForExploration } = await import('@server/application/agents/generator.js')
const { planResumePass } = await import('@server/application/pipeline/resumeBatch.js')
type RunGroup = import('@server/domain/testCases/stateFixtureGraph.js').RunGroup
const { postProcess, readRunOutcomes, recordNotStartedCopies, skippedByPrerequisite } = await import('@server/application/pipeline/postProcessor.js')
const { parseFailuresFromResultsJson } = await import('@server/application/pipeline/resultParser.js')
const { hasCopyOutcome, recordResult, summarizeResults } = await import('@server/application/pipeline/resultDedup.js')
const { FIXTURE_OUTPUT_HELPER_SOURCE, SHARED_SET_HELPER_SOURCE, RUN_PASS_ENV } = await import('@server/application/fixtures/runtime.js')
type TestResult = import('@server/types/index.js').TestResult

const RUN_TESTS = ['tc-create', 'tc-terminate', 'tc-update', 'tc-rehire']

const createSpec = `import { test, expect } from '@playwright/test'
import * as fs from 'fs'
import { readData } from './shared-set'
import { writeFixtureOutput } from './fixture-output'
test('Create an employee', async () => {
  const copy = (test.info().project.metadata as { copy?: string }).copy ?? 'shared'
  const data = await readData('tc-create')
  fs.appendFileSync(process.env.SEEN_LOG!, JSON.stringify({ test: 'create', copy, first: data.employeeFirstName, city: data.city }) + '\\n')
  expect((process.env.FAIL_CREATE_IN ?? '').split(',')).not.toContain(copy)
  await writeFixtureOutput('employee:exists', { employeeId: 'E-' + copy + '-' + (process.env.OTTOTESTER_RUN_PASS || 'first') })
})
`
const dependentSpec = (id: string, name: string) => `import { test } from '@playwright/test'
import * as fs from 'fs'
import { readData } from './shared-set'
test(${JSON.stringify(name)}, async () => {
  const data = await readData(${JSON.stringify(id)})
  fs.appendFileSync(process.env.SEEN_LOG!, JSON.stringify({ test: ${JSON.stringify(id.slice(3))}, first: data.employeeFirstName, city: data.city, id: data.employeeId }) + '\\n')
})
`

let dir: string
let server: Server
let backendUrl: string
let configText: string
/** The run groups the config was written from. */
let groups: RunGroup[]

/** The environment every pass, run or setup, gives the specs. */
const runEnv = (seenLog: string): Record<string, string> => ({
  SEEN_LOG: seenLog,
  OTTOTESTER_BACKEND_URL: backendUrl, OTTOTESTER_RUN_ID: RUN_ID, OTTOTESTER_RUN_TOKEN: 'tok',
  OTTOTESTER_WORKSPACE_ID: 'ws-1', OTTOTESTER_VARIANT_ID: 'var-1', OTTOTESTER_RUN_TYPE: 'replay',
  OTTOTESTER_MANIFEST_PATH: path.join(dir, 'manifest.json'),
})
const seenIn = (log: string): Array<Record<string, string>> =>
  (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
const cli = () => path.join(path.dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')), 'cli.js')

interface Pass {
  seen: Array<Record<string, string>>
  /** The run's own results, as the orchestrator builds them from the streaming reporter. */
  results: TestResult[]
  /** The last document the results reporter wrote for each test, and its run summary. */
  docs: Map<string, Record<string, any>>
  summary: Record<string, any>
}

/** Run the folder once, as a pass of a run does, without blocking this
 * process, which serves the data route the specs call. */
async function run(env: Record<string, string> = {}): Promise<Pass> {
  const log = path.join(runOutputDir(dir), 'seen.log')
  for (const f of [log, path.join(runOutputDir(dir), 'results.json')]) fs.rmSync(f, { force: true })
  hoisted.writes.length = 0
  const results: TestResult[] = []
  const out = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [cli(), 'test', '--config=playwright.config.ts'], {
      cwd: dir,
      env: { ...process.env, ...env, ...runEnv(log) },
    })
    let text = ''
    child.stdout.on('data', (d: Buffer) => { text += d.toString() })
    child.stderr.on('data', (d: Buffer) => { text += d.toString() })
    child.on('close', () => resolve(text))
  })
  if (!fs.existsSync(path.join(runOutputDir(dir), 'results.json'))) throw new Error('Playwright wrote no report:\n' + out)
  for (const line of out.split('\n')) {
    if (line.trim().startsWith('TEST_RESULT:')) recordResult(results, streamedResultToTestResult(JSON.parse(line.trim().slice('TEST_RESULT:'.length)), RUN_ID, dir))
  }
  // As the orchestrator and the heal check do once a pass ends.
  recordNotStartedCopies(results, dir, RUN_ID)
  const writes = [...hoisted.writes]
  const docs = new Map<string, Record<string, any>>()
  let summary: Record<string, any> = {}
  for (const w of writes) {
    // Merged as Mongo applies an upsert, so a field an earlier write left
    // behind would show.
    if (w.model === 'TestExecution') {
      const doc = { ...docs.get(w.filter.testName!), ...w.update.$set }
      for (const key of Object.keys(w.update.$unset ?? {})) delete doc[key]
      docs.set(w.filter.testName!, doc)
    }
    else summary = w.update.$set
  }
  return { seen: seenIn(log), results, docs, summary }
}

/** A group's project as the run's config names it, in the browser these runs use. */
const project = (group: string) => browserGroupProjectName('chromium', group)
const terminateCopyProject = project('Provides employee:exists (copy for Terminate an employee)')
const updateCopyProject = project('Provides employee:exists (copy for Update an employee)')

/** One execution's own folder and trace, as the last report lists them,
 * with the output folder they are read under. */
function evidenceOf(title: string, projectName: string): { root?: string; dir?: string; tracePath?: string } {
  const report = JSON.parse(fs.readFileSync(path.join(runOutputDir(dir), 'results.json'), 'utf8'))
  const specs: any[] = []
  const walk = (suites: any[]) => { for (const s of suites) { specs.push(...(s.specs ?? [])); walk(s.suites ?? []) } }
  walk(report.suites ?? [])
  // Each project's run of a test is its own entry in the report.
  const execution = specs.filter(s => s.title === title).flatMap(s => s.tests).find((t: any) => t.projectName === projectName)
  const trace = execution.results.at(-1)?.attachments?.find((a: any) => a.name === 'trace')?.path
  return trace ? { root: runOutputDir(dir), dir: path.dirname(trace), tracePath: trace } : {}
}

/** The skips the run records after a pass, as `recordPrerequisiteSkips` does. */
function recordSkips(results: TestResult[]): void {
  const { notRun } = readRunOutcomes(dir)
  for (const s of skippedByPrerequisite(notRun)) {
    if (hasCopyOutcome(results, s, s.copy, s.setupStep)) continue
    recordResult(results, { id: s.name, runId: RUN_ID, category: s.category, name: s.name, ...(s.file ? { file: s.file } : {}), status: 'skipped', steps: [], duration: 0, error: s.reason, ...(s.copy ? { copy: s.copy, copyFor: s.copyFor, order: s.order } : {}) })
  }
}

let savedRuntimePort: string | undefined

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'otto-own-copies-'))
  hoisted.runDir = dir
  ensureNodeModulesLink(dir)
  // The output folder the configs write to, as a run's launch makes it.
  prepareRunFolder(dir, null)
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(dir, create.file), createSpec)
  for (const d of [terminate, update, rehire]) fs.writeFileSync(path.join(dir, d.file), dependentSpec(d._id, d.name))
  fs.writeFileSync(path.join(dir, 'tests', 'fixture-output.ts'), FIXTURE_OUTPUT_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'tests', 'shared-set.ts'), SHARED_SET_HELPER_SOURCE)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(Object.fromEntries([create, terminate, update, rehire].map(c => [resultKeyOf(c.file, c.name), `sc-${c._id}`]))))
  const app = express()
  app.use(express.json({ limit: '10mb' }))
  app.use('/api/runtime/runs', resultsRuntimeRouter)
  app.use('/api/runtime/runs', dataRuntimeRouter)
  // The start page a setup opens, standing in for the app.
  app.get('/', (_req, res) => { res.type('html').send('<html><body><h1>App</h1></body></html>') })
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // The run-key routes' own port, as on the server: behind the fence (run
  // in the server's image) test code is refused every other port this
  // process listens on.
  savedRuntimePort = process.env.TEST_RUNTIME_PORT
  process.env.TEST_RUNTIME_PORT = String((server.address() as AddressInfo).port)
  groups = await runGroupsFor(RUN_TESTS)
  configText = generatePlaywrightConfig({ baseUrl: backendUrl, runGroups: groups, video: 'off', trace: 'retain-on-failure', screenshot: 'off' })
  fs.writeFileSync(path.join(dir, 'playwright.config.ts'), configText)
  fs.writeFileSync(path.join(dir, 'streaming-reporter.cjs'), STREAMING_REPORTER_CODE)
  fs.writeFileSync(path.join(dir, 'results-reporter.cjs'), resultsReporterSource())
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  if (savedRuntimePort === undefined) delete process.env.TEST_RUNTIME_PORT
  else process.env.TEST_RUNTIME_PORT = savedRuntimePort
  if (!dir) return
  // Remove the link itself first, never recursing through it into the
  // app's real node_modules, then the folder.
  await unlink(path.join(dir, 'node_modules')).catch(() => {})
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

describe('own copies in a real Playwright run', () => {
  let first: Pass
  beforeAll(async () => { first = await run() }, 180_000)

  it('runs the shared chain once and each own copy once, and nothing for a test not in the run', () => {
    expect(configText).not.toContain('Fire an employee')
    expect(first.seen.filter(s => s.test === 'create').map(s => s.copy).sort()).toEqual(['shared', 'tc-terminate', 'tc-update'])
    // Each test ran after the Create it reads from.
    const at = (test: string, copy?: string) => first.seen.findIndex(s => s.test === test && (copy === undefined || s.copy === copy))
    expect(at('create', 'tc-terminate')).toBeLessThan(at('terminate'))
    expect(at('create', 'tc-update')).toBeLessThan(at('update'))
    expect(at('create', 'shared')).toBeLessThan(at('rehire'))
  }, 180_000)

  it('gives each test its own copy\'s employee, with the copy\'s details, and the shared one to a test that shares', () => {
    const created = (copy: string) => first.seen.find(s => s.test === 'create' && s.copy === copy)!
    const read = (test: string) => first.seen.find(s => s.test === test)!
    expect(read('terminate')).toEqual({ test: 'terminate', first: created('tc-terminate').first, city: 'Houston', id: 'E-tc-terminate-first' })
    expect(read('update')).toEqual({ test: 'update', first: created('tc-update').first, city: 'Austin', id: 'E-tc-update-first' })
    expect(read('rehire')).toEqual({ test: 'rehire', first: created('shared').first, city: 'Austin', id: 'E-shared-first' })
    expect(created('tc-terminate').city).toBe('Houston')
    expect(new Set(['shared', 'tc-terminate', 'tc-update'].map(c => created(c).first)).size).toBe(3)
  })

  it('stores one result per test with each copy\'s outcome inside it, in both stores, counted once', () => {
    expect(first.results.map(r => r.name).sort()).toEqual(['Create an employee', 'Rehire an employee', 'Terminate an employee', 'Update an employee'])
    const createResult = first.results.find(r => r.name === 'Create an employee')!
    expect(createResult.status).toBe('passed')
    expect(createResult.copies!.map(c => c.copy)).toEqual([undefined, 'tc-terminate', 'tc-update'])
    expect(summarizeResults(first.results)).toEqual({ total: 4, passed: 4, failed: 0, skipped: 0 })

    const doc = first.docs.get('Create an employee')!
    expect(doc.status).toBe('passed')
    expect(doc.copies.map((c: { copy?: string; status: string }) => [c.copy, c.status])).toEqual([[undefined, 'passed'], ['tc-terminate', 'passed'], ['tc-update', 'passed']])
    expect(first.docs.get('Terminate an employee')).toMatchObject({ status: 'passed', copies: [{ copy: 'tc-terminate', copyFor: 'Terminate an employee', status: 'passed' }] })
    expect(first.docs.get('Rehire an employee')!.copies).toBeUndefined()
    expect(first.summary).toMatchObject({ totalTests: 4, passed: 4, failed: 0, skipped: 0 })
    expect(postProcess(dir, RUN_ID).results.map(r => [r.name, r.status]).sort()).toEqual([
      ['Create an employee', 'passed'], ['Rehire an employee', 'passed'], ['Terminate an employee', 'passed'], ['Update an employee', 'passed'],
    ])
  })

  it('gives each copy its own values again in a heal check pass', async () => {
    const heal = await run({ [RUN_PASS_ENV]: 'heal-1' })
    const read = (pass: Pass, test: string) => pass.seen.find(s => s.test === test)!
    expect(read(heal, 'terminate').id).toBe('E-tc-terminate-heal-1')
    expect(read(heal, 'update').id).toBe('E-tc-update-heal-1')
    expect(read(heal, 'terminate').first).not.toBe(read(first, 'terminate').first)
    expect(read(heal, 'terminate').first).not.toBe(read(heal, 'update').first)
  }, 180_000)
})

describe('a copy that fails in a real Playwright run', () => {
  /** What Terminate's copy waited for, worded once for both stores. */
  const TERMINATE_REASON = 'Didn\'t run in its own copy because "Create an employee" failed, and this test needs it to pass first.'
  let pass: Pass
  beforeAll(async () => {
    pass = await run({ FAIL_CREATE_IN: 'tc-terminate' })
    recordSkips(pass.results)
  }, 180_000)

  it('saves the projects Playwright ran, with each one\'s dependencies, beside the report', () => {
    const saved = JSON.parse(fs.readFileSync(path.join(runOutputDir(dir), RUN_PROJECTS_FILE), 'utf8')) as Array<{ name: string; dependencies: string[] }>
    expect(saved.find(p => p.name === project('Requires employee:exists (copy for Terminate an employee)'))!.dependencies).toEqual([terminateCopyProject])
  })

  it('names the failed test in the run\'s result as soon as the pass ends, as the stored result does', async () => {
    const again = await run({ FAIL_CREATE_IN: 'tc-terminate' })
    expect(again.results.find(r => r.name === 'Terminate an employee')).toMatchObject({ status: 'skipped', error: TERMINATE_REASON })
    expect(again.docs.get('Terminate an employee')).toMatchObject({ status: 'skipped', errorMessage: TERMINATE_REASON })
  }, 180_000)

  it('counts Create once, as failed, and records Terminate as skipped, naming the failed copy', () => {
    const byName = new Map(pass.results.map(r => [r.name, r]))
    expect(byName.get('Create an employee')).toMatchObject({ status: 'failed' })
    expect(byName.get('Terminate an employee')).toMatchObject({
      status: 'skipped',
      error: TERMINATE_REASON,
    })
    expect(byName.get('Update an employee')!.status).toBe('passed')
    expect(summarizeResults(pass.results)).toEqual({ total: 4, passed: 2, failed: 1, skipped: 1 })
  })

  it('stores Create as failed from the failed copy, and Terminate\'s copy that never started as skipped', () => {
    const doc = pass.docs.get('Create an employee')!
    expect(doc.status).toBe('failed')
    expect(doc.errorMessage).toMatch(/^In the copy for "Terminate an employee": /)
    expect(doc.copies.map((c: { status: string }) => c.status)).toEqual(['passed', 'failed', 'passed'])
    expect(pass.docs.get('Terminate an employee')).toMatchObject({
      status: 'skipped', errorMessage: TERMINATE_REASON,
    })
    expect(pass.summary).toMatchObject({ totalTests: 4, passed: 2, failed: 1, skipped: 1 })
  })

  it('gives the healer one failure for Create, from the failed copy, and post-processing one result per test', () => {
    const failures = parseFailuresFromResultsJson(dir).filter(f => f.testName === 'Create an employee')
    expect(failures).toHaveLength(1)
    expect(failures[0]!.artifacts).toEqual(evidenceOf('Create an employee', terminateCopyProject))
    const processed = postProcess(dir, RUN_ID)
    expect(processed.results.filter(r => r.name === 'Create an employee')).toHaveLength(1)
    expect(processed.summary.failed).toBe(1)
  })
})

describe('two copies that fail in a real Playwright run', () => {
  it("gives the healer the first failing copy in project order, with that copy's own trace and folder", async () => {
    await run({ FAIL_CREATE_IN: 'tc-update,tc-terminate' })
    const [failure, ...others] = parseFailuresFromResultsJson(dir).filter(f => f.testName === 'Create an employee')
    expect(others).toEqual([])
    // Terminate's copy is written before Update's, so it speaks for the test.
    const own = evidenceOf('Create an employee', terminateCopyProject)
    expect(own.tracePath).toBeTruthy()
    expect(failure!.artifacts).toEqual(own)
    expect(failure!.artifacts!.tracePath).not.toBe(evidenceOf('Create an employee', updateCopyProject).tracePath)
    expect(fs.existsSync(own.tracePath!)).toBe(true)

    // Playwright lists runs in project order, so the copy that speaks for
    // the test also comes first above. Moving it after the other failing
    // copy in the real report shows the parser picks it by project order,
    // not by which failure it reads first.
    const reportPath = path.join(runOutputDir(dir), 'results.json')
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    const ranIn = (projectName: string) => (spec: any) => spec.tests.some((t: any) => t.projectName === projectName)
    const reorder = (suites: any[]): void => {
      for (const s of suites) {
        if ((s.specs ?? []).some(ranIn(terminateCopyProject))) {
          s.specs = [...s.specs.filter((sp: any) => !ranIn(terminateCopyProject)(sp)), ...s.specs.filter(ranIn(terminateCopyProject))]
        }
        reorder(s.suites ?? [])
      }
    }
    reorder(report.suites)
    fs.writeFileSync(reportPath, JSON.stringify(report))
    const reordered = parseFailuresFromResultsJson(dir).filter(f => f.testName === 'Create an employee')
    expect(reordered).toHaveLength(1)
    expect(reordered[0]!.artifacts).toEqual(own)
  }, 180_000)
})

describe('setting a test up before it is explored, in a real Playwright run', () => {
  let passes = 0
  /** One setup, as the generator makes it before exploring the test: under
   * the group the run's config was written from. What the prerequisite
   * tests saw, and the setup's own result. */
  async function setUp(tc: { _id: string; name: string; file: string }) {
    const log = path.join(runOutputDir(dir), 'seen.log')
    fs.rmSync(log, { force: true })
    const setup = await setUpForExploration({
      ctx: { runId: RUN_ID, runDir: dir, browserConfig: { type: 'chromium', headless: true, timeout: 60_000 }, authEnv: {} } as never,
      services: { dataEnv: async () => runEnv(log), lockedOutRoles: new Set<string>(), nextPass: () => `explore-${++passes}` },
      testCase: { _id: tc._id, name: tc.name },
      file: tc.file,
      group: setupGroupFor(groups, tc.file)!,
      namesByFile: new Map([create, terminate, update, rehire].map(c => [c.file, c.name])),
      signInSteps: [],
      plan: JSON.stringify({ name: tc.name, file: tc.file, steps: [] }),
      log: () => undefined,
    })
    if (setup.ok) await setup.client.close()
    return { setup, seen: seenIn(log) }
  }

  it('runs only a test\'s own copy, with its details, and explores with what that copy handed on, again in a second setup', async () => {
    const first = await setUp(terminate)
    expect(first.setup.ok).toBe(true)
    if (!first.setup.ok) return
    // Only Terminate's copy of Create ran: not the shared chain, no other
    // test's copy, and nothing for "Fire an employee", which isn't in the run.
    expect(first.seen).toEqual([{ test: 'create', copy: 'tc-terminate', first: expect.any(String), city: 'Houston' }])
    expect(first.setup.values).toEqual({ employeeFirstName: first.seen[0]!.first, city: 'Houston', employeeId: `E-tc-terminate-${first.setup.pass}` })

    const second = await setUp(terminate)
    expect(second.setup.ok).toBe(true)
    if (!second.setup.ok) return
    expect(second.setup.pass).not.toBe(first.setup.pass)
    expect(second.setup.values.employeeId).toBe(`E-tc-terminate-${second.setup.pass}`)
    expect(second.setup.values.employeeFirstName).not.toBe(first.setup.values.employeeFirstName)
    // The seed is gone, and Terminate's own script is back.
    expect(fs.readFileSync(path.join(dir, terminate.file), 'utf8')).toBe(dependentSpec(terminate._id, terminate.name))
  }, 240_000)

  it('sets a test that shares the chain up in the shared chain, as before', async () => {
    const { setup, seen } = await setUp(rehire)
    expect(setup.ok).toBe(true)
    if (!setup.ok) return
    expect(seen).toEqual([{ test: 'create', copy: 'shared', first: expect.any(String), city: 'Austin' }])
    expect(setup.values).toEqual({ employeeFirstName: seen[0]!.first, city: 'Austin', employeeId: `E-shared-${setup.pass}` })
  }, 240_000)
})

describe('a Resume that picks one of two saved tests asking for a copy, in a real Playwright run', () => {
  // Create's script is in the folder. Terminate and Fire are saved, unwritten,
  // and each asks for its own copy; a pass of one test picks the older.
  const saved = [
    { ...create, status: 'scripted', createdAt: new Date('2026-11-01') },
    { ...terminate, status: 'planned', createdAt: new Date('2026-11-02') },
    { ...fire, status: 'planned', createdAt: new Date('2026-11-03') },
  ] as never[]

  /** Each project Playwright would run Create in, under a config written
   * with own copies for `copiesFor`. */
  async function projectsRunningCreate(copiesFor: string[]): Promise<string[]> {
    const groups = await runGroupsFor(copiesFor)
    fs.writeFileSync(path.join(dir, 'resume.config.ts'), generatePlaywrightConfig({ baseUrl: backendUrl, runGroups: groups, video: 'off', trace: 'off', screenshot: 'off' }))
    // Listed, not run, by Playwright's own JSON report, which names each project.
    const listed = spawnSync(process.execPath, [cli(), 'test', '--config=resume.config.ts', '--list', '--reporter=json'], { cwd: dir, encoding: 'utf8' })
    const specs: any[] = []
    const walk = (suites: any[]) => { for (const s of suites) { specs.push(...(s.specs ?? [])); walk(s.suites ?? []) } }
    walk(JSON.parse(listed.stdout).suites ?? [])
    return specs.filter(s => s.title === 'Create an employee').flatMap(s => s.tests.map((t: any) => t.projectName as string)).sort()
  }

  it('runs Create only in the shared chain and the picked test\'s copy, not for the test left out', async () => {
    const pass = planResumePass(saved, [], { maxTestCases: 1, scope: new Set(), runsTests: true })
    expect(pass.picked.map(tc => (tc as { _id: string })._id)).toEqual(['tc-terminate'])

    expect(await projectsRunningCreate(pass.picked.map(tc => (tc as { _id: string })._id))).toEqual([
      project('Provides employee:exists'),
      project('Provides employee:exists (copy for Terminate an employee)'),
    ])
    // Copies for every saved test, as the Resume did before it picked,
    // would also run Create in Fire's copy.
    expect(await projectsRunningCreate(saved.map(tc => (tc as { _id: string })._id))).toContain(project('Provides employee:exists (copy for Fire an employee)'))
  }, 120_000)
})

describe('a test blocked during setup, in a real Playwright run', () => {
  // The run writes Create, Terminate and Rehire; the generator blocked
  // Terminate during setup, so its spec is gone. Create would fail in
  // Terminate's copy, if that copy ran.
  const configFile = () => path.join(dir, 'playwright.config.ts')
  /** One pass under a config with own copies for `copiesFor`. */
  async function runWithCopiesFor(copiesFor: string[]): Promise<{ pass: Pass; config: string }> {
    const config = generatePlaywrightConfig({ baseUrl: backendUrl, runGroups: await runGroupsFor(copiesFor), video: 'off', trace: 'off', screenshot: 'off' })
    fs.writeFileSync(configFile(), config)
    return { pass: await run({ FAIL_CREATE_IN: 'tc-terminate' }), config }
  }

  it('runs no copy for it, so its prerequisite\'s result counts only the shared run', async () => {
    const saved = { spec: fs.readFileSync(path.join(dir, terminate.file), 'utf8'), config: fs.readFileSync(configFile(), 'utf8') }
    fs.rmSync(path.join(dir, terminate.file))
    try {
      // The config the run step uses, written again without the blocked test.
      const { pass, config } = await runWithCopiesFor(['tc-create', 'tc-rehire'])
      expect(config).not.toContain('copy for Terminate an employee')
      expect(pass.seen.filter(s => s.test === 'create').map(s => s.copy)).toEqual(['shared'])
      const createResult = pass.results.find(r => r.name === 'Create an employee')!
      expect(createResult).toMatchObject({ status: 'passed' })
      expect(createResult.copies).toBeUndefined()
      expect(pass.docs.get('Create an employee')).toMatchObject({ status: 'passed' })
      expect(pass.docs.get('Create an employee')!.copies).toBeUndefined()

      // Left with the blocked test's copy, Create ran in it for no test
      // and read as failed.
      const { pass: before } = await runWithCopiesFor(['tc-create', 'tc-terminate', 'tc-rehire'])
      expect(before.results.find(r => r.name === 'Create an employee')).toMatchObject({ status: 'failed' })
    } finally {
      fs.writeFileSync(path.join(dir, terminate.file), saved.spec)
      fs.writeFileSync(configFile(), saved.config)
    }
  }, 240_000)
})
