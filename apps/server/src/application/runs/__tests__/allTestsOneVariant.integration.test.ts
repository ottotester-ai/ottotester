/**
 * A Run Tests template set to "All tests" runs only its own variant's
 * tests, against real Mongo, whether started by hand or by the scheduler.
 *
 * Real Mongo because the bug this guards was a query: "All tests" read
 * every test with the app's id, so a run on Staging also ran Production's
 * tests against Staging. A mocked repository answers whatever it is told
 * and could not show which query ran.
 *
 * Both ways of starting a run go through `buildRunRequest`. A start by
 * hand goes through the real v1 route; a scheduled one through the real
 * dispatcher, claiming a real schedule. The run itself is stubbed: only
 * the tests it was handed are under test. Each case uses both forms of
 * "All tests": no suite saved (the auto-created Default Replay), and the
 * All tests choice (`'__all__'`).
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
// The run is not under test, only the tests it is handed.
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
const { dispatchSchedule } = await import('@server/application/scheduling/dispatcher.js')
const { Application } = await import('@server/db/models/Application.js')
const { Variant } = await import('@server/db/models/Variant.js')
const { TestCase } = await import('@server/db/models/TestCase.js')
const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
const { ScheduledRun } = await import('@server/db/models/ScheduledRun.js')
const { TestRun } = await import('@server/db/models/TestRun.js')
const { TestScript } = await import('@server/db/models/TestScript.js')
const scriptRepo = await import('@server/domain/testScripts/scriptRepository.js')
const { updateScriptHealthStatus } = await import('@server/application/pipeline/healthUpdater.js')

const TEST_DB = 'ottotester-all-tests-one-variant-integration'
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

/** An app with Production and Staging, and a second app with one variant.
 * Tests are added per case. */
async function seed() {
  await Application.collection.insertMany([
    { _id: 'app-shop', workspaceId: WS, name: 'Demo Shop', createdAt: at(0), updatedAt: at(0) },
    { _id: 'app-solo', workspaceId: WS, name: 'Solo', createdAt: at(0), updatedAt: at(0) },
  ] as never[])
  await Variant.collection.insertMany([
    { _id: 'var-prod', workspaceId: WS, applicationId: 'app-shop', name: 'Production', baseUrl: 'https://shop.example.test', status: 'production', createdAt: at(0), updatedAt: at(0) },
    { _id: 'var-stg', workspaceId: WS, applicationId: 'app-shop', name: 'Staging', baseUrl: 'https://staging.shop.example.test', status: 'staging', createdAt: at(0), updatedAt: at(0) },
    { _id: 'var-solo', workspaceId: WS, applicationId: 'app-solo', name: 'Only', baseUrl: 'https://solo.example.test', status: 'development', createdAt: at(0), updatedAt: at(0) },
  ] as never[])
}

async function addTests(variantId: string, applicationId: string, ids: string[], fromMinute: number) {
  await TestCase.collection.insertMany(ids.map((id, i) => ({
    _id: id, workspaceId: WS, applicationId, variantId, planId: `plan-${variantId}`,
    name: id, type: 'test', status: 'scripted', createdAt: at(fromMinute + i),
  })) as never[])
}

/** Both forms of "All tests" on a variant: no suite saved, and `__all__`. */
const ALL_TESTS_FORMS = [
  { form: 'no suite saved', fields: {} },
  { form: 'the All tests choice', fields: { suiteId: '__all__' } },
] as const

async function template(id: string, variantId: string, fields: Record<string, unknown>) {
  await RunTemplate.collection.insertOne({
    _id: id, workspaceId: WS, variantId, kind: 'replay', pool: 'manual',
    name: id, browser: 'chromium', createdAt: at(0), updatedAt: at(0), ...fields,
  } as never)
}

let server: ReturnType<typeof createServer>
let base = ''

async function startByHand(templateId: string) {
  const res = await fetch(`${base}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ templateId }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** A schedule of the template, due now, dispatched once. */
async function startOnSchedule(templateId: string, variantId: string): Promise<void> {
  const id = `sched-${templateId}`
  await ScheduledRun.collection.insertOne({
    _id: id, workspaceId: WS, variantId, templateId, templateName: templateId,
    frequency: 'daily', cronExpression: '0 3 * * *', timezone: 'UTC',
    startDate: at(0), status: 'active', nextRunAt: new Date(Date.now() - 60_000),
    createdAt: at(0), updatedAt: at(0),
  } as never)
  await dispatchSchedule(id)
}

/** The test ids the one run started was handed. */
function handedTests(): string[] {
  expect(startTestRun).toHaveBeenCalledOnce()
  const [request] = startTestRun.mock.calls[0] as unknown as [{ testCaseIds: string[] }]
  return request.testCaseIds
}

describe.skipIf(!reachable)('"All tests" runs only its own variant\'s tests', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    startTestRun.mockClear()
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

  describe('two variants, each with its own tests', () => {
    beforeEach(async () => {
      await addTests('var-prod', 'app-shop', ['prod-checkout', 'prod-search'], 1)
      await addTests('var-stg', 'app-shop', ['stg-checkout', 'stg-search'], 10)
    })

    for (const { form, fields } of ALL_TESTS_FORMS) {
      it(`started by hand on Staging, with ${form}, hands over Staging's tests only`, async () => {
        await template('tpl-stg', 'var-stg', fields)
        const res = await startByHand('tpl-stg')
        expect(res.status).toBe(202)
        expect(handedTests()).toEqual(['stg-checkout', 'stg-search'])
      })

      it(`started on a schedule on Staging, with ${form}, hands over Staging's tests only`, async () => {
        await template('tpl-stg', 'var-stg', fields)
        await startOnSchedule('tpl-stg', 'var-stg')
        expect(handedTests()).toEqual(['stg-checkout', 'stg-search'])
      })
    }

    it("leaves Production's tests out of a Staging run, so the run can't change their pass or fail state", async () => {
      await template('tpl-stg', 'var-stg', {})
      await startByHand('tpl-stg')
      await template('tpl-stg-2', 'var-stg', { suiteId: '__all__' })
      startTestRun.mockClear()
      await startOnSchedule('tpl-stg-2', 'var-stg')
      expect(handedTests()).not.toContain('prod-checkout')
      expect(handedTests()).not.toContain('prod-search')
    })

    it("records a Staging run's failures on Staging's scripts, leaving Production's health as it was", async () => {
      // Copies share their names, so both variants have a "Checkout" test.
      // Results are matched to scripts by name, so this is the case where
      // a Production script could pick up a Staging result.
      await TestCase.updateMany({ _id: { $in: ['prod-checkout', 'stg-checkout'] } }, { $set: { name: 'Checkout' } })
      const script = (testCaseId: string, variantId: string) => ({
        _id: `script-${testCaseId}`, workspaceId: WS, applicationId: 'app-shop', variantId, testCaseId,
        name: testCaseId.endsWith('checkout') ? 'Checkout' : testCaseId, scriptCode: `// testCaseId=${testCaseId}\n`,
        hash: `h-${testCaseId}`, createdByRunId: 'run-seed', healthStatus: 'passing', createdAt: at(0), updatedAt: at(0),
      })
      await TestScript.collection.insertMany([
        script('prod-checkout', 'var-prod'), script('prod-search', 'var-prod'),
        script('stg-checkout', 'var-stg'), script('stg-search', 'var-stg'),
      ] as never[])
      const productionBefore = await TestScript.find({ variantId: 'var-prod' }).sort({ _id: 1 }).lean()

      await template('tpl-stg', 'var-stg', {})
      await startOnSchedule('tpl-stg', 'var-stg')
      // What the run executes: the scripts of the tests it was handed,
      // loaded and named as the orchestrator loads and names them.
      const loaded = await scriptRepo.findByTestCaseIds(handedTests())
      const scriptIdByName = new Map(loaded.map(s => [s.name, String(s._id)]))
      // Every one fails, reported by name, Production's names included.
      const results = ['Checkout', 'stg-search', 'prod-search'].map(name => ({ name, status: 'failed' }))
      await updateScriptHealthStatus(results as never, scriptIdByName, new Map())

      expect(await TestScript.find({ variantId: 'var-prod' }).sort({ _id: 1 }).lean()).toEqual(productionBefore)
      const staging = await TestScript.find({ variantId: 'var-stg' }).lean()
      expect(staging.map(s => s.healthStatus)).toEqual(['failing', 'failing'])
    })

    it("reads a variant's tests in order from an index, without sorting them in memory", async () => {
      await TestCase.syncIndexes()
      const plan = await TestCase.find({ variantId: 'var-stg' }).select('_id').sort({ createdAt: 1 })
        .explain('queryPlanner') as unknown as { queryPlanner: { winningPlan: unknown } }
      const stages = JSON.stringify(plan.queryPlanner.winningPlan)
      expect(stages).toContain('"indexName":"variantId_1_createdAt_1"')
      expect(stages).not.toContain('"stage":"SORT"')
    })

    it("started on Production, hands over Production's tests only", async () => {
      await template('tpl-prod', 'var-prod', {})
      await startByHand('tpl-prod')
      expect(handedTests()).toEqual(['prod-checkout', 'prod-search'])
    })
  })

  describe('an empty Staging beside a Production with tests', () => {
    beforeEach(async () => {
      await addTests('var-prod', 'app-shop', ['prod-checkout', 'prod-search'], 1)
    })

    for (const { form, fields } of ALL_TESTS_FORMS) {
      it(`refuses a start by hand, with ${form}, naming Staging, and runs nothing`, async () => {
        await template('tpl-stg', 'var-stg', fields)
        const res = await startByHand('tpl-stg')
        expect(res).toEqual({ status: 400, body: { error: 'Staging has no tests yet. Create tests for it first, then run this again.' } })
        expect(startTestRun).not.toHaveBeenCalled()
        expect(await TestRun.countDocuments({})).toBe(0)
      })

      it(`refuses a scheduled start, with ${form}, and runs nothing`, async () => {
        await template('tpl-stg', 'var-stg', fields)
        await expect(startOnSchedule('tpl-stg', 'var-stg'))
          .rejects.toThrow('Staging has no tests yet. Create tests for it first, then run this again.')
        expect(startTestRun).not.toHaveBeenCalled()
        expect(await TestRun.countDocuments({})).toBe(0)
        // The schedule is free to fire again once Staging has tests.
        expect((await ScheduledRun.findById('sched-tpl-stg').lean())!.lockedBy).toBeUndefined()
      })
    }
  })

  describe('an app with one variant', () => {
    beforeEach(async () => {
      await addTests('var-solo', 'app-solo', ['solo-a', 'solo-b', 'solo-c'], 1)
    })

    for (const { form, fields } of ALL_TESTS_FORMS) {
      it(`runs every test it has, oldest first, by hand and on a schedule, with ${form}`, async () => {
        await template('tpl-solo', 'var-solo', fields)
        await startByHand('tpl-solo')
        expect(handedTests()).toEqual(['solo-a', 'solo-b', 'solo-c'])
        startTestRun.mockClear()
        await startOnSchedule('tpl-solo', 'var-solo')
        expect(handedTests()).toEqual(['solo-a', 'solo-b', 'solo-c'])
      })
    }
  })
})
