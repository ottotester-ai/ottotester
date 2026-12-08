/**
 * /api/v1/runs route-level integration.
 *
 * The trigger body is { templateId, callbackUrl?, buildTag?,
 * buildMetadata? } — every execution setting is owned by the RunTemplate.
 * The route's `resolveWorkspaceFromTemplate` middleware loads the template
 * by id and derives the workspaceId from it.
 *
 * Covers:
 *   - POST happy path: 202 with {runId, status:'running'}
 *   - POST 400 on missing templateId
 *   - POST 400 on removed fields (variantId, suiteId, testCaseIds, etc.)
 *   - POST 404 when the template is not found
 *   - POST 410 when the template is orphaned (no variantId)
 *   - GET returns the CI-summary shape
 *   - GET 404 on unknown run id
 *   - GET /logs proxies to the log repo
 *   - 402/429 admission-gate paths
 *
 * buildRunRequest and admissionGate are mocked at their module boundary
 * so this test exercises the route contract, not their internals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const hoisted = vi.hoisted(() => ({
  findTemplate: vi.fn<(...a: unknown[]) => unknown>(),
  runCreate: vi.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue({}),
  runFindById: vi.fn<(...a: unknown[]) => unknown>(),
  runUpdateStatus: vi.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue({}),
  startTestRun: vi.fn<(...a: unknown[]) => Promise<string>>(),
  logsGet: vi.fn<(...a: unknown[]) => Promise<unknown>>().mockResolvedValue([]),
  logsCount: vi.fn<(...a: unknown[]) => Promise<number>>().mockResolvedValue(0),
  buildRunRequest: vi.fn<(...a: unknown[]) => unknown>(),
  onRunStart: vi.fn<(...a: unknown[]) => Promise<void>>(async () => {}),
}))

const hoistedGate = vi.hoisted(() => {
  class FakePlanError extends Error {
    status: number
    code: string
    upgradeHint?: string
    detail?: Record<string, unknown>
    constructor(opts: {
      status: number
      code: string
      message: string
      upgradeHint?: string
      detail?: Record<string, unknown>
    }) {
      super(opts.message)
      this.status = opts.status
      this.code = opts.code
      this.upgradeHint = opts.upgradeHint
      this.detail = opts.detail
    }
  }
  return {
    FakePlanError,
    admitRun: vi.fn<(...a: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  }
})

// The route also imports the agent-prompt guard + error type
// from the orchestrator module, so the mock must provide them (else the
// happy path crashes calling an undefined `assertAgentPromptPresent`).
const hoistedPrompt = vi.hoisted(() => {
  class FakeAgentPromptRequiredError extends Error {
    status = 400
    code = 'aiInstructions-required'
    constructor() {
      super('Agent Prompt required: a generation run needs a non-empty aiInstructions.')
      this.name = 'AgentPromptRequiredError'
    }
  }
  return {
    FakeAgentPromptRequiredError,
    assertAgentPromptPresent: vi.fn<(...a: unknown[]) => void>(),
  }
})

vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findById: (...args: unknown[]) => hoisted.findTemplate(...args),
  listByWorkspace: vi.fn(),
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  findOneByIdInWorkspace: vi.fn(),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  create: (...args: unknown[]) => hoisted.runCreate(...args),
  findById: (...args: unknown[]) => hoisted.runFindById(...args),
  updateRunStatus: (...args: unknown[]) => hoisted.runUpdateStatus(...args),
}))
// The older-row links read tests and proposed tests from the database;
// the logs route's integration test covers them. Here they pass the lines on.
vi.mock('@server/application/runs/runLogLinks.js', () => ({
  withTestRefsByName: async (rows: unknown[]) => rows,
}))
vi.mock('@server/domain/testRuns/runLogRepository.js', () => ({
  testRunLogRepo: {
    getByRun: (...args: unknown[]) => hoisted.logsGet(...args),
    countByRun: (...args: unknown[]) => hoisted.logsCount(...args),
  },
}))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...args: unknown[]) => hoisted.startTestRun(...args),
  assertAgentPromptPresent: (...args: unknown[]) => hoistedPrompt.assertAgentPromptPresent(...args),
  AgentPromptRequiredError: hoistedPrompt.FakeAgentPromptRequiredError,
}))
vi.mock('@server/application/runs/buildRunRequest.js', () => ({
  buildRunRequest: (...args: unknown[]) => hoisted.buildRunRequest(...args),
  TriggerInputError: class TriggerInputError extends Error {
    httpStatus: number
    detail?: Record<string, unknown>
    constructor(message: string, httpStatus: number, detail?: Record<string, unknown>) {
      super(message)
      this.httpStatus = httpStatus
      this.detail = detail
    }
  },
  REMOVED_TRIGGER_FIELDS: [
    'variantId', 'suiteId', 'testCaseIds', 'browser', 'browserType',
    'headless', 'captureTrace', 'captureScreenshot', 'captureVideo', 'healOnFailure',
    'logLevel', 'testDataMode',
  ],
}))
vi.mock('@server/application/runs/admissionGate.js', () => ({
  PlanError: hoistedGate.FakePlanError,
  runKindFromTestCaseIds: (ids: unknown) =>
    Array.isArray(ids) && ids.length > 0 ? 'replay' : 'authoring',
  admitRun: (...a: unknown[]) => hoistedGate.admitRun(...a),
}))
vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (results: unknown) => results,
  summarizeResults: () => ({ total: 0, passed: 0, failed: 0, skipped: 0 }),
}))
vi.mock('@server/application/ci/triggerHook.js', () => ({
  onRunStart: (...a: unknown[]) => hoisted.onRunStart(...a),
  onRunTerminal: vi.fn(async () => {}),
}))
vi.mock('@server/application/runs/ciSummary.js', () => ({
  toCiSummary: (run: Record<string, unknown>) => ({
    runId: run._id,
    status: run.status,
    summary: run.summary ?? null,
    // Mirrors the real toCiSummary — no costCents in the CI contract.
    artifacts: {
      htmlReportUrl: `/api/runs/${run._id}/report/index.html`,
    },
  }),
}))

vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const passthrough = () => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'u1', email: 'alice@example.com', name: 'Alice',
    }
    next()
  }
  return {
    requireSession: passthrough(),
    requireWorkspaceMember: passthrough(),
    requireWorkspacePermission: passthrough,
  }
})

// A minimal RunTemplate shape for the resolver mock. The resolver
// reads workspaceId and variantId from this object, then sets
// req.params.workspaceId so downstream middleware can scope the request.
const TEMPLATE = {
  _id: 'tpl-1',
  kind: 'replay',
  workspaceId: 'ws-1',
  variantId: 'v-1',
  applicationId: 'app-1',
  name: 'Default Replay',
  isDefault: true,
}

// buildRunRequest happy-path return value.
const BUILT = {
  request: {
    id: 'run-id-placeholder',
    applicationId: 'app-1',
    targetUrl: 'https://example.com',
    variant: { id: 'v-1', name: 'Prod', baseUrl: 'https://example.com', status: 'live', pathPrefix: '' },
    objectName: '',
    fields: [],
    relativePath: '',
    testCaseIds: [],
    phases: ['execute'],
    captureTrace: 'on-failure',
    logLevel: 'info',
  },
  browserConfig: { type: 'chromium', headless: true, timeout: 10000 },
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  template: TEMPLATE,
}

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  const mod = await import('@server/routes/v1/index.js')
  const app: Express = express()
  app.use(express.json())
  app.use('/api/v1', mod.default)
  server = createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, resolve))
  const port = (server!.address() as AddressInfo).port
  url = `http://127.0.0.1:${port}/api/v1`
}

async function stopServer(): Promise<void> {
  if (!server) return
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = null
}

beforeEach(async () => {
  hoisted.findTemplate.mockReset().mockResolvedValue(TEMPLATE)
  hoisted.runCreate.mockReset().mockResolvedValue({})
  hoisted.runFindById.mockReset()
  hoisted.runUpdateStatus.mockReset().mockResolvedValue({})
  hoisted.startTestRun.mockReset().mockResolvedValue('run-id-placeholder')
  hoisted.logsGet.mockReset().mockResolvedValue([])
  hoisted.logsCount.mockReset().mockResolvedValue(0)
  hoisted.buildRunRequest.mockReset().mockResolvedValue(BUILT)
  hoisted.onRunStart.mockReset().mockResolvedValue(undefined)
  hoistedGate.admitRun.mockReset().mockResolvedValue(undefined)
  hoistedPrompt.assertAgentPromptPresent.mockReset() // default: no-op (prompt present)
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

describe('POST /api/v1/runs', () => {
  it('400 (aiInstructions-required) when the trigger-time guard rejects a prompt-less generation run', async () => {
    hoistedPrompt.assertAgentPromptPresent.mockImplementation(() => {
      throw new hoistedPrompt.FakeAgentPromptRequiredError()
    })
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1' }),
    })
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('aiInstructions-required')
    // Rejected BEFORE pre-creating the run row and BEFORE dispatch.
    expect(hoisted.runCreate).not.toHaveBeenCalled()
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('happy path: pre-creates TestRun row with status=running, returns 202', async () => {
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1' }),
    })
    expect(res.status).toBe(202)
    const body = await res.json() as { runId: string; status: string }
    expect(body.status).toBe('running')
    expect(body.runId).toMatch(/^[0-9a-f-]{36}$/)
    expect(hoisted.runCreate).toHaveBeenCalledTimes(1)
    expect(hoisted.runCreate.mock.calls[0][0]).toMatchObject({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      status: 'running',
      templateId: 'tpl-1',
    })
    expect(hoisted.startTestRun).toHaveBeenCalledTimes(1)
  })

  it('hands the reporters an absolute run link from FRONTEND_URL, never APP_BASE_URL', async () => {
    const saved = { FRONTEND_URL: process.env.FRONTEND_URL, APP_BASE_URL: process.env.APP_BASE_URL }
    process.env.FRONTEND_URL = 'https://app.example.test'
    process.env.APP_BASE_URL = 'https://old.example.test'
    try {
      const res = await fetch(`${url}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl-1' }),
      })
      expect(res.status).toBe(202)
      const { runId } = await res.json() as { runId: string }
      const [payload] = hoisted.onRunStart.mock.calls[0] as [{ runUrl: string }]
      expect(payload.runUrl).toBe(`https://app.example.test/workspaces/ws-1/variants/v-1/runs/${runId}`)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('400 when templateId is missing', async () => {
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('400 when variantId is sent (removed field)', async () => {
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1', variantId: 'v-1' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { removed: string }
    expect(body.removed).toBe('variantId')
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('400 when testCaseIds is sent (removed field)', async () => {
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1', testCaseIds: ['tc-1'] }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { removed: string }
    expect(body.removed).toBe('testCaseIds')
  })

  it('400 when captureVideo is sent beside templateId, rather than ignored', async () => {
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1', captureVideo: 'always' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { removed: string }
    expect(body.removed).toBe('captureVideo')
  })

  it('400 when settingsOverride is sent (settings for one run are in-app only)', async () => {
    // Settings for a single run belong to a run somebody is watching. A CI
    // trigger has no author standing by to have changed them, and this
    // endpoint's contract is that the template owns every setting. Rejecting
    // rather than ignoring is what keeps that contract true — and leaves a
    // future public design open instead of one that silently arrived.
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1', settingsOverride: { playwrightTimeout: 45_000 } }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { removed: string }
    expect(body.removed).toBe('settingsOverride')
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('404 when the template is not found', async () => {
    hoisted.findTemplate.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'missing-tpl' }),
    })
    expect(res.status).toBe(404)
    expect(hoisted.runCreate).not.toHaveBeenCalled()
  })

  it('410 when the template is orphaned (no variantId)', async () => {
    hoisted.findTemplate.mockResolvedValueOnce({ ...TEMPLATE, variantId: null })
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1' }),
    })
    expect(res.status).toBe(410)
    const body = await res.json() as { orphaned: boolean }
    expect(body.orphaned).toBe(true)
    expect(hoisted.runCreate).not.toHaveBeenCalled()
  })

  it('429 with Retry-After when the admission gate rejects on concurrency', async () => {
    hoistedGate.admitRun.mockRejectedValueOnce(
      new hoistedGate.FakePlanError({
        status: 429,
        code: 'concurrent-run-cap-reached',
        message: 'concurrent run cap reached for this org (3 of 3 running)',
        detail: { cap: 3, running: 3, retryAfterSeconds: 30 },
      }),
    )
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1' }),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('30')
    expect(hoisted.runCreate).not.toHaveBeenCalled()
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('402 when the admission gate rejects on a plan-capacity limit', async () => {
    hoistedGate.admitRun.mockRejectedValueOnce(
      new hoistedGate.FakePlanError({
        status: 402,
        code: 'plan-cost-ceiling-reached',
        message: 'monthly platform-usage ceiling reached for this org',
        detail: { dimension: 'maxMonthlyAgentCostCents', limit: 500, used: 500 },
      }),
    )
    const res = await fetch(`${url}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ templateId: 'tpl-1' }),
    })
    expect(res.status).toBe(402)
    expect(hoisted.runCreate).not.toHaveBeenCalled()
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/runs/:id', () => {
  it('returns the CI summary shape, not the raw TestRun', async () => {
    hoisted.runFindById.mockResolvedValueOnce({
      _id: 'run-1', workspaceId: 'ws-1', applicationId: 'app-1', variantId: 'v-1',
      status: 'completed', results: [
        { id: 't1', runId: 'run-1', category: 'crud', name: 'login', status: 'passed', steps: [], duration: 100 },
      ],
      startedAt: new Date('2026-05-17T01:00:00Z'),
      completedAt: new Date('2026-05-17T01:00:05Z'),
      duration: 5000,
      summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
      costCents: 12,
    })
    const res = await fetch(`${url}/runs/run-1`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.runId).toBe('run-1')
    expect(body.status).toBe('completed')
    expect(body.summary).toEqual({ total: 1, passed: 1, failed: 0, skipped: 0 })
    // Internal fields aren't leaked — including the raw per-run cost:
    // the run doc carries costCents: 12 above, but the CI contract omits it.
    expect(body).not.toHaveProperty('costCents')
    expect(body).not.toHaveProperty('workspaceId')
    expect(body).not.toHaveProperty('applicationId')
  })

  it('404 when the run id is not found', async () => {
    hoisted.runFindById.mockResolvedValueOnce(null)
    const res = await fetch(`${url}/runs/missing`)
    expect(res.status).toBe(404)
  })
})

describe('GET /api/v1/runs/:id/logs', () => {
  it('proxies to the log repo and returns the standard pagination shape', async () => {
    hoisted.runFindById.mockResolvedValueOnce({ _id: 'run-1', workspaceId: 'ws-1' })
    hoisted.logsGet.mockResolvedValueOnce([{ ts: 1, level: 'info', message: 'hi' }])
    hoisted.logsCount.mockResolvedValueOnce(1)
    const res = await fetch(`${url}/runs/run-1/logs?offset=0&limit=100`)
    expect(res.status).toBe(200)
    const body = await res.json() as { logs: unknown[]; total: number; offset: number; limit: number }
    expect(body.logs).toHaveLength(1)
    expect(body.total).toBe(1)
    expect(body.offset).toBe(0)
    expect(body.limit).toBe(100)
  })

  it("returns each line's words as the repository read them", async () => {
    const words = { stage: 'run', result: 'failed', test: 'Filter loans by date', stepNumber: 2, stepWords: 'Open the loans page' }
    hoisted.runFindById.mockResolvedValueOnce({ _id: 'run-1', workspaceId: 'ws-1' })
    hoisted.logsGet.mockResolvedValueOnce([{ level: 'warn', message: 'run · failed · test: Filter loans by date', words }])
    hoisted.logsCount.mockResolvedValueOnce(1)
    const body = await (await fetch(`${url}/runs/run-1/logs`)).json() as { logs: Array<{ words?: unknown }> }
    expect(body.logs[0]!.words).toEqual(words)
  })
})
