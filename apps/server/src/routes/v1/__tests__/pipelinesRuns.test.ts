/**
 * `/api/v1/pipelines/runs` route-level integration.
 *
 * Covers the contract surface — auth wiring, body validation, async/sync
 * mode, error mapping, rate limiting — by mocking the application-layer
 * `dispatchPipelineRun` helper at the module boundary. The helper's
 * internal flow (buildRunRequest → admit → create → onRunStart →
 * startTestRun → onRunTerminal) is covered by its own dedicated tests +
 * the pipeline-ordering test (`pipelinesRunsOrdering.test.ts`).
 *
 * Auth middleware is mocked passthrough (same pattern the existing
 * runs.test.ts uses) — the auth substrate's correctness is covered by
 * the auth middleware's own tests, and re-asserting it here would
 * couple the two suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express, type Request, type Response, type NextFunction } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// ── Hoisted mocks ──────────────────────────────────────────────────────

const hoisted = vi.hoisted(() => ({
  dispatchPipelineRun: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  toCiSummary: vi.fn<(...a: unknown[]) => unknown>(),
  runFindById: vi.fn<(...a: unknown[]) => unknown>(),
}))

const hoistedErrors = vi.hoisted(() => {
  class FakeTriggerInputError extends Error {
    httpStatus: number
    detail?: Record<string, unknown>
    constructor(message: string, httpStatus: number, detail?: Record<string, unknown>) {
      super(message)
      this.httpStatus = httpStatus
      this.detail = detail
    }
  }
  class FakePlanError extends Error {
    status: number
    code: string
    upgradeHint?: string
    detail?: Record<string, unknown>
    constructor(opts: { status: number; code: string; message: string; upgradeHint?: string; detail?: Record<string, unknown> }) {
      super(opts.message)
      this.status = opts.status
      this.code = opts.code
      this.upgradeHint = opts.upgradeHint
      this.detail = opts.detail
    }
  }
  class FakeAgentPromptRequiredError extends Error {
    status = 400
    code = 'aiInstructions-required'
    constructor() { super('Agent Prompt required') }
  }
  class FakePipelineRunCrossTenantError extends Error {
    expectedWorkspaceId: string
    resolvedWorkspaceId: string
    constructor(expected: string, resolved: string) {
      super(`token scoped to ${expected} but template resolves to ${resolved}`)
      this.expectedWorkspaceId = expected
      this.resolvedWorkspaceId = resolved
    }
  }
  class FakePipelineRunTimeout extends Error {
    runId: string
    timeoutMs: number
    constructor(runId: string, timeoutMs: number) {
      super(`timeout`)
      this.runId = runId
      this.timeoutMs = timeoutMs
    }
  }
  return {
    FakeTriggerInputError,
    FakePlanError,
    FakeAgentPromptRequiredError,
    FakePipelineRunCrossTenantError,
    FakePipelineRunTimeout,
  }
})

vi.mock('@server/application/runs/dispatchPipelineRun.js', () => ({
  dispatchPipelineRun: (...a: unknown[]) => hoisted.dispatchPipelineRun(...a),
  TriggerInputError: hoistedErrors.FakeTriggerInputError,
  PlanError: hoistedErrors.FakePlanError,
  AgentPromptRequiredError: hoistedErrors.FakeAgentPromptRequiredError,
  PipelineRunCrossTenantError: hoistedErrors.FakePipelineRunCrossTenantError,
  PipelineRunTimeout: hoistedErrors.FakePipelineRunTimeout,
}))

vi.mock('@server/application/runs/ciSummary.js', () => ({
  toCiSummary: (...a: unknown[]) => hoisted.toCiSummary(...a),
}))

vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  findById: (...a: unknown[]) => hoisted.runFindById(...a),
}))

// Auth middleware mock — passthrough that also stamps a fake apiKeyId so
// the rate limiter and `requireApiTokenAuth` gate have something to read.
// Tests can flip `authMode` to simulate cookie sessions (no _apiKeyId)
// and exercise the PAT-required reject branch.
type AuthMode = 'pat' | 'cookie'
let authMode: AuthMode = 'pat'
vi.mock('@server/infrastructure/auth/middleware.js', () => {
  const stampUser = (req: Request, _res: Response, next: NextFunction) => {
    ;(req as unknown as { user: { id: string; email: string; name: string } }).user = {
      id: 'u1', email: 'alice@example.com', name: 'Alice',
    }
    if (authMode === 'pat') {
      ;(req as unknown as { _apiKeyId: string })._apiKeyId = 'token-1'
    }
    next()
  }
  return {
    requireSession: stampUser,
    requireWorkspaceMember: stampUser,
    requireWorkspacePermission: () => stampUser,
  }
})

// Set env BEFORE the route module loads so the rate limiter binds with
// a high cap (we test the 429 branch by spamming requests; tweaking the
// cap is what makes that test fast).
process.env.MAX_PIPELINE_API_RPM = '1000'
process.env.MAX_PIPELINE_API_SYNC_HOLD_MS = '5000'

let server: ReturnType<typeof createServer> | null = null
let url = ''

async function startServer(): Promise<void> {
  // Mount only the new pipelines router so we don't drag in the
  // existing /api/v1/runs handler's import chain (TestRunLog model
  // compilation, etc.) which is irrelevant to this route's contract.
  const mod = await import('@server/routes/v1/pipelinesRuns.js')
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
  hoisted.dispatchPipelineRun.mockReset()
  hoisted.toCiSummary.mockReset()
  hoisted.runFindById.mockReset()
  authMode = 'pat'
  vi.resetModules()
  await startServer()
})

afterEach(async () => {
  await stopServer()
})

// Helper — wire up dispatchPipelineRun to return a runId immediately
// and a resolvable `awaitTerminal`.
function stubDispatch(opts: {
  runId?: string
  awaitTerminalSummary?: unknown
  awaitTerminalReject?: unknown
} = {}) {
  const runId = opts.runId ?? 'run-1'
  hoisted.dispatchPipelineRun.mockResolvedValue({
    runId,
    runUrl: `https://app.example.test/workspaces/ws-1/variants/v-1/runs/${runId}`,
    awaitTerminal: () =>
      opts.awaitTerminalReject
        ? Promise.reject(opts.awaitTerminalReject)
        : Promise.resolve(opts.awaitTerminalSummary ?? { runId, status: 'passed', summary: { passed: 1, failed: 0, skipped: 0, total: 1 } }),
  })
}

describe('POST /api/v1/pipelines/runs', () => {
  it('401 when caller has no PAT (cookie-only auth rejected)', async () => {
    authMode = 'cookie'
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(401)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/personal access token/)
    expect(hoisted.dispatchPipelineRun).not.toHaveBeenCalled()
  })

  it('400 when workspace_id is missing', async () => {
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/workspace_id is required/)
    expect(hoisted.dispatchPipelineRun).not.toHaveBeenCalled()
  })

  it('400 when template_id is missing', async () => {
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/template_id is required/)
    expect(hoisted.dispatchPipelineRun).not.toHaveBeenCalled()
  })

  it('400 when target_url is not a string', async () => {
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1', target_url: 123 }),
    })
    expect(res.status).toBe(400)
    expect(hoisted.dispatchPipelineRun).not.toHaveBeenCalled()
  })

  it('async mode — 200 with run_id + source-filtered status_url, dispatch invoked with correct args', async () => {
    stubDispatch({ runId: 'pipe-run-1' })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'ws-1',
        template_id: 'tpl-1',
        target_url: 'https://preview.example.com',
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { run_id: string; status_url: string; run_url: string }
    expect(body.run_id).toBe('pipe-run-1')
    // The run's page, absolute, as the dispatcher built it for the reporters.
    expect(body.run_url).toBe('https://app.example.test/workspaces/ws-1/variants/v-1/runs/pipe-run-1')
    // status_url points at the source-filtered polling endpoint, not
    // the legacy /api/v1/runs/:id surface (Copilot review fix).
    expect(body.status_url).toBe('/api/v1/pipelines/runs/pipe-run-1')
    expect(hoisted.dispatchPipelineRun).toHaveBeenCalledTimes(1)
    const call = hoisted.dispatchPipelineRun.mock.calls[0][0] as Record<string, unknown>
    expect(call.workspaceId).toBe('ws-1')
    expect(call.templateId).toBe('tpl-1')
    expect(call.targetUrlOverride).toBe('https://preview.example.com')
    expect(call.apiKeyId).toBe('token-1')
  })

  it('async mode — works without target_url (variant.baseUrl fallback delegated to buildRunRequest)', async () => {
    stubDispatch({ runId: 'pipe-run-2' })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(200)
    const call = hoisted.dispatchPipelineRun.mock.calls[0][0] as Record<string, unknown>
    expect(call.targetUrlOverride).toBeUndefined()
  })

  it('sync mode — 200 with summary when all tests pass', async () => {
    stubDispatch({
      runId: 'pipe-run-3',
      awaitTerminalSummary: {
        runId: 'pipe-run-3',
        status: 'passed',
        summary: { passed: 3, failed: 0, skipped: 0, total: 3 },
      },
    })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'ws-1',
        template_id: 'tpl-1',
        wait_for_completion: true,
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { runId: string; status: string }
    expect(body.status).toBe('passed')
  })

  it('sync mode + fail_on_test_failure=true + failed tests → 422', async () => {
    stubDispatch({
      runId: 'pipe-run-4',
      awaitTerminalSummary: {
        runId: 'pipe-run-4',
        status: 'failed',
        summary: { passed: 2, failed: 1, skipped: 0, total: 3 },
      },
    })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'ws-1',
        template_id: 'tpl-1',
        wait_for_completion: true,
        fail_on_test_failure: true,
      }),
    })
    expect(res.status).toBe(422)
    const body = await res.json() as { summary: { failed: number } }
    expect(body.summary.failed).toBe(1)
  })

  it('sync mode + fail_on_test_failure=false + failed tests → 200', async () => {
    stubDispatch({
      runId: 'pipe-run-5',
      awaitTerminalSummary: {
        runId: 'pipe-run-5',
        status: 'failed',
        summary: { passed: 0, failed: 3, skipped: 0, total: 3 },
      },
    })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'ws-1',
        template_id: 'tpl-1',
        wait_for_completion: true,
        fail_on_test_failure: false,
      }),
    })
    expect(res.status).toBe(200)
  })

  it('sync mode — 504 with run_id when terminal-wait times out', async () => {
    stubDispatch({
      runId: 'pipe-run-6',
      awaitTerminalReject: new hoistedErrors.FakePipelineRunTimeout('pipe-run-6', 1000),
    })
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: 'ws-1',
        template_id: 'tpl-1',
        wait_for_completion: true,
      }),
    })
    expect(res.status).toBe(504)
    const body = await res.json() as { run_id: string; status_url: string }
    expect(body.run_id).toBe('pipe-run-6')
    // Pipeline polling URL (source-filtered surface), not legacy
    // /api/v1/runs/:id (Copilot review fix).
    expect(body.status_url).toBe('/api/v1/pipelines/runs/pipe-run-6')
  })

  it('404 when template not found (TriggerInputError httpStatus 404)', async () => {
    hoisted.dispatchPipelineRun.mockRejectedValue(
      new hoistedErrors.FakeTriggerInputError(`template 'missing' not found`, 404),
    )
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'missing' }),
    })
    expect(res.status).toBe(404)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/template 'missing' not found/)
  })

  it('400 when generation template has no aiInstructions (AgentPromptRequiredError)', async () => {
    hoisted.dispatchPipelineRun.mockRejectedValue(new hoistedErrors.FakeAgentPromptRequiredError())
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('aiInstructions-required')
  })

  it('429 with Retry-After when admission gate rejects (PlanError status 429)', async () => {
    hoisted.dispatchPipelineRun.mockRejectedValue(new hoistedErrors.FakePlanError({
      status: 429,
      code: 'concurrent-cap',
      message: 'too many concurrent runs',
      detail: { retryAfterSeconds: 60 },
    }))
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('60')
  })

  it('403 with cross-tenant code on PipelineRunCrossTenantError', async () => {
    hoisted.dispatchPipelineRun.mockRejectedValue(
      new hoistedErrors.FakePipelineRunCrossTenantError('ws-1', 'ws-other'),
    )
    const res = await fetch(`${url}/pipelines/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace_id: 'ws-1', template_id: 'tpl-1' }),
    })
    expect(res.status).toBe(403)
    const body = await res.json() as { code: string }
    expect(body.code).toBe('cross-tenant')
  })
})

describe('GET /api/v1/pipelines/runs/:id', () => {
  it('returns ciSummary shape for a pipeline-source run', async () => {
    hoisted.runFindById.mockResolvedValue({
      _id: 'pipe-run-7',
      workspaceId: 'ws-1',
      source: 'pipeline',
      status: 'completed',
    })
    hoisted.toCiSummary.mockReturnValue({ runId: 'pipe-run-7', status: 'passed' })
    const res = await fetch(`${url}/pipelines/runs/pipe-run-7`)
    expect(res.status).toBe(200)
    const body = await res.json() as { runId: string }
    expect(body.runId).toBe('pipe-run-7')
  })

  it('404 when run was spawned from a different source', async () => {
    hoisted.runFindById.mockResolvedValue({
      _id: 'manual-run-1',
      workspaceId: 'ws-1',
      source: 'manual',
      status: 'completed',
    })
    const res = await fetch(`${url}/pipelines/runs/manual-run-1`)
    expect(res.status).toBe(404)
  })

  it('404 when run does not exist', async () => {
    hoisted.runFindById.mockResolvedValue(null)
    const res = await fetch(`${url}/pipelines/runs/missing-run`)
    expect(res.status).toBe(404)
  })
})
