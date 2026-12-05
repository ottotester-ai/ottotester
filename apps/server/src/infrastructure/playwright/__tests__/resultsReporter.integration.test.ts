/**
 * The results reporter's result saves against real Mongo, two ways: the TS
 * class, and the bundle a run loads. Both post to the real results route
 * on a real server, with the run's real token (`_resultsServer.ts`), and
 * the route writes to Mongo. Only a real document shows an `$unset`
 * taking effect, which a healed test's cleared error depends on.
 * `resultsReporter.saves.test.ts` runs the same cases, and the end-of-run
 * waits, against stand-ins.
 *
 * Each case is two passes of one test in one run, each through a reporter
 * of its own, as a heal check is: a failure, then a pass or a second
 * failure.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Reporter, TestCase, TestResult, FullResult } from '@playwright/test/reporter'

const TEST_DB = 'ottotester-reporter-saves-integration-test'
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
  describe.skip('reporter saves: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { ResultsReporter } = await import('@server/infrastructure/playwright/resultsReporter.js')
  const { loadReporterBundle } = await import('./_reporterBundle.js')
  const { TestExecution } = await import('@server/db/models/TestExecution.js')
  const { RunExecutionSummary } = await import('@server/db/models/RunExecutionSummary.js')
  const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')
  const { startResultsServer } = await import('./_resultsServer.js')
  const server = await startResultsServer()

  const PROJECT = { name: 'Chromium', metadata: {}, dependencies: [] }
  const search = {
    title: 'Search', location: { file: '/runs/r/tests/search.spec.ts', line: 1, column: 1 },
    outcome: () => 'expected', parent: { project: () => PROJECT },
  } as unknown as TestCase
  const resultOf = (status: TestResult['status'], extra: Record<string, unknown> = {}): TestResult => ({
    status, duration: 5, retry: 0, startTime: new Date(), steps: [], errors: [], attachments: [], ...extra,
  }) as unknown as TestResult

  /** Each form, as a run's Playwright process makes a new reporter. */
  const forms: Array<[string, () => Reporter]> = [
    ['ts', () => new ResultsReporter()],
    ['bundle', () => new (loadReporterBundle())()],
  ]

  /** One pass of "Search" in a run, through a new reporter, saving with
   * the run's own token. */
  async function pass(make: () => Reporter, runId: string, result: TestResult): Promise<void> {
    Object.assign(process.env, { OTTOTESTER_RUN_ID: runId }, await server.envFor(runId))
    const reporter = make()
    reporter.onBegin?.({ projects: [PROJECT], configFile: '/runs/r/playwright.config.ts' } as never, { allTests: () => [search] } as never)
    await reporter.onTestEnd?.(search, result)
    await reporter.onEnd?.({ status: 'passed' } as FullResult)
  }
  const stored = (runId: string) => TestExecution.findOne({ runId, testName: 'Search' }).lean<Record<string, unknown>>()

  let manifestPath = ''
  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
    manifestPath = path.join(os.tmpdir(), `reporter-saves-${Date.now()}.json`)
    fs.writeFileSync(manifestPath, JSON.stringify({ [resultKeyOf('tests/search.spec.ts', 'Search')]: 'script-search' }))
    Object.assign(process.env, {
      OTTOTESTER_WORKSPACE_ID: 'ws-1', OTTOTESTER_VARIANT_ID: 'variant-1', OTTOTESTER_RUN_TYPE: 'replay',
      OTTOTESTER_MANIFEST_PATH: manifestPath,
    })
  })
  afterAll(async () => {
    await server.close()
    for (const k of ENV_KEYS) delete process.env[k]
    fs.rmSync(manifestPath, { force: true })
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe.each(forms)('the %s reporter', (form, make) => {
    it("clears a failed first pass's error, stack, type and screenshot when the heal check passes", async () => {
      const runId = `heal-${form}`
      await pass(make, runId, resultOf('failed', {
        error: { message: 'waiting for selector "#results"', stack: 'at search.spec.ts:7' },
        attachments: [{ name: 'screenshot', path: '/runs/r/test-results/search/test-failed-1.png', contentType: 'image/png' }],
      }))
      expect(await stored(runId)).toMatchObject({ status: 'failed', errorType: 'selector-not-found', errorStack: 'at search.spec.ts:7' })

      await pass(make, runId, resultOf('passed'))
      const doc = await stored(runId)
      expect(doc!.status).toBe('passed')
      // The heal check found the first pass's result by run, file and name,
      // and saved over it rather than beside it.
      expect(await TestExecution.countDocuments({ runId })).toBe(1)
      for (const field of ['errorMessage', 'errorStack', 'errorType', 'attachments']) expect(doc).not.toHaveProperty(field)
    })

    it("keeps the second failure's message and type, and no stack from the first", async () => {
      const runId = `refail-${form}`
      await pass(make, runId, resultOf('failed', { error: { message: 'waiting for selector "#results"', stack: 'at search.spec.ts:7' } }))
      await pass(make, runId, resultOf('failed', { error: { message: 'net::ERR_CONNECTION_REFUSED at /search' } }))

      const doc = await stored(runId)
      expect(doc).toMatchObject({ status: 'failed', errorMessage: 'net::ERR_CONNECTION_REFUSED at /search', errorType: 'network-error' })
      expect(doc).not.toHaveProperty('errorStack')
    })

    // A heal check's issue recount finds the results it saved by this.
    it('saves the pass that saved the result, and moves it on the heal check', async () => {
      const runId = `pass-${form}`
      await pass(make, runId, resultOf('failed', { error: { message: 'waiting for selector "#results"' } }))
      expect((await stored(runId))!.runPass).toBe('first')

      process.env.OTTOTESTER_RUN_PASS = 'heal-1'
      try {
        await pass(make, runId, resultOf('passed'))
      } finally {
        delete process.env.OTTOTESTER_RUN_PASS
      }
      expect((await stored(runId))!.runPass).toBe('heal-1')
    })

    // The run's Playwright process runs a team's own code, which could set
    // the reporter's settings to anything: the token decides.
    it("saves into the run, workspace and variant the token is for, whatever the reporter's settings name", async () => {
      const runId = `scope-${form}`
      await server.tokenFor(runId, 'ws-1')
      process.env.OTTOTESTER_WORKSPACE_ID = 'ws-other'
      process.env.OTTOTESTER_VARIANT_ID = 'variant-other'
      try {
        await pass(make, runId, resultOf('passed', { steps: [{ title: 'click', category: 'pw:api', duration: 1, startTime: new Date('2026-11-20T10:00:00Z'), steps: [] }] }))
      } finally {
        process.env.OTTOTESTER_WORKSPACE_ID = 'ws-1'
        process.env.OTTOTESTER_VARIANT_ID = 'variant-1'
      }
      const doc = await stored(runId)
      expect(doc).toMatchObject({ workspaceId: 'ws-1', variantId: 'variant-1', status: 'passed', testScriptId: 'script-search', schemaVersion: 4 })
      // Dates sent as text are saved as dates.
      expect((doc!.steps as Array<{ startedAt: unknown }>)[0]!.startedAt).toEqual(new Date('2026-11-20T10:00:00Z'))
      expect(doc!.createdAt).toBeInstanceOf(Date)
      expect(await RunExecutionSummary.findOne({ runId }).lean()).toMatchObject({ _id: runId, workspaceId: 'ws-1', variantId: 'variant-1', totalTests: 1, passed: 1, runType: 'replay' })
    })
  })
}
