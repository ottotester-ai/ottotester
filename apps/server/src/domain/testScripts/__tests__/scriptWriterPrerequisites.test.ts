/**
 * Replays and suite runs with prerequisite tests (ADR 0041): the scripts of
 * every test the selected tests need are written too, links of links
 * included, and a skip-rest workflow suite that includes a chained test is
 * refused before anything runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const data = vi.hoisted(() => ({
  rows: [] as Array<{ _id: string; name?: string; type: string; stateId?: string; dependencies?: string[]; file?: string; ownCopies?: Array<{ stateId: string }>; deletedPrerequisites?: Array<{ stateId: string; name: string }> }>,
  providers: [] as unknown[],
  dependents: [] as unknown[],
  scripts: [] as Array<{ _id: string; testCaseId: string; name: string; scriptCode: string }>,
  suite: null as null | Record<string, unknown>,
  /** What the run's Playwright config was built from. */
  config: null as null | { runGroups?: unknown[] },
}))

vi.mock('@server/infrastructure/playwright/index.js', () => ({
  generatePlaywrightConfig: (opts: { runGroups?: unknown[] }) => {
    data.config = opts
    return '// playwright.config'
  },
  resolveSlowMotionMs: () => undefined,
  mapCaptureSettings: () => ({ trace: 'off', screenshot: 'off' }),
  STREAMING_REPORTER_CODE: '// streaming',
  resultsReporterSource: () => '// mongo',
  RESULTS_REPORTER_FILE: 'results-reporter.cjs',
  CLEANUP_COPY_PREFIX: '_cleanup-',
}))
vi.mock('@server/domain/testCases/index.js', async () => ({
  prerequisiteDeletedReason: (notes: Array<{ name: string; stateId: string }>) => `needs deleted ${notes.map(n => `"${n.name}" (${n.stateId})`).join(', ')}`,
  testCaseRepo: {
    findByIds: vi.fn(async (ids: string[]) => data.rows.filter(r => ids.includes(r._id)).map(r => ({ workspaceId: 'ws-1', variantId: 'var-1', ...r }))),
    // The repository's one lookup, answered by the real chain rule over
    // these rows.
    findDeletedPrerequisitesFor: async (_variantId: string, ids: string[]) => {
      const g = await import('@server/domain/testCases/stateFixtureGraph.js')
      const rows = await g.readChainRows(ids, next => Promise.resolve(data.rows.filter(r => next.includes(r._id))))
      return new Map(ids.map(id => [id, g.deletedPrerequisitesIn(id, rows)] as const).filter(([, notes]) => notes.length > 0))
    },
    findProvidersWithDependents: vi.fn(async () => ({ providers: data.providers, dependents: data.dependents })),
  },
}))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  setScriptCode: vi.fn(async () => undefined),
  findByTestCaseIds: vi.fn(async (ids: string[]) => data.scripts.filter(s => ids.includes(s.testCaseId))),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: vi.fn(async () => (data.suite ? { testSuiteId: 'suite-1' } : null)),
}))
vi.mock('@server/domain/testSuites/suiteRepository.js', () => ({
  findById: vi.fn(async () => data.suite),
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  getFixturePlans: vi.fn(async () => []),
  materializeFixtureSpecs: vi.fn(async () => 0),
  setupStepFile: (step: { file?: string }) => step.file ?? 'tests/_fixtures/default.spec.ts',
}))
vi.mock('@server/application/fixtures/runtime.js', () => ({
  SHARED_SET_HELPER_SOURCE: '//', FIXTURE_OUTPUT_HELPER_SOURCE: '//', NUMBER_HELPER_SOURCE: '//', SORT_HELPER_SOURCE: '//', CLEANUP_HELPER_SOURCE: '//', DOWNLOAD_HELPER_SOURCE: '//', MAIL_HELPER_SOURCE: '//', APP_URL_HELPER_SOURCE: '//',
}))

const { writeScriptsToDisk, writeRunStepConfig, withPrerequisiteScripts, writePrerequisiteScripts, readRunChains, findDeletedPrerequisiteBlocks, SuiteNotRunnableError, ReservedSpecFileError, MISSING_PREREQUISITE_MESSAGE, isPrerequisiteStandIn } = await import('@server/application/pipeline/runArtifacts.js')
const { specTestCaseIds } = await import('@server/domain/testScripts/scriptWriter.js')
const { SEED_SPEC_PATH } = await import('@server/db/models/reservedSpecFile.js')
const { applyDownloadWatch } = await import('@server/infrastructure/playwright/downloadWatch.js')
const groupsOf = async (variantId: string, log?: undefined, ids: string[] = []) => (await readRunChains(variantId, log, ids)).groups

const script = (testCaseId: string, name: string) => ({ _id: `sc-${testCaseId}`, testCaseId, name, scriptCode: `test('${name}', () => {})` })

let runDir: string
beforeEach(() => {
  runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-prereq-'))
  data.rows = [
    { _id: 'sign-in', type: 'fixture', file: 'tests/_fixtures/sign-in.spec.ts' },
    { _id: 'exists', name: 'Create an employee', type: 'test', stateId: 'employee:exists', dependencies: ['sign-in'], file: 'tests/create-an-employee.spec.ts' },
    { _id: 'active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: ['sign-in', 'exists'], file: 'tests/make-the-employee-active.spec.ts' },
    { _id: 'terminate', type: 'test', dependencies: ['sign-in', 'active'], file: 'tests/terminate-an-employee.spec.ts' },
    { _id: 'search', type: 'test', dependencies: ['sign-in'], file: 'tests/search.spec.ts' },
  ]
  data.scripts = [
    script('exists', 'Create an employee'),
    script('active', 'Make the employee active'),
    script('terminate', 'Terminate an employee'),
    script('search', 'Search the directory'),
  ]
  data.suite = null
  data.providers = []
  data.dependents = []
})
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

const request = { variant: { id: 'var-1', baseUrl: 'https://app.test' }, id: 'run-1' } as never
const browserConfig = { type: 'chromium', headless: true, timeout: 30000 } as never

describe('withPrerequisiteScripts', () => {
  it('adds the scripts of the whole chain a selected test needs, and no setup steps', async () => {
    const { scripts, hasChains } = await withPrerequisiteScripts([data.scripts[2]] as never)
    expect(scripts.map(s => s.testCaseId).sort()).toEqual(['active', 'exists', 'terminate'])
    expect(hasChains).toBe(true)
  })

  it('adds nothing for a test with no chain', async () => {
    const { scripts, hasChains } = await withPrerequisiteScripts([data.scripts[3]] as never)
    expect(scripts.map(s => s.testCaseId)).toEqual(['search'])
    expect(hasChains).toBe(false)
  })

  it('leaves out a test a deleted prerequisite test cut off, with the prerequisites only it needed', async () => {
    // "Create an employee" was deleted: "Make the employee active" lost its
    // link and carries the note, and "Terminate an employee" needs it.
    data.rows = data.rows
      .filter(r => r._id !== 'exists')
      .map(r => (r._id === 'active' ? { ...r, dependencies: ['sign-in'], deletedPrerequisites: [{ stateId: 'employee:exists', name: 'Create an employee' }] } : r))
    const { scripts } = await withPrerequisiteScripts([data.scripts[2], data.scripts[3]] as never)
    expect(scripts.map(s => s.testCaseId)).toEqual(['search'])
  })
})

describe('findDeletedPrerequisiteBlocks', () => {
  beforeEach(() => {
    data.rows = data.rows
      .filter(r => r._id !== 'exists')
      .map(r => (r._id === 'active' ? { ...r, dependencies: ['sign-in'], deletedPrerequisites: [{ stateId: 'employee:exists', name: 'Create an employee' }] } : r))
  })

  it('finds each test whose chain, itself included, holds a note, with the reason naming the deleted test', async () => {
    const blocks = await findDeletedPrerequisiteBlocks('var-1', [
      { _id: 'active', name: 'Make the employee active' },
      { _id: 'terminate', name: 'Terminate an employee' },
      { _id: 'search', name: 'Search the directory' },
    ])
    expect(blocks).toEqual([
      { testCaseId: 'active', testCaseName: 'Make the employee active', reason: 'needs deleted "Create an employee" (employee:exists)' },
      { testCaseId: 'terminate', testCaseName: 'Terminate an employee', reason: 'needs deleted "Create an employee" (employee:exists)' },
    ])
  })

  it('finds nothing when no test in any chain has a note', async () => {
    data.rows = data.rows.map(r => ({ ...r, deletedPrerequisites: undefined }))
    expect(await findDeletedPrerequisiteBlocks('var-1', [{ _id: 'terminate', name: 'Terminate an employee' }])).toEqual([])
  })
})

describe('writeScriptsToDisk with prerequisite tests', () => {
  it('writes the prerequisite tests of a replay that selects only "Terminate an employee"', async () => {
    const result = await writeScriptsToDisk([data.scripts[2]] as never, runDir, request, browserConfig)
    expect(result.scriptCount).toBe(3)
    // Only the one asked for, not what it needs.
    expect(result.testCaseIds).toEqual(['terminate'])
    for (const file of ['create-an-employee', 'make-the-employee-active', 'terminate-an-employee']) {
      expect(fs.existsSync(path.join(runDir, 'tests', `${file}.spec.ts`))).toBe(true)
    }
  })

  it('refuses a skip-rest workflow suite that includes a chained test, before Playwright runs or any test spec is written', async () => {
    data.suite = { _id: 'suite-1', name: 'Offboarding', isWorkflow: true, onMemberFailure: 'skip-rest', testCaseIds: ['terminate'] }
    const err = await writeScriptsToDisk([data.scripts[2]] as never, runDir, request, browserConfig).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SuiteNotRunnableError)
    expect((err as Error).message).toBe(
      'The suite "Offboarding" skips the rest of its tests after a failure, and it includes tests that make or need data '
        + 'for other tests (prerequisite tests). The two cannot be combined yet. Change the suite to keep going after a failure, '
        + 'or run those tests outside this suite.',
    )
    expect(fs.existsSync(path.join(runDir, 'tests', 'terminate-an-employee.spec.ts'))).toBe(false)
  })

  it('still runs a skip-rest workflow suite with no chained test, in a file that lists the tests it holds', async () => {
    data.suite = { _id: 'suite-1', name: 'Search', isWorkflow: true, onMemberFailure: 'skip-rest', testCaseIds: ['browse', 'search', 'never-written'] }
    data.rows.push({ _id: 'browse', type: 'test', file: 'tests/browse.spec.ts' })
    const browse = script('browse', 'Browse the directory')
    const result = await writeScriptsToDisk([data.scripts[3], browse] as never, runDir, request, browserConfig)
    expect(result.scriptCount).toBe(2)
    const file = path.join(runDir, 'tests', 'search.workflow.spec.ts')
    expect(specTestCaseIds(fs.readFileSync(file, 'utf8'))).toEqual(['browse', 'search'])
    // The executor adds the download watcher to every spec before a run.
    applyDownloadWatch(runDir)
    expect(specTestCaseIds(fs.readFileSync(file, 'utf8'))).toEqual(['browse', 'search'])
  })

  it.each([
    ['a selected test', 'terminate', 'Terminate an employee'],
    ['a prerequisite it needs', 'exists', 'Create an employee'],
  ])('stops a run with %s saved as the file OttoTester keeps for itself, naming it, before anything is written', async (_case, id, name) => {
    data.rows = data.rows.map(r => (r._id === id ? { ...r, name, file: SEED_SPEC_PATH } : r))
    const err = await writeScriptsToDisk([data.scripts[2]] as never, runDir, request, browserConfig).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ReservedSpecFileError)
    expect((err as Error).message).toBe(
      `The test "${name}" is saved with the file tests/_ottotester-seed.spec.ts, which OttoTester keeps for itself, so this run didn't start. Delete the test and create it again to give it another file.`,
    )
    expect(fs.readdirSync(runDir)).toEqual([])
  })

  it('stops for one with no saved script too', async () => {
    data.rows = data.rows.map(r => (r._id === 'exists' ? { ...r, file: SEED_SPEC_PATH } : r))
    data.scripts = data.scripts.filter(s => s.testCaseId !== 'exists')
    await expect(writeScriptsToDisk([data.scripts.find(s => s.testCaseId === 'terminate')!] as never, runDir, request, browserConfig)).rejects.toBeInstanceOf(ReservedSpecFileError)
    expect(fs.readdirSync(runDir)).toEqual([])
  })
})

describe('writePrerequisiteScripts', () => {
  it('writes the saved prerequisite tests at their declared files, and leaves out the tests asked about', async () => {
    // "Make the employee active" is being written this pass, so only
    // "Create an employee" comes from what is saved.
    const { written } = await writePrerequisiteScripts(['terminate', 'active'], runDir)
    expect([...written.keys()]).toEqual(['Create an employee'])
    expect(fs.existsSync(path.join(runDir, 'tests', 'create-an-employee.spec.ts'))).toBe(true)
    expect(fs.existsSync(path.join(runDir, 'tests', 'make-the-employee-active.spec.ts'))).toBe(false)
  })

  it('writes nothing for tests with no chain', async () => {
    expect((await writePrerequisiteScripts(['search'], runDir)).written.size).toBe(0)
  })
})

describe('a needed prerequisite test with no saved script', () => {
  it('gets a failing stand-in at its own file, so the tests that need it are skipped with a reason', async () => {
    data.scripts = data.scripts.filter(s => s.testCaseId !== 'active')
    const result = await writeScriptsToDisk([data.scripts.find(s => s.testCaseId === 'terminate')!] as never, runDir, request, browserConfig)
    const standIn = fs.readFileSync(path.join(runDir, 'tests', 'make-the-employee-active.spec.ts'), 'utf8')
    expect(standIn).toContain('test("Make the employee active", () => {')
    expect(standIn).toContain(JSON.stringify(MISSING_PREREQUISITE_MESSAGE))
    // Terminate, Create an employee, and the stand-in all run.
    expect(result.scriptCount).toBe(3)
    // The executor adds the download watcher to every spec before a run. A
    // stand-in must still read as one afterwards, or the heal loop would
    // try to heal a test that has no script.
    const standInPath = path.join(runDir, 'tests', 'make-the-employee-active.spec.ts')
    applyDownloadWatch(runDir)
    expect(fs.readFileSync(standInPath, 'utf8')).toContain('watchDownloads()')
    expect(isPrerequisiteStandIn(standInPath)).toBe(true)
  })

  it('gets no stand-in when the generator asks, so its setup check still blocks the test', async () => {
    data.scripts = data.scripts.filter(s => s.testCaseId !== 'active')
    await writePrerequisiteScripts(['terminate'], runDir, { standIns: false })
    expect(fs.existsSync(path.join(runDir, 'tests', 'make-the-employee-active.spec.ts'))).toBe(false)
  })
})

describe('readRunChains', () => {
  it('keeps a saved chain in run order for a run with "Automatically plan prerequisite tests" cleared', async () => {
    const cleared = { variant: { id: 'var-1', baseUrl: 'https://app.test' }, id: 'run-1', planPrerequisiteTests: false } as never

    await writeScriptsToDisk([data.scripts.find(s => s.testCaseId === 'terminate')!] as never, runDir, cleared, browserConfig)
    await writeRunStepConfig(runDir, cleared, browserConfig)

    expect(data.config?.runGroups).toEqual([
      expect.objectContaining({ name: 'Provides employee:exists', files: ['tests/create-an-employee.spec.ts'] }),
      expect.objectContaining({ name: 'Provides employee:active', files: ['tests/make-the-employee-active.spec.ts'], dependsOn: ['Provides employee:exists'] }),
      expect.objectContaining({ name: 'Requires employee:active', files: ['tests/terminate-an-employee.spec.ts'], dependsOn: ['Provides employee:active'] }),
    ])
  })

  it('groups a row with no declared file by the file its spec is written at', async () => {
    data.providers = [{ _id: 'p', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: [], requires: [] }]
    data.dependents = [{ _id: 'd', name: 'Terminate an employee', type: 'test', dependencies: ['p'], file: 'tests/terminate.spec.ts' }]
    expect(await groupsOf('var-1')).toEqual([
      { name: 'Provides employee:active', files: ['tests/make-the-employee-active.spec.ts'], dependsOn: [], stateId: 'employee:active', requires: [], signIns: [], testCaseIds: ['p'] },
      { name: 'Requires employee:active', files: ['tests/terminate.spec.ts'], dependsOn: ['Provides employee:active'], requires: ['employee:active'], signIns: [], testCaseIds: ['d'] },
    ])
  })

  it('runs own copies only for the tests in this run', async () => {
    data.providers = [{ _id: 'active', name: 'Make the employee active', type: 'test', stateId: 'employee:active', dependencies: [], requires: [], file: 'tests/make-the-employee-active.spec.ts' }]
    data.dependents = [
      { _id: 'terminate', name: 'Terminate an employee', type: 'test', dependencies: ['active'], file: 'tests/terminate.spec.ts', ownCopies: [{ stateId: 'employee:active' }] },
      { _id: 'fire', name: 'Fire an employee', type: 'test', dependencies: ['active'], file: 'tests/fire.spec.ts', ownCopies: [{ stateId: 'employee:active' }] },
    ]
    expect((await groupsOf('var-1', undefined, ['terminate'])).map(g => g.name)).toEqual([
      'Provides employee:active',
      'Requires employee:active',
      'Provides employee:active (copy for Terminate an employee)',
      'Requires employee:active (copy for Terminate an employee)',
    ])
    // Not in the run, "Fire an employee" shares the chain and makes no copy.
    expect((await groupsOf('var-1')).some(g => g.copy)).toBe(false)
  })

  it('gives a selected test that asks for its own copy one when a replay writes the run folder', async () => {
    data.rows = data.rows.map(r => (r._id === 'terminate' ? { ...r, name: 'Terminate an employee', ownCopies: [{ stateId: 'employee:active' }] } : r))

    await writeScriptsToDisk([data.scripts.find(s => s.testCaseId === 'terminate')!] as never, runDir, request, browserConfig)
    await writeRunStepConfig(runDir, request, browserConfig)

    expect((data.config?.runGroups as Array<{ name: string }>).map(g => g.name)).toContain('Requires employee:active (copy for Terminate an employee)')
  })
})

describe('missingUpstream', () => {
  it('names a prerequisite further up the chain with no script, though the one in between is saved', async () => {
    // "Make the employee active" is saved; "Create an employee" above it is not.
    data.scripts = data.scripts.filter(s => s.testCaseId !== 'exists')
    const { missingUpstream } = await writePrerequisiteScripts(['terminate'], runDir, { standIns: false })
    expect(missingUpstream.get('terminate')).toEqual([{ _id: 'exists', name: 'Create an employee' }])
    expect(fs.existsSync(path.join(runDir, 'tests', 'make-the-employee-active.spec.ts'))).toBe(true)
  })

  it('counts a prerequisite in the same pass that has no script yet', async () => {
    data.scripts = data.scripts.filter(s => s.testCaseId !== 'active')
    const { missingUpstream } = await writePrerequisiteScripts(['active', 'terminate'], runDir, { standIns: false })
    expect(missingUpstream.get('terminate')).toEqual([{ _id: 'active', name: 'Make the employee active' }])
    expect(missingUpstream.has('active')).toBe(false)
  })
})
