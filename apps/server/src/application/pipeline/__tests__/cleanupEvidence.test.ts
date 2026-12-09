/**
 * The run's record of its tests' cleanups across passes: which tests were
 * expected to clean up, fixed when the run starts, and every unconfirmed
 * cleanup from every pass kept under its test, counted once. Evidence
 * files are real, under a temp run folder. The last part checks that the
 * run step, the heal check and the data-row passes all read their pass's
 * files, in the style of the other wiring tests: those passes need a
 * browser and an app to drive.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

vi.mock('@server/domain/testCases/index.js', () => ({ testCaseRepo: { findByIds: vi.fn(async () => []) } }))
vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({ findByIds: vi.fn(async () => []) }))
// The cleanup step after a pass runs Playwright; here it only says what it
// was asked to run.
vi.mock('@server/infrastructure/playwright/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/playwright/index.js')>()),
  runPlaywright: vi.fn(async () => ({ exitCode: 0 })),
}))

const { RunCleanups, finishPassCleanups, testsExpectingCleanup, loadTestsExpectingCleanup } = await import('../cleanupEvidence.js')
const { cleanupListFile, cleanupPassDir, cleanupPassKeyFromEnv, passCleanupFromEvidence } = await import('@server/infrastructure/playwright/cleanupOutcome.js')
/** A pass's folder name, as a pass with this env reads it. */
const keyOf = (env: Record<string, string> = {}) => cleanupPassKeyFromEnv(env)!
const { testCaseRepo } = await import('@server/domain/testCases/index.js')
const scriptRepo = await import('@server/domain/testScripts/scriptRepository.js')
const { runPlaywright } = await import('@server/infrastructure/playwright/index.js')
type TestResult = import('@server/types/index.js').TestResult

const RUN_ID = 'run-1'
/** The settings a pass ends with. Only the cleanup step for tests other
 * tests need reads them, and none of these tests has one. */
const PASS = { request: {}, browserConfig: { type: 'chromium' }, configFile: 'playwright.config.ts', env: {} } as never
let runDir: string
beforeEach(() => { runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-cleanups-')) })
afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

const result = (name: string, extra: Partial<TestResult> = {}): TestResult =>
  ({ id: name, runId: RUN_ID, category: 'crud', name, status: 'passed', steps: [], duration: 1, ...extra })
/** The file a test leaves in one pass. */
function leave(passKey: string, testId: string, title: string, ...records: Array<Record<string, string | boolean>>) {
  const dir = cleanupPassDir(runDir, RUN_ID, passKey)!
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${testId}.json`), JSON.stringify({ testId, title, records }))
}
const live = (fields: Record<string, string>) => passCleanupFromEvidence(JSON.stringify({ testId: 't', title: 'x', records: [fields] }))

describe('which tests a run expects to clean up', () => {
  it('is those with cleanup steps and no note saying the app can\'t delete, never a test another test requires', () => {
    const required = new Set(['tc-required'])
    expect([...testsExpectingCleanup([
      { _id: 'tc-1', name: 'Add a new employee', cleanupSteps: [{}] },
      // A Provides label nothing requires: it cleans up like any other test.
      { _id: 'tc-2', name: 'Add an employee for later tests', stateId: 'employee:created', cleanupSteps: [{}] },
      // Required by another test, with steps kept from before.
      { _id: 'tc-required', name: 'Create an employee', stateId: 'employee:exists', cleanupSteps: [{}] },
      { _id: 'tc-3', name: 'Add a leave type', cleanupSteps: [{}], noCleanupReason: 'Leave types can only be archived.' },
      { _id: 'tc-4', name: 'Search the employee list' },
      { _id: 'tc-5', name: 'Sign in as Admin', type: 'fixture', cleanupSteps: [{}] },
    ], id => required.has(id))]).toEqual(['Add a new employee', 'Add an employee for later tests'])
  })

  it('keeps every test with a Provides label from cleaning up when it can\'t tell which are required', () => {
    expect([...testsExpectingCleanup([
      { _id: 'tc-1', name: 'Add a new employee', cleanupSteps: [{}] },
      { _id: 'tc-2', name: 'Add an employee for later tests', stateId: 'employee:created', cleanupSteps: [{}] },
    ], () => true)]).toEqual(['Add a new employee'])
  })

  it('includes the tests of the saved scripts a replay runs, asking the same of each', async () => {
    vi.mocked(scriptRepo.findByIds).mockResolvedValueOnce([{ testCaseId: 'tc-1' }, { testCaseId: 'tc-2' }] as never)
    vi.mocked(testCaseRepo.findByIds).mockResolvedValueOnce([
      { _id: 'tc-1', name: 'Add a leave type', cleanupSteps: [{}] },
      { _id: 'tc-2', name: 'Create an employee', stateId: 'employee:exists', cleanupSteps: [{}] },
    ] as never)
    const expected = await loadTestsExpectingCleanup([], ['sc-1', 'sc-2'], id => id === 'tc-2', () => undefined)
    expect([...expected.titles]).toEqual(['Add a leave type'])
    expect(expected.complete).toBe(true)
  })

  it('says the list is not complete when the scripts\' tests can\'t be read, and says so', async () => {
    vi.mocked(scriptRepo.findByIds).mockRejectedValueOnce(new Error('connection lost'))
    const logged: string[] = []
    const expected = await loadTestsExpectingCleanup([{ _id: 'tc-1', name: 'Add a new employee', cleanupSteps: [{}] }], ['sc-1'], () => false, (level, m) => logged.push(`${level} ${m}`))
    expect([...expected.titles]).toEqual(['Add a new employee'])
    expect(expected.complete).toBe(false)
    expect(logged).toEqual([expect.stringMatching(/^debug .*each test keeps the cleanup status it had/)])
  })
})

describe('RunCleanups', () => {
  it('saves that a cleanup was expected, and nothing for a test that planned none and reported none', () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    expect(cleanups.arrived('first', result('Add a new employee')).cleanup).toEqual({ expected: true })
    expect(cleanups.arrived('first', result('Search the employee list')).cleanup).toBeUndefined()
  })

  it('shows a cleanup as it arrives, then the pass\'s files replace it', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    const arrived = cleanups.arrived('first', result('Add a new employee', { cleanup: live({ record: 'Casey-1', outcome: 'cleaned-up' }) }))
    expect(arrived.cleanup).toEqual({ expected: true, outcome: 'cleaned-up' })

    leave('first', 't-1', 'Add a new employee', { record: 'Casey-1', outcome: 'not-confirmed', reason: 'still-there' })
    const results = [arrived]
    await finishPassCleanups(cleanups, results, runDir, RUN_ID, 'first', PASS, () => undefined)
    expect(results[0]!.cleanup).toEqual({ expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-1', reason: 'still-there' }] })
  })

  it('keeps an earlier pass\'s leftover when a heal check cleans up, counting the test once', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    leave('first', 't-1', 'Add a new employee', { record: 'Casey-1', outcome: 'not-confirmed', reason: 'timed-out' })
    const first = [result('Add a new employee')]
    await finishPassCleanups(cleanups, first, runDir, RUN_ID, keyOf(), PASS, () => undefined)

    // The heal check clears the results and runs the test again, with a new name.
    leave('heal-1', 't-1', 'Add a new employee', { record: 'Casey-2', outcome: 'cleaned-up' })
    const check = [result('Add a new employee')]
    await finishPassCleanups(cleanups, check, runDir, RUN_ID, keyOf({ OTTOTESTER_RUN_PASS: 'heal-1' }), PASS, () => undefined)

    expect(check[0]!.cleanup).toEqual({ expected: true, outcome: 'cleaned-up', unconfirmed: [{ record: 'Casey-1', reason: 'timed-out' }] })
  })

  it('keeps every pass\'s unconfirmed record under the test', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    leave('first', 't-1', 'Add a new employee', { record: 'Casey-1', outcome: 'not-confirmed', reason: 'error' })
    await finishPassCleanups(cleanups, [result('Add a new employee')], runDir, RUN_ID, 'first', PASS, () => undefined)
    leave('heal-1', 't-1', 'Add a new employee', { record: 'Casey-2' })
    const check = [result('Add a new employee')]
    await finishPassCleanups(cleanups, check, runDir, RUN_ID, 'heal-1', PASS, () => undefined)
    expect(check[0]!.cleanup!.unconfirmed).toEqual([{ record: 'Casey-1', reason: 'error' }, { record: 'Casey-2', reason: 'did-not-run' }])
  })

  it('reads a stopped test\'s file, and names it in the run log when it has no result to show it on', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee', 'Add a leave type']))
    leave('first', 't-1', 'Add a new employee', { record: 'Casey-1' })
    leave('first', 't-2', 'Add a leave type', { record: 'Leave-9' })
    const results = [result('Add a new employee', { status: 'failed' })]
    const logged: string[] = []
    await finishPassCleanups(cleanups, results, runDir, RUN_ID, 'first', PASS, (level, m) => logged.push(`${level} ${m}`))

    expect(results[0]!.cleanup).toEqual({ expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-1', reason: 'did-not-run' }] })
    expect(logged).toEqual(['warn run · not-seen · test: Add a leave type · it stopped before OttoTester could confirm it removed Leave-9 · if it\'s still in the app, delete it by hand'])
  })

  it('reads a data row\'s pass under its tagged result name, still expected by the test\'s own title', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    leave(keyOf({ OTTOTESTER_DATA_ROW_INDEX: '2' }), 't-1', 'Add a new employee', { record: 'Casey-row2', outcome: 'not-confirmed', reason: 'lookup-failed' })
    const rows = [result('Add a new employee [row 2]')]
    await finishPassCleanups(cleanups, rows, runDir, RUN_ID, keyOf({ OTTOTESTER_DATA_ROW_INDEX: '2' }), PASS, () => undefined, t => `${t} [row 2]`)
    expect(rows[0]!.cleanup).toEqual({ expected: true, outcome: 'not-confirmed', unconfirmed: [{ record: 'Casey-row2', reason: 'lookup-failed' }] })
  })

  it('keeps a data row expected to clean up when the row created nothing', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    const row = cleanups.arrived(keyOf({ OTTOTESTER_DATA_ROW_INDEX: '1' }), result('Add a new employee [row 1]'), 'Add a new employee')
    const rows = [row]
    await finishPassCleanups(cleanups, rows, runDir, RUN_ID, keyOf({ OTTOTESTER_DATA_ROW_INDEX: '1' }), PASS, () => undefined, t => `${t} [row 1]`)
    expect(rows[0]!.cleanup).toEqual({ expected: true })
  })

  it('keeps every record a test noted in one pass, by full name', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    const long = 'Casey-' + 'x'.repeat(70)
    leave('first', 't-1', 'Add a new employee',
      { record: 'Casey-1', outcome: 'cleaned-up' },
      { record: long, outcome: 'not-confirmed', reason: 'error' },
      { record: long + 'y', outcome: 'not-confirmed', reason: 'error' })
    const results = [result('Add a new employee')]
    await finishPassCleanups(cleanups, results, runDir, RUN_ID, 'first', PASS, () => undefined)
    expect(results[0]!.cleanup).toEqual({
      expected: true, outcome: 'not-confirmed',
      unconfirmed: [{ record: long, reason: 'error' }, { record: long + 'y', reason: 'error' }],
    })
  })

  it('names the tests that left a record but have no result, until a later pass gives one a result', async () => {
    const cleanups = new RunCleanups(new Set(['Add a leave type']))
    leave('first', 't-2', 'Add a leave type', { record: 'Leave-9' })
    const first: TestResult[] = []
    await finishPassCleanups(cleanups, first, runDir, RUN_ID, 'first', PASS, () => undefined)
    expect(cleanups.withoutResult(first)).toEqual([{ test: 'Add a leave type', records: ['Leave-9'] }])
    // A heal check runs it and it reports: its row now carries the record.
    expect(cleanups.withoutResult([result('Add a leave type')])).toEqual([])
  })

  it('hands the helper the tests it expects to clean up, right after themselves or after the pass, and nothing else', () => {
    new RunCleanups(new Set(['Add a new employee', 'Add a leave type']), [{ name: 'Create an employee', file: 'tests/create-an-employee.spec.ts' }])
      .writeList(runDir, RUN_ID, () => undefined)
    const list = JSON.parse(fs.readFileSync(cleanupListFile(runDir, RUN_ID)!, 'utf8'))
    expect(list.afterTest.sort()).toEqual(['Add a leave type', 'Add a new employee'])
    expect(list.afterPass).toEqual(['Create an employee'])
  })

  it('says in the run log when it can\'t hand the list on', () => {
    const logged: string[] = []
    new RunCleanups(new Set(['A'])).writeList(runDir, '../x', (level, m) => logged.push(`${level} ${m}`))
    expect(logged.join('\n')).toMatch(/^warn run · error · couldn't tell this run's tests which of them clean up after themselves, so none will/m)
  })

  it('ignores what a test it didn\'t expect to clean up left, as one with a Provides label', async () => {
    const cleanups = new RunCleanups(new Set(['Add a new employee']))
    leave('first', 't-9', 'Create an employee for later tests', { record: 'Kept-1', outcome: 'not-confirmed', reason: 'error' })
    leave('first', 't-8', 'Make an employee active', { record: 'Kept-2' })
    const results = [result('Create an employee for later tests', { cleanup: { expected: false, outcome: 'cleaned-up' } })]
    const logged: string[] = []
    await finishPassCleanups(cleanups, results, runDir, RUN_ID, 'first', PASS, m => logged.push(m))
    expect(results[0]!.cleanup).toBeUndefined()
    expect(cleanups.withoutResult(results)).toEqual([])
    expect(logged).toEqual([])
  })

  it('counts the tests that clean up right after themselves, for the pass\'s time limit', () => {
    expect(new RunCleanups(new Set(['A', 'B']), [{ name: 'C', file: 'tests/c.spec.ts' }]).expectedCount).toBe(2)
  })

  it('gives the cleanup step after the pass a time limit for each waiting record, since each gets its own', async () => {
    const file = 'tests/create-an-employee.spec.ts'
    fs.mkdirSync(path.join(runDir, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(runDir, file), `import { test } from '@playwright/test'
import { noteCreateAttempt, cleanUpAfterTest } from './cleanup'
test.afterEach(async () => {
  await cleanUpAfterTest({ exists: async () => false, remove: async () => {} })
})
test('Create an employee', async () => {
  noteCreateAttempt('Emp-1')
  noteCreateAttempt('Emp-2')
})
`)
    const cleanups = new RunCleanups(new Set(['Add a leave type']), [{ name: 'Create an employee', file }])
    leave('first', 't-1', 'Create an employee', { record: 'Emp-1', later: true }, { record: 'Emp-2', later: true })
    // A record the test right after itself left: not the step's.
    leave('first', 't-2', 'Add a leave type', { record: 'Leave-1', outcome: 'cleaned-up' })
    vi.mocked(runPlaywright).mockClear()
    await finishPassCleanups(cleanups, [result('Create an employee'), result('Add a leave type')], runDir, RUN_ID, 'first', PASS, () => undefined)
    expect(runPlaywright).toHaveBeenCalledTimes(1)
    expect(vi.mocked(runPlaywright).mock.calls[0]![0]).toMatchObject({ totalTests: 1, cleanupTests: 2 })
  })

  it('does nothing without a record, as a run with no cleanups', async () => {
    const results = [result('Search')]
    await finishPassCleanups(undefined, results, runDir, RUN_ID, 'first', PASS, () => undefined)
    expect(results[0]!.cleanup).toBeUndefined()
  })
})

describe('every pass reads its own evidence', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = (rel: string) => fs.readFileSync(path.resolve(here, rel), 'utf-8')

  it('every pass names its folder from the env it hands Playwright, as the helper does', () => {
    expect(source('../orchestrator.ts')).toMatch(/const runStepPassKey = cleanupPassKeyFromEnv\(authEnv\)/)
    expect(source('../healRunner.ts')).toMatch(/const checkPassKey = cleanupPassKeyFromEnv\(checkEnv\)[\s\S]*extraEnv: checkEnv,/)
    expect(source('../multiRowRunner.ts')).toMatch(/const rowPassKey = cleanupPassKeyFromEnv\(rowEnv\)[\s\S]*extraEnv: rowEnv,/)
  })

  it.each([
    ['the run step', '../orchestrator.ts', /runCleanups\.arrived\(runStepPassKey, result\)/,
      /await finishPassCleanups\(runCleanups, progress\.results, runDir, runningTest\.id, runStepPassKey,\s*\{ runUser, request, browserConfig, configFile, env: authEnv \},/],
    ['the heal check', '../healRunner.ts', /ctx\.cleanups\.arrived\(checkPassKey, result\)/,
      /await finishPassCleanups\(ctx\.cleanups, checkResults, ctx\.runDir, ctx\.runId, checkPassKey,\s*\{ runUser: ctx\.runUser, request: ctx\.request, browserConfig: ctx\.browserConfig, configFile: ctx\.configFile, env: checkEnv, stage: 'repair' \},/],
    ['a data row', '../multiRowRunner.ts', /ctx\.cleanups\.arrived\(rowPassKey, result, title\)/,
      /await finishPassCleanups\(ctx\.cleanups, progress\.results, ctx\.runDir, ctx\.runId, rowPassKey,\s*\{ runUser: ctx\.runUser, request: ctx\.request, browserConfig: ctx\.browserConfig, configFile: ctx\.configFile, env: rowEnv \},/],
  ])('%s keeps each result\'s cleanup as it arrives, and after it runs the cleanup step with its own settings and reads its files', (_where, file, arrives, finishes) => {
    const text = source(file)
    expect(text).toMatch(arrives)
    expect(text).toMatch(finishes)
  })

  it('the run step asks the chains it has, or reads them for a replay, which tests are required and which clean up after the pass', () => {
    const run = source('../orchestrator.ts')
    const made = run.indexOf('const runCleanups = new RunCleanups(')
    const block = run.slice(run.lastIndexOf('let chainsNow', made), made + 400)
    expect(block).toMatch(/let chainsNow: RunChains \| undefined = configChains/)
    expect(block).toMatch(/chainsNow = await readRunChains\(variantId\)/)
    expect(block).toMatch(/const requiredNow = chainsNow\?\.required/)
    expect(block).toMatch(/id => !requiredNow \|\| requiredNow\.has\(id\)/)
    expect(block).toMatch(/new RunCleanups\(\s*expectingCleanup\.titles, chainsNow\?\.cleansUpAfterPass \?\? \[\],/)
  })

  it('the run step hands the helper its list before Playwright starts', () => {
    const run = source('../orchestrator.ts')
    const made = run.indexOf('const runCleanups = new RunCleanups(')
    const handed = run.indexOf('runCleanups.writeList(runDir, runningTest.id,', made)
    expect(made).toBeGreaterThan(0)
    expect(handed).toBeGreaterThan(made)
    expect(run.indexOf('executeResult = await runPlaywright({', handed)).toBeGreaterThan(handed)
  })

  it('every pass gives Playwright more time for the tests that clean up', () => {
    expect(source('../orchestrator.ts')).toMatch(/cleanupTests: runCleanups\.expectedCount,/)
    expect(source('../healRunner.ts')).toMatch(/cleanupTests: ctx\.cleanups\?\.expectedCount,/)
    expect(source('../multiRowRunner.ts')).toMatch(/cleanupTests: ctx\.cleanups\?\.expectedCount,/)
  })

  it('the run keeps the tests with no result row on its progress, and saves them once every pass is over', () => {
    const run = source('../orchestrator.ts')
    const rows = run.indexOf("if (testDataMode === 'all-rows') {")
    const keep = run.indexOf('keepCleanupWithoutResult(progress, runCleanups)', rows)
    expect(keep).toBeGreaterThan(rows)
    expect(run.slice(keep, keep + 400)).toMatch(/runRepo\.updateRunStatus\(runningTest\.id, \{ cleanupWithoutResult: progress\.cleanupWithoutResult \}\)/)
  })

  it('the run hands its one record to the heal check and the data rows, and stamps its prerequisite skips', () => {
    const run = source('../orchestrator.ts')
    expect(run.match(/cleanups: runCleanups,/g)).toHaveLength(2)
    expect(run).toMatch(/recordPrerequisiteSkips\(runOutcomes, runningTest\.id, progress, runCleanups\)/)
    expect(run).toMatch(/recordResult\(progress\.results, cleanups\.stamp\(\{ \.\.\.test, id: uuid\(\)/)
    expect(run).toMatch(/await loadTestsExpectingCleanup\(\s*mcpTestCases, replayScriptIdByName\.values\(\)[\s\S]{0,400}new RunCleanups\(\s*expectingCleanup\.titles, chainsNow\?\.cleansUpAfterPass \?\? \[\], expectingCleanup\.complete && requiredNow !== undefined,\s*\)/)
  })
})
