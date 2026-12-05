/**
 * The report readers on a test that ran in more than one copy of a chain
 * (ADR 0041), against real Mongoose.
 *
 * The results reporter stores such a test as one document per run, from the
 * copy that speaks for it, with every copy's outcome nested inside. The
 * readers were left unchanged on purpose: they read that one document. This
 * writes two runs through the real reporter, which saves through the real
 * results route with each run's token, and runs the detailed-run and
 * flaky-test readers on what it stored:
 *
 *   - run 1: "Create an employee" fails in the copy for "Terminate an
 *     employee" (with a stack and a screenshot), then fails in the shared
 *     copy with neither, so the shared copy speaks for it;
 *   - run 2: both copies pass.
 *
 * Only a real document shows an `$unset` taking effect, which the earlier
 * copy's stack and screenshot depend on.
 *
 * Probe-and-skip on local Mongo (27018); runs in CI.
 */
import mongoose from 'mongoose'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TestCase, TestResult, FullResult } from '@playwright/test/reporter'

const TEST_DB = 'ottotester-own-copy-results-integration-test'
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

if (!mongoReachable) {
  describe.skip('report readers on own copies: real-Mongoose integration', () => {
    it('skipped: local Mongo on 27018 not reachable', () => undefined)
  })
} else {
  const { ResultsReporter } = await import('@server/infrastructure/playwright/resultsReporter.js')
  const { getDetailedRunTests } = await import('../detailedRun.js')
  const { getTriage } = await import('../triage.js')
  const runRepo = await import('@server/domain/testRuns/runRepository.js')
  const { dedupeAndWarn, recordResult, summarizeResults } = await import('@server/application/pipeline/resultDedup.js')
  const { resultKeyOf } = await import('@server/infrastructure/playwright/resultKey.js')
  const { startResultsServer } = await import('@server/infrastructure/playwright/__tests__/_resultsServer.js')
  const server = await startResultsServer()

  const SHARED = { name: 'Provides employee:exists', metadata: {} }
  const COPY = { name: 'Provides employee:exists (copy for Terminate an employee)', metadata: { copy: 'tc-terminate', copyFor: 'Terminate an employee' } }
  const testIn = (project: { name: string; metadata: object }): TestCase => ({
    title: 'Create an employee', location: { file: '/runs/r/tests/create.spec.ts', line: 1, column: 1 },
    outcome: () => 'expected', parent: { project: () => project },
  }) as unknown as TestCase
  const resultOf = (status: TestResult['status'], extra: Record<string, unknown> = {}): TestResult => ({
    status, duration: 5, retry: 0, startTime: new Date(), steps: [], errors: [], attachments: [], ...extra,
  }) as unknown as TestResult

  let manifestPath = ''

  /** One run through the real reporter: each copy's end, in order, then the pass's end. */
  async function runThrough(runId: string, ends: Array<[TestCase, TestResult]>): Promise<void> {
    Object.assign(process.env, {
      OTTOTESTER_WORKSPACE_ID: 'ws-1', OTTOTESTER_VARIANT_ID: 'variant-1', OTTOTESTER_RUN_ID: runId,
      OTTOTESTER_RUN_TYPE: 'replay', OTTOTESTER_MANIFEST_PATH: manifestPath,
    }, await server.envFor(runId))
    const reporter = new ResultsReporter()
    reporter.onBegin({ projects: [SHARED, COPY], configFile: '/runs/r/playwright.config.ts' } as never, { allTests: () => [testIn(SHARED), testIn(COPY)] } as never)
    for (const [test, result] of ends) await reporter.onTestEnd(test, result)
    await reporter.onEnd({ status: 'passed' } as FullResult)
  }

  beforeAll(async () => {
    await mongoose.connection.db!.dropDatabase()
    manifestPath = path.join(os.tmpdir(), `own-copy-results-${Date.now()}.json`)
    fs.writeFileSync(manifestPath, JSON.stringify({ [resultKeyOf('tests/create.spec.ts', 'Create an employee')]: 'script-create' }))
    const shared = testIn(SHARED)
    const copy = testIn(COPY)
    await runThrough('run-1', [
      [copy, resultOf('failed', {
        error: { message: 'copy failed', stack: 'at create.spec.ts:3' },
        attachments: [{ name: 'screenshot', path: '/runs/r/test-results/copy/test-failed-1.png', contentType: 'image/png' }],
      })],
      [shared, resultOf('failed', { error: { message: 'shared failed' } })],
    ])
    // A later run, so the triage window holds both.
    await new Promise(resolve => setTimeout(resolve, 20))
    await runThrough('run-2', [[shared, resultOf('passed')], [copy, resultOf('passed')]])
  })
  afterAll(async () => {
    await server.close()
    for (const k of ['OTTOTESTER_WORKSPACE_ID', 'OTTOTESTER_VARIANT_ID', 'OTTOTESTER_RUN_ID', 'OTTOTESTER_RUN_TYPE', 'OTTOTESTER_MANIFEST_PATH', 'OTTOTESTER_BACKEND_URL', 'OTTOTESTER_RUN_TOKEN']) delete process.env[k]
    fs.rmSync(manifestPath, { force: true })
    await mongoose.connection.db?.dropDatabase()
    await mongoose.disconnect()
  })

  describe('the run page after a reload', () => {
    it('reads back each test\'s row and copy outcomes as they were saved', async () => {
      type Result = import('@server/types/index.js').TestResult
      const result = (name: string, status: Result['status'], extra: Partial<Result> = {}): Result =>
        ({ id: `${name}-${extra.copy ?? 'shared'}`, runId: 'run-reload', category: 'crud', name, status, steps: [], duration: 3, ...extra })
      const copy = { copy: 'tc-terminate', copyFor: 'Terminate an employee', order: 2 }
      const results: Result[] = []
      recordResult(results, result('Create an employee', 'passed'))
      recordResult(results, result('Create an employee', 'failed', { ...copy, error: 'boom' }))
      recordResult(results, result('Terminate an employee', 'skipped', { ...copy, error: 'Didn\'t run because "Create an employee" failed.' }))
      recordResult(results, result('Search', 'passed'))
      const saved = dedupeAndWarn(results)

      await runRepo.create({ _id: 'run-reload', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'variant-1', templateId: 'tpl-1', status: 'running' } as never)
      await runRepo.updateRunStatus('run-reload', { status: 'completed', results: saved, summary: summarizeResults(saved) })
      const reloaded = (await runRepo.findOneByIdInWorkspace('run-reload', 'ws-1'))!.toObject().results

      // The working project order isn't saved; everything else reads back as it was.
      const withoutOrder = saved.map(r => ({
        name: r.name, status: r.status, error: r.error,
        copies: r.copies?.map(({ order: _order, ...c }) => c),
      }))
      expect(reloaded.map((r: any) => ({ name: r.name, status: r.status, error: r.error, copies: r.copies })))
        .toEqual(withoutOrder)
      expect(reloaded.find((r: any) => r.name === 'Create an employee').copies).toEqual([
        { status: 'passed', duration: 3 },
        { copy: 'tc-terminate', copyFor: 'Terminate an employee', status: 'failed', duration: 3, error: 'boom' },
      ])
    })
  })

  describe('report readers on a test with own copies', () => {
    it('the detailed run shows one row, with the evidence of the copy that speaks for it only', async () => {
      const { tests } = await getDetailedRunTests({ workspaceId: 'ws-1', runId: 'run-1' })
      expect(tests).toHaveLength(1)
      expect(tests[0]).toMatchObject({ testName: 'Create an employee', status: 'failed', errorMessage: 'In the shared copy: shared failed' })
      // The copy for Terminate failed first; its stack and screenshot were
      // cleared when the shared copy came to speak for the test.
      expect(tests[0]!.errorStack).toBeUndefined()
      expect(tests[0]!.attachments).toEqual([])
    })

    it('the triage list counts the test once per run: one failure in two runs makes it flaky', async () => {
      // Each run has two copies of the test; counted per copy, it would
      // read as two failures and two passes, or as two tests.
      const triage = await getTriage({ workspaceId: 'ws-1', variantId: 'variant-1', runType: 'replay' })
      expect(triage.bucketMeta.flaky.total).toBe(1)
      expect(triage.buckets.flaky).toEqual([expect.objectContaining({
        testName: 'Create an employee', last12Outcomes: ['fail', 'pass'], flakeRate: 0.5,
      })])
    })
  })
}
