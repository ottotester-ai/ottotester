/**
 * Workspace routes refuse ids from another workspace (`findReferenceProblem`).
 *
 * Two workspaces share one database, as they do in production. Every
 * route that saves a reference id (suites, schedules, both run setup
 * routes, CI trigger rules, Slack routing rules and variants) is sent the
 * other workspace's app, variant, CI connection, suite or test, and must
 * answer 404 and save nothing. The same write with this workspace's own
 * ids still saves. The repositories are real, so "in this workspace" is
 * each repository's own scoped find, as the routes meet it.
 *
 * Skips when local Mongo on 27018 isn't reachable, like the other
 * integration tests.
 */
import express, { type Express, type NextFunction, type Request, type Response as ExpressResponse } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import mongoose from 'mongoose'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The caller: signed in, a member of the workspace in the URL. The
 * permission checks pass; what is under test is the id check after them. */
function signedIn(req: Request) {
  const r = req as unknown as Record<string, unknown>
  const workspaceId = String((req.params as Record<string, string>).workspaceId ?? r.workspaceId)
  r.user = { id: 'u-1', email: 'u@x.io', isSuperadmin: false }
  r.org = { _id: 'org-1' }
  r.workspace = { _id: workspaceId, orgId: 'org-1', name: 'QA' }
  r.workspaceId = workspaceId
  r.workspaceRole = 'admin'
}
vi.mock('@server/infrastructure/auth/middleware.js', () => ({
  requireWorkspaceMember: (req: Request, _res: ExpressResponse, next: NextFunction) => {
    signedIn(req)
    next()
  },
  requireWorkspacePermission: () => (req: Request, _res: ExpressResponse, next: NextFunction) => {
    signedIn(req)
    next()
  },
}))
// Slack routing is a paid feature; the plan check is not under test.
vi.mock('@server/application/entitlement/index.js', () => ({
  entitlement: () => ({ requireFeature: async () => undefined }),
}))
vi.mock('@server/infrastructure/audit/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@server/infrastructure/audit/index.js')>()),
  auditedAction: async (_meta: unknown, fn: () => Promise<unknown>) => fn(),
}))
// A new variant looks up its site's icon over the network.
vi.mock('@server/infrastructure/web/favicon.js', () => ({ resolveFavicon: async () => '' }))

const suitesRouter = (await import('@server/routes/testSuites.js')).default
const schedulesRouter = (await import('@server/routes/scheduledRuns.js')).default
const runTemplatesRouter = (await import('@server/routes/runTemplates.js')).default
const replayTemplatesRouter = (await import('@server/routes/replayTemplates.js')).default
const triggerRulesRouter = (await import('@server/routes/triggerRules.js')).default
const variantsRouter = (await import('@server/routes/variants.js')).default
const slackRouter = (await import('@server/routes/slack.js')).default
const { Application } = await import('@server/db/models/Application.js')
const { Variant } = await import('@server/db/models/Variant.js')
const { TestCase } = await import('@server/db/models/TestCase.js')
const { TestSuite } = await import('@server/db/models/TestSuite.js')
const { CiIntegration } = await import('@server/db/models/CiIntegration.js')
const { RunTemplate } = await import('@server/db/models/RunTemplate.js')
const { ScheduledRun } = await import('@server/db/models/ScheduledRun.js')
const { TriggerRule } = await import('@server/db/models/TriggerRule.js')
const { SlackIntegration } = await import('@server/db/models/SlackIntegration.js')
const { SlackChannelRoutingRule } = await import('@server/db/models/SlackChannelRoutingRule.js')

const TEST_DB = 'ottotester-workspace-references-integration'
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

const OURS = 'ws-1'
const THEIRS = 'ws-2'

/** Each workspace has one of everything. Raw inserts: the rows only need
 * the fields the routes and their lookups read. */
async function seed() {
  const now = new Date(Date.UTC(2026, 0, 1))
  for (const [ws, n] of [[OURS, '1'], [THEIRS, '2']] as const) {
    await Application.collection.insertOne({ _id: `app-${n}`, workspaceId: ws, name: `App ${n}`, createdAt: now, updatedAt: now } as never)
    await Variant.collection.insertOne({
      _id: `var-${n}`, workspaceId: ws, applicationId: `app-${n}`, name: `Prod ${n}`,
      baseUrl: `https://site${n}.example.test`, createdAt: now, updatedAt: now,
    } as never)
    await TestCase.collection.insertOne({ _id: `tc-${n}`, workspaceId: ws, applicationId: `app-${n}`, name: `Test ${n}`, createdAt: now } as never)
    await TestSuite.collection.insertOne({
      _id: `suite-${n}`, workspaceId: ws, applicationId: `app-${n}`, variantId: `var-${n}`,
      name: `Suite ${n}`, testCaseIds: [`tc-${n}`], createdAt: now, updatedAt: now,
    } as never)
    await CiIntegration.collection.insertOne({ _id: `ci-${n}`, workspaceId: ws, provider: 'github', createdAt: now, updatedAt: now } as never)
  }
  await RunTemplate.collection.insertOne({
    _id: 'tpl-sched', workspaceId: OURS, variantId: 'var-1', kind: 'replay', pool: 'scheduler',
    name: 'Nightly', browser: 'chromium', createdAt: now, updatedAt: now,
  } as never)
  await RunTemplate.collection.insertOne({
    _id: 'tpl-ci', workspaceId: OURS, variantId: 'var-1', kind: 'replay', pool: 'ci',
    name: 'On deploy', browser: 'chromium', createdAt: now, updatedAt: now,
  } as never)
  await SlackIntegration.collection.insertOne({
    _id: 'slack-1', workspaceId: OURS, slackInstallId: 'inst-1', channelId: 'C1',
    channelName: 'qa', channelIsPrivate: false, addedBy: 'u-1', createdAt: now, updatedAt: now,
  } as never)
}

let server: ReturnType<typeof createServer>
let base = ''

function mountApp(): Express {
  const app: Express = express()
  app.use(express.json())
  const scoped = '/api/workspaces/:workspaceId'
  app.use(`${scoped}/test-suites`, suitesRouter)
  app.use(`${scoped}/scheduled-runs`, schedulesRouter)
  app.use(`${scoped}/run-templates`, runTemplatesRouter)
  app.use(`${scoped}/replay-templates`, replayTemplatesRouter)
  app.use(`${scoped}/trigger-rules`, triggerRulesRouter)
  app.use(`${scoped}/variants`, variantsRouter)
  app.use('/api/workspaces', slackRouter)
  return app
}

async function send(method: 'POST' | 'PUT', path: string, body: unknown) {
  const res = await fetch(`${base}/api/workspaces/${OURS}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** A refusal: the status and message the check gives, nothing else. */
const refused = (status: number, error: string) => ({ status, body: { error } })

describe.skipIf(!reachable)('workspace routes and ids from another workspace', () => {
  beforeEach(async () => {
    await mongoose.connection.db!.dropDatabase()
    await seed()
    await new Promise<void>((resolve) => {
      server = createServer(mountApp())
      server.listen(0, () => resolve())
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  describe('test suites', () => {
    const suite = (over: Record<string, unknown> = {}) => ({
      name: 'Smoke', applicationId: 'app-1', variantId: 'var-1', testCaseIds: ['tc-1'], ...over,
    })

    it('refuses another workspace\'s app, variant or test on create, and saves nothing', async () => {
      expect(await send('POST', '/test-suites', suite({ applicationId: 'app-2' }))).toEqual(refused(404, 'App not found'))
      expect(await send('POST', '/test-suites', suite({ variantId: 'var-2' }))).toEqual(refused(404, 'Variant not found'))
      expect(await send('POST', '/test-suites', suite({ testCaseIds: ['tc-1', 'tc-2'] })))
        .toEqual(refused(404, "Test 'tc-2' not found"))
      expect(await TestSuite.countDocuments({ name: 'Smoke' })).toBe(0)
    })

    it('answers an id that exists nowhere the same way', async () => {
      expect(await send('POST', '/test-suites', suite({ variantId: 'var-nowhere' }))).toEqual(refused(404, 'Variant not found'))
    })

    it('refuses a malformed id with a 400', async () => {
      expect((await send('POST', '/test-suites', suite({ variantId: 5 }))).status).toBe(400)
      expect((await send('POST', '/test-suites', suite({ applicationId: '' }))).status).toBe(400)
      expect((await send('POST', '/test-suites', suite({ testCaseIds: 'tc-1' }))).status).toBe(400)
      expect(await TestSuite.countDocuments({ name: 'Smoke' })).toBe(0)
    })

    it('saves with this workspace\'s own ids', async () => {
      const res = await send('POST', '/test-suites', suite())
      expect(res.status).toBe(201)
      expect(await TestSuite.countDocuments({ name: 'Smoke', workspaceId: OURS })).toBe(1)
    })

    it('refuses another workspace\'s tests on update, and leaves the suite as it was', async () => {
      expect(await send('PUT', '/test-suites/suite-1', { testCaseIds: ['tc-2'] })).toEqual(refused(404, "Test 'tc-2' not found"))
      expect(await send('PUT', '/test-suites/suite-1', { variantId: 'var-2' })).toEqual(refused(404, 'Variant not found'))
      const stored = await TestSuite.findById('suite-1').lean()
      expect(stored?.testCaseIds).toEqual(['tc-1'])
      expect(stored?.variantId).toBe('var-1')
    })

    it('saves an update that leaves the ids out', async () => {
      const res = await send('PUT', '/test-suites/suite-1', { name: 'Renamed' })
      expect(res.status).toBe(200)
      expect((await TestSuite.findById('suite-1').lean())?.name).toBe('Renamed')
    })
  })

  describe('scheduled runs', () => {
    const schedule = (over: Record<string, unknown> = {}) => ({
      variantId: 'var-1', templateId: 'tpl-sched', templateName: 'Nightly', frequency: 'daily',
      cronExpression: '0 2 * * *', timezone: 'UTC', startDate: '2026-01-01T00:00:00Z', ...over,
    })

    it('refuses another workspace\'s variant on create and update', async () => {
      expect(await send('POST', '/scheduled-runs', schedule({ variantId: 'var-2' }))).toEqual(refused(404, 'Variant not found'))
      expect(await ScheduledRun.countDocuments({})).toBe(0)

      const created = await send('POST', '/scheduled-runs', schedule())
      expect(created.status).toBe(201)
      const id = String(created.body._id)
      expect(await send('PUT', `/scheduled-runs/${id}`, { variantId: 'var-2' })).toEqual(refused(404, 'Variant not found'))
      expect((await ScheduledRun.findById(id).lean())?.variantId).toBe('var-1')
    })
  })

  describe('run setups', () => {
    const setup = (over: Record<string, unknown> = {}) => ({
      kind: 'replay', name: 'Smoke run', variantId: 'var-1', applicationId: 'app-1', suiteId: 'suite-1', ...over,
    })

    for (const route of ['/run-templates', '/replay-templates']) {
      it(`${route}: refuses another workspace's variant, app or suite on create`, async () => {
        expect(await send('POST', route, setup({ variantId: 'var-2' }))).toEqual(refused(404, 'Variant not found'))
        expect(await send('POST', route, setup({ applicationId: 'app-2' }))).toEqual(refused(404, 'App not found'))
        expect(await send('POST', route, setup({ suiteId: 'suite-2' }))).toEqual(refused(404, 'Test suite not found'))
        expect(await send('POST', route, setup({ variantId: null }))).toMatchObject({ status: 400 })
        expect(await RunTemplate.countDocuments({ name: 'Smoke run' })).toBe(0)
      })

      it(`${route}: saves with own ids, and with "all tests" or no suite`, async () => {
        expect((await send('POST', route, setup())).status).toBe(201)
        expect((await send('POST', route, setup({ suiteId: '__all__' }))).status).toBe(201)
        expect((await send('POST', route, setup({ suiteId: null, applicationId: null }))).status).toBe(201)
        expect(await RunTemplate.countDocuments({ name: 'Smoke run', workspaceId: OURS })).toBe(3)
      })

      it(`${route}: refuses another workspace's variant on update, and keeps the stored one`, async () => {
        const created = await send('POST', route, setup())
        const id = String(created.body._id)
        expect(await send('PUT', `${route}/${id}`, { variantId: 'var-2' })).toEqual(refused(404, 'Variant not found'))
        expect(await send('PUT', `${route}/${id}`, { suiteId: 'suite-2' })).toEqual(refused(404, 'Test suite not found'))
        const stored = await RunTemplate.findById(id).lean<{ variantId: string; suiteId: string }>()
        expect(stored?.variantId).toBe('var-1')
        expect(stored?.suiteId).toBe('suite-1')
      })
    }
  })

  describe('CI trigger rules', () => {
    const rule = (over: Record<string, unknown> = {}) => ({
      provider: 'github', integrationId: 'ci-1', repoIdentifier: 'acme/web', templateId: 'tpl-ci',
      eventType: 'deployment_status', ...over,
    })

    it('refuses another workspace\'s CI connection, and saves it with this workspace\'s', async () => {
      expect(await send('POST', '/trigger-rules', rule({ integrationId: 'ci-2' }))).toEqual(refused(404, 'CI connection not found'))
      expect(await TriggerRule.countDocuments({})).toBe(0)
      expect((await send('POST', '/trigger-rules', rule())).status).toBe(201)
      expect(await TriggerRule.countDocuments({ workspaceId: OURS, integrationId: 'ci-1' })).toBe(1)
    })
  })

  describe('Slack routing rules', () => {
    const path = `/slack/integrations/slack-1/routing-rules`
    const pair = (applicationId: string, variantId: string) => ({ applicationId, variantId, runTypes: ['replay'] })

    it('refuses a bulk save where one pair is another workspace\'s, and saves no rows', async () => {
      const res = await send('POST', path, { pairs: [pair('app-1', 'var-1'), pair('app-2', 'var-2')] })
      expect(res).toEqual(refused(404, 'App not found'))
      expect(await SlackChannelRoutingRule.countDocuments({})).toBe(0)
      expect(await send('POST', path, { pairs: [pair('app-1', 'var-1'), pair('app-1', 'var-2')] }))
        .toEqual(refused(404, 'Variant not found'))
      expect(await SlackChannelRoutingRule.countDocuments({})).toBe(0)
    })

    it('refuses another workspace\'s variant on a single save', async () => {
      expect(await send('POST', path, pair('app-1', 'var-2'))).toEqual(refused(404, 'Variant not found'))
      expect(await SlackChannelRoutingRule.countDocuments({})).toBe(0)
    })

    it('saves this workspace\'s pairs', async () => {
      expect((await send('POST', path, { pairs: [pair('app-1', 'var-1')] })).status).toBe(201)
      expect(await SlackChannelRoutingRule.countDocuments({ workspaceId: OURS, variantId: 'var-1' })).toBe(1)
    })
  })

  describe('variants', () => {
    it('refuses another workspace\'s app on create, and saves it with this workspace\'s', async () => {
      const variant = { name: 'Staging', baseUrl: 'https://staging.example.test', applicationId: 'app-2' }
      expect(await send('POST', '/variants', variant)).toEqual(refused(404, 'App not found'))
      expect(await Variant.countDocuments({ name: 'Staging' })).toBe(0)
      expect((await send('POST', '/variants', { ...variant, applicationId: 'app-1' })).status).toBe(201)
      expect(await Variant.countDocuments({ name: 'Staging', workspaceId: OURS, applicationId: 'app-1' })).toBe(1)
    })

    it('refuses another workspace\'s app on update, and keeps the stored one', async () => {
      expect(await send('PUT', '/variants/var-1', { applicationId: 'app-2' })).toEqual(refused(404, 'App not found'))
      expect((await Variant.findById('var-1').lean())?.applicationId).toBe('app-1')
      expect((await send('PUT', '/variants/var-1', { name: 'Prod renamed' })).status).toBe(200)
    })
  })
})
