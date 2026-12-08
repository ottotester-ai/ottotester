/**
 * A Create Tests run saves a result for each test it wrote, in order across
 * the writing and running steps: the writer saves each test's script, the
 * run fills its results map from those scripts (`writtenScriptIdsByKey`)
 * and writes the manifest (`writeResultsManifest`), the tests run, and the
 * results reporter saves each result through the real results route.
 *
 * Before, only Resume, heal and replay runs filled the map, so a Create
 * Tests run wrote an empty manifest and the reporter saved nothing.
 *
 * Real Mongo and a real results route (`_resultsServer.ts`), with both the
 * reporter class and the bundle a run loads. Probe-and-skip on local Mongo
 * (27018); runs in CI.
 */
import mongoose from 'mongoose'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Reporter, TestCase, TestResult, FullResult } from '@playwright/test/reporter'

const TEST_DB = 'ottotester-create-tests-results-test'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()

const ENV_KEYS = ['OTTOTESTER_WORKSPACE_ID', 'OTTOTESTER_VARIANT_ID', 'OTTOTESTER_RUN_ID', 'OTTOTESTER_RUN_TYPE', 'OTTOTESTER_MANIFEST_PATH', 'OTTOTESTER_BACKEND_URL', 'OTTOTESTER_RUN_TOKEN']

if (!mongoReachable) {
  describe.skip('Create Tests results: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { ResultsReporter } = await import('@server/infrastructure/playwright/resultsReporter.js')
  const { loadReporterBundle } = await import('@server/infrastructure/playwright/__tests__/_reporterBundle.js')
  const { startResultsServer } = await import('@server/infrastructure/playwright/__tests__/_resultsServer.js')
  const { TestExecution } = await import('@server/db/models/TestExecution.js')
  const { TestScript } = await import('@server/db/models/TestScript.js')
  const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')
  const { writtenScriptIdsByKey, writeResultsManifest } = await import('@server/application/pipeline/runArtifacts.js')
  const { getDetailedRunTests } = await import('@server/application/testReporting/detailedRun.js')
  const { getTriage } = await import('@server/application/testReporting/triage.js')
  const server = await startResultsServer()

  const PROJECT = { name: 'Chromium', metadata: {}, dependencies: [] }

  /** The batch's tests. The writer wrote the first three; it couldn't write
   * "Renew a loan", so it has no saved script. "Return a loan" runs under
   * a title that differs from its saved name. */
  const planned = [
    { _id: 'tc-search', name: 'Search books by title', file: 'tests/search-books-by-title.spec.ts' },
    { _id: 'tc-borrow', name: 'Borrow a book', file: 'tests/borrow-a-book.spec.ts' },
    { _id: 'tc-return', name: 'Return a loan', file: 'tests/return-a-loan.spec.ts' },
    { _id: 'tc-renew', name: 'Renew a loan', file: 'tests/renew-a-loan.spec.ts' },
  ]
  /** A test the writer picked up from an earlier plan, not in the batch,
   * saved in a subfolder. */
  const pickedUp = { _id: 'tc-overdue', name: 'List overdue loans', file: 'tests/loans/list-overdue-loans.spec.ts' }
  const written = ['tc-search', 'tc-borrow', 'tc-return', 'tc-overdue']
  /** What generation returns: the file each written test was saved with. */
  const writtenFiles = Object.fromEntries([...planned, pickedUp].filter((t) => written.includes(t._id)).map((t) => [t._id, t.file]))

  let runDir = ''
  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-tests-results-'))
    Object.assign(process.env, { OTTOTESTER_WORKSPACE_ID: 'ws-1', OTTOTESTER_VARIANT_ID: 'variant-1', OTTOTESTER_RUN_TYPE: 'discovery' })
  })
  afterAll(async () => {
    await server.close()
    for (const k of ENV_KEYS) delete process.env[k]
    fs.rmSync(runDir, { recursive: true, force: true })
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  /** Step 1, writing: the writer saves a script for each test it wrote. */
  async function saveScripts(runId: string): Promise<Map<string, string>> {
    const idByTestCase = new Map<string, string>()
    for (const tc of [...planned, pickedUp].filter((t) => written.includes(t._id))) {
      const doc = await TestScript.create({
        workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'variant-1', testCaseId: tc._id, name: tc.name,
        scriptCode: `// testCaseId=${tc._id}\n`, hash: `h-${runId}-${tc._id}`, createdByRunId: runId,
      })
      idByTestCase.set(tc._id, String(doc._id))
    }
    return idByTestCase
  }

  const testOf = (file: string, title: string): TestCase => ({
    title, location: { file: path.join(runDir, file), line: 1, column: 1 },
    outcome: () => 'expected', parent: { project: () => PROJECT },
  }) as unknown as TestCase
  const resultOf = (status: TestResult['status'], extra: Record<string, unknown> = {}): TestResult => ({
    status, duration: 5, retry: 0, startTime: new Date(), steps: [], errors: [], attachments: [], ...extra,
  }) as unknown as TestResult

  /** Step 3, running: the tests the writer wrote run, through a reporter
   * that reads the run's manifest. */
  async function runTests(make: () => Reporter, runId: string): Promise<void> {
    const tests = [
      [testOf('tests/search-books-by-title.spec.ts', 'Search books by title'), resultOf('passed')],
      [testOf('tests/borrow-a-book.spec.ts', 'Borrow a book'), resultOf('failed', { error: { message: 'waiting for selector "#borrow"' } })],
      [testOf('tests/return-a-loan.spec.ts', 'returns a loan'), resultOf('passed')],
      [testOf('tests/loans/list-overdue-loans.spec.ts', 'List overdue loans'), resultOf('passed')],
    ] as const
    Object.assign(process.env, { OTTOTESTER_RUN_ID: runId }, await server.envFor(runId))
    const reporter = make()
    reporter.onBegin?.({ projects: [PROJECT], configFile: path.join(runDir, 'playwright.config.ts') } as never, { allTests: () => tests.map(([t]) => t) } as never)
    for (const [test, result] of tests) await reporter.onTestEnd?.(test, result)
    await reporter.onEnd?.({ status: 'failed' } as FullResult)
  }

  const forms: Array<[string, () => Reporter]> = [
    ['ts', () => new ResultsReporter()],
    ['bundle', () => new (loadReporterBundle())()],
  ]

  describe.each(forms)('a Create Tests run, with the %s reporter', (form, make) => {
    it('saves a result for each test it wrote, linked to its script, and none for the test it couldn\'t write', async () => {
      const runId = `create-${form}`
      const scriptIds = await saveScripts(runId)

      // Step 2: the run fills its results map from the scripts it wrote,
      // beside a Resume retry already in it, and writes the manifest.
      const scriptIdByKey = new Map([[resultKeyOf('tests/retried.spec.ts', 'A retried test'), 'script-retried']])
      for (const [key, id] of await writtenScriptIdsByKey(runId, written, writtenFiles)) scriptIdByKey.set(key, id)
      process.env.OTTOTESTER_MANIFEST_PATH = writeResultsManifest(runDir, scriptIdByKey)
      const manifest = JSON.parse(fs.readFileSync(process.env.OTTOTESTER_MANIFEST_PATH, 'utf-8')) as Record<string, string>
      expect(Object.values(manifest).sort()).toEqual([...scriptIds.values(), 'script-retried'].sort())

      await runTests(make, runId)

      // Step 4: each written test's result is saved for this run, with its
      // outcome, against its own script.
      const saved = await TestExecution.find({ runId }).lean<Array<{ testName: string; status: string; testScriptId: string | null }>>()
      const byScript = new Map(saved.map((e) => [e.testScriptId, e]))
      expect(saved).toHaveLength(4)
      expect(byScript.get(scriptIds.get('tc-search')!)?.status).toBe('passed')
      expect(byScript.get(scriptIds.get('tc-borrow')!)?.status).toBe('failed')
      // Saved under the title it ran with, though its saved name differs.
      expect(byScript.get(scriptIds.get('tc-return')!)).toMatchObject({ status: 'passed', testName: 'returns a loan' })
      // Keyed by the subfolder file generation saved it with.
      expect(byScript.get(scriptIds.get('tc-overdue')!)?.status).toBe('passed')
      // The test that wasn't written has no script, so no result.
      expect(saved.some((e) => e.testName === 'Renew a loan')).toBe(false)

      // The screens that read saved results show them: the run's results
      // page (its detail reader) and the dashboard's Triage list with
      // Type set to Generation.
      const detail = await getDetailedRunTests({ workspaceId: 'ws-1', runId })
      expect(detail.tests.map((t) => [t.testName, t.status]).sort()).toEqual([
        ['Borrow a book', 'failed'], ['List overdue loans', 'passed'], ['Search books by title', 'passed'], ['returns a loan', 'passed'],
      ])
      const triage = await getTriage({ workspaceId: 'ws-1', variantId: 'variant-1', runType: 'discovery' })
      const triaged = Object.values(triage.buckets).flat() as Array<{ testCaseId: string | null }>
      for (const id of written) expect(triaged.map((t) => t.testCaseId)).toContain(id)
      expect(triaged.map((t) => t.testCaseId)).not.toContain('tc-renew')
    })
  })
}
