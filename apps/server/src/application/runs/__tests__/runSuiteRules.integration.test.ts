/**
 * A suite run from the Run Suite page follows the suite's own rules, as a
 * scheduled run of the suite does, against real Mongo.
 *
 * The rules (one bundle that skips the rest after a failure, and refusing
 * such a suite when it holds tests that need prerequisite tests) are keyed
 * on the suite saved on the run. The Run Suite page picks its suite for
 * one run without saving it to the run setup, so before the run saved its
 * suite, these runs quietly ran as loose tests. Here the run is started
 * through the real `launchRun` and the real save, and its files are
 * written by the real `writeScriptsToDisk`, which reads the saved run and
 * suite back. A suite that can't run is refused by the run builder,
 * before the run is saved or reported as started. Only Playwright's
 * config and the sign-in helpers are stubbed.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The run is not started; its request is handed to the file writer below.
const startTestRun = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun,
  assertAgentPromptPresent: () => undefined,
  AgentPromptRequiredError: class AgentPromptRequiredError extends Error {},
}))
vi.mock('@server/application/ci/triggerHook.js', () => ({
  onRunStart: async () => undefined,
  onRunTerminal: async () => undefined,
}))
vi.mock('@server/infrastructure/playwright/index.js', () => ({
  generatePlaywrightConfig: () => '// playwright.config',
  resolveSlowMotionMs: () => undefined,
  mapCaptureSettings: () => ({ trace: 'off', screenshot: 'off' }),
  STREAMING_REPORTER_CODE: '// streaming',
  resultsReporterSource: () => '// results',
  RESULTS_REPORTER_FILE: 'results-reporter.cjs',
  CLEANUP_COPY_PREFIX: '_cleanup-',
}))
vi.mock('@server/application/fixtures/service.js', () => ({
  getFixturePlans: vi.fn(async () => []),
  materializeFixtureSpecs: vi.fn(async () => 0),
  setupStepFile: (step: { file?: string }) => step.file ?? 'tests/_fixtures/default.spec.ts',
}))

const { launchRun } = await import('@server/application/runs/launchRun.js')
const { TriggerInputError } = await import('@server/application/runs/buildRunRequest.js')
const { writeScriptsToDisk, SuiteNotRunnableError } = await import('@server/application/pipeline/runArtifacts.js')
const scriptRepo = await import('@server/domain/testScripts/scriptRepository.js')
const { specTestCaseIds } = await import('@server/domain/testScripts/scriptWriter.js')
const { Application } = await import('@server/db/models/Application.js')
const { Variant } = await import('@server/db/models/Variant.js')
const { TestCase } = await import('@server/db/models/TestCase.js')
const { TestScript } = await import('@server/db/models/TestScript.js')
const { TestSuite } = await import('@server/db/models/TestSuite.js')
const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
const { TestRun } = await import('@server/db/models/TestRun.js')

const TEST_DB = 'ottotester-run-suite-rules-integration'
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
const reachable = await probeMongo()

afterAll(async () => {
  if (reachable) {
    await mongoose.connection.db!.dropDatabase()
    await mongoose.disconnect()
  }
})

const WS = 'ws-1'
const at = new Date(Date.UTC(2026, 0, 1))

/** "Search" is a skip-the-rest suite of two plain tests. "Offboarding" is
 * one too, but its test needs prerequisite tests. */
async function seed() {
  await Application.collection.insertOne({ _id: 'app-1', workspaceId: WS, name: 'Directory', createdAt: at, updatedAt: at } as never)
  await Variant.collection.insertOne({
    _id: 'var-1', workspaceId: WS, applicationId: 'app-1', name: 'Staging',
    baseUrl: 'https://staging.example.test', status: 'staging', createdAt: at, updatedAt: at,
  } as never)
  const testCase = (id: string, fields: Record<string, unknown>) => ({
    _id: id, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', planId: 'plan-1',
    name: id, type: 'test', status: 'scripted', file: `tests/${id}.spec.ts`, createdAt: at, ...fields,
  })
  await TestCase.collection.insertMany([
    testCase('browse', {}),
    testCase('search', {}),
    testCase('exists', { stateId: 'employee:exists' }),
    testCase('active', { stateId: 'employee:active', dependencies: ['exists'] }),
    testCase('terminate', { dependencies: ['active'] }),
  ] as never[])
  await TestScript.collection.insertMany(['browse', 'search', 'exists', 'active', 'terminate'].map(id => ({
    _id: `sc-${id}`, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', testCaseId: id,
    name: id, scriptCode: `test('${id}', async () => {})\n`, hash: `h-${id}`, createdByRunId: 'run-seed',
    healthStatus: 'passing', createdAt: at, updatedAt: at,
  })) as never[])
  const suite = (id: string, name: string, testCaseIds: string[]) => ({
    _id: id, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name, testCaseIds,
    isWorkflow: true, onMemberFailure: 'skip-rest', createdAt: at, updatedAt: at,
  })
  await TestSuite.collection.insertMany([
    suite('suite-search', 'Search', ['browse', 'search']),
    suite('suite-offboarding', 'Offboarding', ['terminate']),
  ] as never[])
  // The variant's Run Tests settings, saved with All tests.
  await RunTemplate.collection.insertOne({
    _id: 'tpl-all', workspaceId: WS, variantId: 'var-1', kind: 'replay', pool: 'manual',
    name: 'Run Tests', browser: 'chromium', suiteId: '__all__', createdAt: at, updatedAt: at,
  } as never)
}

const browserConfig = { type: 'chromium', headless: true, timeout: 30000 } as never

/** Start a run the way the Run Suite page does, then write its files. */
async function runSuiteAndWrite(suiteId: string, runDir: string) {
  startTestRun.mockClear()
  await launchRun({ templateId: 'tpl-all', settingsOverride: { suiteId, testCaseIds: [] } })
  expect(startTestRun).toHaveBeenCalledOnce()
  const [request] = startTestRun.mock.calls[0] as unknown as [{ id: string; testCaseIds: string[] }]
  const scripts = await scriptRepo.findByTestCaseIds(request.testCaseIds)
  return writeScriptsToDisk(scripts, runDir, request as never, browserConfig)
}

describe.skipIf(!reachable)('a Run Suite run follows the suite\'s rules', () => {
  let runDir: string
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-suite-rules-'))
  })
  afterEach(() => fs.rmSync(runDir, { recursive: true, force: true }))

  it('runs a skip-the-rest suite as one bundle that skips the rest after a failure', async () => {
    const result = await runSuiteAndWrite('suite-search', runDir)
    expect(result.scriptCount).toBe(2)
    const file = path.join(runDir, 'tests', 'search.workflow.spec.ts')
    const code = fs.readFileSync(file, 'utf8')
    expect(specTestCaseIds(code)).toEqual(['browse', 'search'])
    expect(code).toContain("test.describe.serial('Search'")
  })

  it('refuses a skip-the-rest suite whose tests need prerequisite tests, before the run is saved or started', async () => {
    startTestRun.mockClear()
    const err = await launchRun({ templateId: 'tpl-all', settingsOverride: { suiteId: 'suite-offboarding', testCaseIds: [] } })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TriggerInputError)
    expect((err as InstanceType<typeof TriggerInputError>).httpStatus).toBe(400)
    expect((err as Error).message).toContain('The suite "Offboarding" skips the rest of its tests after a failure')
    expect(await TestRun.countDocuments({})).toBe(0)
    expect(startTestRun).not.toHaveBeenCalled()
  })

  it('still refuses at the file writer when the suite changed after the run started', async () => {
    // Started while Search held only plain tests; a test that needs
    // prerequisite tests reached it before its files were written.
    startTestRun.mockClear()
    await launchRun({ templateId: 'tpl-all', settingsOverride: { suiteId: 'suite-search', testCaseIds: [] } })
    const [request] = startTestRun.mock.calls[0] as unknown as [{ id: string }]
    const scripts = await scriptRepo.findByTestCaseIds(['browse', 'terminate'])
    const err = await writeScriptsToDisk(scripts, runDir, request as never, browserConfig).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SuiteNotRunnableError)
    expect(fs.existsSync(path.join(runDir, 'tests', 'terminate.spec.ts'))).toBe(false)
  })
})
