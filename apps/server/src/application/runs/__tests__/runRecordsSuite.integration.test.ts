/**
 * Every way of starting a run saves the suite its tests came from,
 * against real Mongo.
 *
 * The suite filters on the dashboard, triage and Compare runs read the
 * saved `testSuiteId`, and so do the suite's run rules (grouping, "skip
 * the rest"). The Run button once saved no suite at all, and the other
 * start paths copied the template's saved field, which is wrong when a
 * single run picks its own suite or its own tests. Each start path here
 * goes through the real `buildRunRequest` and the real run save; only the
 * run itself is stubbed.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pass = (req: Request, _res: ExpressResponse, next: NextFunction) => {
  ;(req as unknown as { user: unknown }).user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
  next()
}
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireSession: pass,
  requireWorkspaceMember: pass,
  requireWorkspacePermission: () => pass,
}))
// The run is not under test, only the record saved before it starts.
const startTestRun = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun,
  assertAgentPromptPresent: () => undefined,
  AgentPromptRequiredError: class AgentPromptRequiredError extends Error {},
}))
vi.mock('@server/application/runs/admissionGate.js', () => ({
  admitRun: async () => undefined,
  runKindFromTestCaseIds: () => 'replay',
  PlanError: class PlanError extends Error {},
}))
vi.mock('@server/application/ci/triggerHook.js', () => ({
  onRunStart: async () => undefined,
  onRunTerminal: async () => undefined,
}))
vi.mock('@server/application/notifications/index.js', () => ({
  notifyEvent: async () => undefined,
}))

const v1RunsRouter = (await import('@server/routes/v1/runs.js')).default
const { launchRun } = await import('@server/application/runs/launchRun.js')
const { dispatchPipelineRun } = await import('@server/application/runs/dispatchPipelineRun.js')
const { dispatchSchedule } = await import('@server/application/scheduling/dispatcher.js')
const { dispatchMatchedRules, dispatchRerunFromCheckRun, _clearDedupeCacheForTests } = await import('@server/application/ci/triggerDispatcher.js')
const { findRunIdsBySuite, findRunsByDateWindow, findRunsByReleaseTag } = await import('@server/domain/testRuns/runRepository.js')
const { Application } = await import('@server/db/models/Application.js')
const { Variant } = await import('@server/db/models/Variant.js')
const { TestCase } = await import('@server/db/models/TestCase.js')
const { TestSuite } = await import('@server/db/models/TestSuite.js')
const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
const { ScheduledRun } = await import('@server/db/models/ScheduledRun.js')
const { TestRun } = await import('@server/db/models/TestRun.js')
const { TestScript } = await import('@server/db/models/TestScript.js')
const { TestExecution } = await import('@server/db/models/TestExecution.js')

const TEST_DB = 'ottotester-run-records-suite-integration'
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
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute))

/** One app and variant, three tests, suite A (t1, t2) and suite B (t3),
 * and run setups saved with each kind of test choice. */
async function seed() {
  await Application.collection.insertOne({ _id: 'app-1', workspaceId: WS, name: 'Shop', createdAt: at(0), updatedAt: at(0) } as never)
  await Variant.collection.insertOne({
    _id: 'var-1', workspaceId: WS, applicationId: 'app-1', name: 'Staging',
    baseUrl: 'https://staging.example.test', status: 'staging', createdAt: at(0), updatedAt: at(0),
  } as never)
  await TestCase.collection.insertMany(['t1', 't2', 't3'].map((id, i) => ({
    _id: id, workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', planId: 'plan-1',
    name: id, type: 'test', status: 'scripted', createdAt: at(1 + i),
  })) as never[])
  await TestSuite.collection.insertMany([
    { _id: 'suite-a', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name: 'Checkout', testCaseIds: ['t1', 't2'], createdAt: at(0), updatedAt: at(0) },
    { _id: 'suite-b', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', name: 'Search', testCaseIds: ['t3'], createdAt: at(0), updatedAt: at(0) },
  ] as never[])
  const template = (id: string, fields: Record<string, unknown>) => ({
    _id: id, workspaceId: WS, variantId: 'var-1', kind: 'replay', pool: 'manual',
    name: id, browser: 'chromium', createdAt: at(0), updatedAt: at(0), ...fields,
  })
  await RunTemplate.collection.insertMany([
    // The variant's Run Tests settings, saved with All tests. The Run
    // Suite page starts runs from these, picking its suite for one run.
    template('tpl-all', { suiteId: '__all__' }),
    template('tpl-a', { suiteId: 'suite-a' }),
    // A chosen list wins over the suite field.
    template('tpl-list', { suiteId: 'suite-a', testCaseIds: ['t1'] }),
  ] as never[])
}

/** What the Run Suite page sends for one run of a suite. */
const runSuite = (suiteId: string) => ({ suiteId, testCaseIds: [] })

async function savedSuite(runId: string): Promise<string | undefined> {
  const run = await TestRun.findById(runId).lean()
  expect(run).not.toBeNull()
  return run!.testSuiteId
}

/** The one run in the collection; for start paths that don't return its id. */
async function onlyRunSuite(): Promise<string | undefined> {
  const runs = await TestRun.find({}).lean()
  expect(runs).toHaveLength(1)
  return runs[0]!.testSuiteId
}

let server: ReturnType<typeof createServer>
let base = ''

async function startThroughV1(templateId: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ templateId }),
  })
  expect(res.status).toBe(202)
  return ((await res.json()) as { runId: string }).runId
}

describe.skipIf(!reachable)('each start path saves the suite its tests came from', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    startTestRun.mockClear()
    _clearDedupeCacheForTests()
    await new Promise<void>((resolve) => {
      const app = express()
      app.use(express.json())
      app.use('/api/v1', v1RunsRouter)
      server = createServer(app)
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  describe('the Run button and the admin route (launchRun)', () => {
    it('saves the suite picked for one run on the Run Suite page, not the saved All tests', async () => {
      const { runId } = await launchRun({ templateId: 'tpl-all', settingsOverride: runSuite('suite-a') })
      expect(await savedSuite(runId)).toBe('suite-a')
    })

    it("saves the template's own suite when nothing is picked for the run", async () => {
      const { runId } = await launchRun({ templateId: 'tpl-a' })
      expect(await savedSuite(runId)).toBe('suite-a')
    })

    it('saves no suite for All tests, rather than the All tests choice', async () => {
      const { runId } = await launchRun({ templateId: 'tpl-all' })
      expect(await savedSuite(runId)).toBe('')
    })

    it('saves no suite for picked tests, even on a template with a suite', async () => {
      const { runId } = await launchRun({ templateId: 'tpl-a', settingsOverride: { suiteId: '__all__', testCaseIds: ['t1'] } })
      expect(await savedSuite(runId)).toBe('')
    })
  })

  describe('the v1 runs API', () => {
    it("saves the template's suite", async () => {
      expect(await savedSuite(await startThroughV1('tpl-a'))).toBe('suite-a')
    })

    it('saves no suite for All tests or a chosen list', async () => {
      expect(await savedSuite(await startThroughV1('tpl-all'))).toBe('')
      expect(await savedSuite(await startThroughV1('tpl-list'))).toBe('')
    })
  })

  describe('the pipeline API', () => {
    it("saves the template's suite, and none for a chosen list", async () => {
      const a = await dispatchPipelineRun({ workspaceId: WS, templateId: 'tpl-a', apiKeyId: 'key-1' })
      expect(await savedSuite(a.runId)).toBe('suite-a')
      const list = await dispatchPipelineRun({ workspaceId: WS, templateId: 'tpl-list', apiKeyId: 'key-1' })
      expect(await savedSuite(list.runId)).toBe('')
    })
  })

  describe('the scheduler', () => {
    it("saves the template's suite", async () => {
      await ScheduledRun.collection.insertOne({
        _id: 'sched-1', workspaceId: WS, variantId: 'var-1', templateId: 'tpl-a', templateName: 'tpl-a',
        frequency: 'daily', cronExpression: '0 3 * * *', timezone: 'UTC',
        startDate: at(0), status: 'active', nextRunAt: new Date(Date.now() - 60_000),
        createdAt: at(0), updatedAt: at(0),
      } as never)
      await dispatchSchedule('sched-1')
      expect(await onlyRunSuite()).toBe('suite-a')
    })
  })

  describe('a CI trigger', () => {
    const event = { provider: 'github' as const, repoIdentifier: 'acme/shop', branch: 'main', sha: 'a'.repeat(40) }

    it("saves the template's suite", async () => {
      await dispatchMatchedRules([{ _id: 'rule-1', templateId: 'tpl-a' } as never], event, WS)
      expect(await onlyRunSuite()).toBe('suite-a')
    })

    it('saves no suite for All tests', async () => {
      await dispatchMatchedRules([{ _id: 'rule-1', templateId: 'tpl-all' } as never], event, WS)
      expect(await onlyRunSuite()).toBe('')
    })
  })

  it('saves no suite on a CI re-run of only the failed tests, which names its own tests', async () => {
    // A finished suite A run where t2 failed, traced through its script.
    await TestRun.collection.insertOne({
      _id: 'run-first', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', templateId: 'tpl-a',
      testSuiteId: 'suite-a', status: 'completed', startedAt: at(5), results: [{ id: 'r-1', name: 't2', status: 'failed' }],
    } as never)
    await TestScript.collection.insertOne({
      _id: 'sc-t2', workspaceId: WS, applicationId: 'app-1', variantId: 'var-1', testCaseId: 't2',
      name: 't2', scriptCode: '// t2', hash: 'h-t2', createdByRunId: 'run-first', createdAt: at(0), updatedAt: at(0),
    } as never)
    await TestExecution.collection.insertOne({
      _id: 'ex-1', workspaceId: WS, runId: 'run-first', testScriptId: 'sc-t2', testFile: 'tests/t2.spec.ts',
      status: 'failed', createdAt: at(6),
    } as never)

    await dispatchRerunFromCheckRun('run-first', 'failed-only')

    const retry = await TestRun.findOne({ _id: { $ne: 'run-first' } }).lean()
    expect(retry).not.toBeNull()
    expect(startTestRun).toHaveBeenCalledOnce()
    const [request] = startTestRun.mock.calls[0] as unknown as [{ testCaseIds: string[] }]
    expect(request.testCaseIds).toEqual(['t2'])
    expect(retry!.testSuiteId).toBe('')
  })

  it("the suite filter returns exactly the suite's runs, and not another suite's", async () => {
    const first = await launchRun({ templateId: 'tpl-all', settingsOverride: runSuite('suite-a') })
    const second = await launchRun({ templateId: 'tpl-all', settingsOverride: runSuite('suite-a') })
    const other = await launchRun({ templateId: 'tpl-all', settingsOverride: runSuite('suite-b') })
    await launchRun({ templateId: 'tpl-all' })

    const suiteA = [first.runId, second.runId].sort()

    // The dashboard and triage.
    expect((await findRunIdsBySuite(WS, 'var-1', 'suite-a', 100)).sort()).toEqual(suiteA)
    expect(await findRunIdsBySuite(WS, 'var-1', 'suite-b', 100)).toEqual([other.runId])

    // Compare runs, by date and by release.
    const window = { workspaceId: WS, variantId: 'var-1', from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000), cap: 100 }
    const byDate = await findRunsByDateWindow({ ...window, suiteId: 'suite-a' })
    expect(byDate.runs.map(r => r.runId).sort()).toEqual(suiteA)
    await TestRun.updateMany({}, { $set: { 'tags.release': 'v2' } })
    const byRelease = await findRunsByReleaseTag({ workspaceId: WS, variantId: 'var-1', release: 'v2', suiteId: 'suite-a', cap: 100 })
    expect(byRelease.runs.map(r => r.runId).sort()).toEqual(suiteA)
  })
})
