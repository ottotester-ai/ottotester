/**
 * dispatchPipelineRun — application-layer unit tests.
 *
 * Covers:
 *   - Happy path: buildRunRequest is called, runRepo.create stamps
 *     source: 'pipeline', startTestRun is dispatched, runId returned.
 *   - Cross-tenant guard: template's workspaceId mismatch → 403-eq error.
 *   - Error propagation: TriggerInputError / PlanError / AgentPromptRequiredError
 *     all propagate so the route can map to HTTP status.
 *   - awaitTerminal: resolves with CI summary when progress callback
 *     reports a terminal status; rejects on timeout.
 *
 * The progress callback is invoked from the mocked `startTestRun`,
 * mirroring the pattern in `triggerDispatcherOrdering.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mocked surfaces ────────────────────────────────────────────────────
const hoisted = vi.hoisted(() => ({
  buildRunRequest: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  admitRun: vi.fn<(...a: unknown[]) => Promise<void>>(),
  runCreate: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  runUpdateRunStatus: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  runFindOneByIdInWorkspace: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  startTestRun: vi.fn<(...a: unknown[]) => Promise<string>>(),
  onRunStart: vi.fn<(...a: unknown[]) => Promise<void>>(),
  onRunTerminal: vi.fn<(...a: unknown[]) => Promise<void>>(),
  assertAgentPromptPresent: vi.fn<(...a: unknown[]) => void>(),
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
    status: number; code: string; upgradeHint?: string; detail?: Record<string, unknown>
    constructor(opts: { status: number; code: string; message: string }) {
      super(opts.message); this.status = opts.status; this.code = opts.code
    }
  }
  class FakeAgentPromptRequiredError extends Error {
    status = 400; code = 'aiInstructions-required'
    constructor() { super('Agent Prompt required') }
  }
  return {
    FakeTriggerInputError,
    FakePlanError,
    FakeAgentPromptRequiredError,
  }
})

vi.mock('@server/application/runs/buildRunRequest.js', () => ({
  buildRunRequest: (...a: unknown[]) => hoisted.buildRunRequest(...a),
  TriggerInputError: hoistedErrors.FakeTriggerInputError,
}))
vi.mock('@server/application/runs/admissionGate.js', () => ({
  admitRun: (...a: unknown[]) => hoisted.admitRun(...a),
  PlanError: hoistedErrors.FakePlanError,
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  create: (...a: unknown[]) => hoisted.runCreate(...a),
  updateRunStatus: (...a: unknown[]) => hoisted.runUpdateRunStatus(...a),
  findOneByIdInWorkspace: (...a: unknown[]) => hoisted.runFindOneByIdInWorkspace(...a),
}))
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...a: unknown[]) => hoisted.startTestRun(...a),
  assertAgentPromptPresent: (...a: unknown[]) => hoisted.assertAgentPromptPresent(...a),
  AgentPromptRequiredError: hoistedErrors.FakeAgentPromptRequiredError,
}))
vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (r: unknown) => r,
  summarizeResults: (_r: unknown, s: unknown) => s,
}))
vi.mock('@server/application/ci/triggerHook.js', () => ({
  onRunStart: (...a: unknown[]) => hoisted.onRunStart(...a),
  onRunTerminal: (...a: unknown[]) => hoisted.onRunTerminal(...a),
}))
vi.mock('@server/application/runs/ciSummary.js', () => ({
  toCiSummary: (run: Record<string, unknown>) => ({
    runId: run._id,
    status: run.status,
    summary: run.summary ?? { passed: 0, failed: 0, skipped: 0, total: 0 },
  }),
}))

const { dispatchPipelineRun, PipelineRunCrossTenantError, PipelineRunTimeout } = await import('../dispatchPipelineRun.js')

const BUILT = {
  request: {
    id: 'placeholder',
    applicationId: 'app-1',
    targetUrl: 'https://example.com',
    variant: { id: 'v-1', name: 'v', baseUrl: 'https://example.com', status: 'live' },
    objectName: '', fields: [], relativePath: '',
    testCaseIds: ['tc-1'],
    phases: ['execute'],
  },
  browserConfig: { type: 'chromium', headless: true, timeout: 5000 },
  workspaceId: 'ws-1',
  applicationId: 'app-1',
  template: { _id: 'tpl-1', kind: 'replay', variantId: 'v-1', workspaceId: 'ws-1' },
}

beforeEach(() => {
  hoisted.buildRunRequest.mockReset().mockResolvedValue(BUILT)
  hoisted.admitRun.mockReset().mockResolvedValue(undefined)
  hoisted.runCreate.mockReset().mockResolvedValue({})
  hoisted.runUpdateRunStatus.mockReset().mockResolvedValue({})
  hoisted.runFindOneByIdInWorkspace.mockReset()
  hoisted.startTestRun.mockReset().mockResolvedValue('ignored')
  hoisted.onRunStart.mockReset().mockResolvedValue(undefined)
  hoisted.onRunTerminal.mockReset().mockResolvedValue(undefined)
  hoisted.assertAgentPromptPresent.mockReset()
})

describe('dispatchPipelineRun', () => {
  it('happy path: stamps source: pipeline + apiKeyId in buildMetadata + invokes startTestRun', async () => {
    const out = await dispatchPipelineRun({
      workspaceId: 'ws-1',
      templateId: 'tpl-1',
      apiKeyId: 'tok-1',
    })
    expect(out.runId).toMatch(/^[0-9a-f-]{36}$/)
    // The same link the reporters get, handed back for the async reply.
    expect(out.runUrl).toMatch(new RegExp(`/workspaces/ws-1/variants/v-1/runs/${out.runId}$`))
    expect(hoisted.runCreate).toHaveBeenCalledTimes(1)
    const createCall = hoisted.runCreate.mock.calls[0][0] as Record<string, unknown>
    expect(createCall.source).toBe('pipeline')
    expect(createCall.workspaceId).toBe('ws-1')
    expect(createCall.templateId).toBe('tpl-1')
    expect(createCall.buildMetadata).toMatchObject({ pipelineTokenId: 'tok-1' })
    expect(hoisted.startTestRun).toHaveBeenCalledTimes(1)
  })

  it('hands the reporters an absolute run link from FRONTEND_URL, never APP_BASE_URL', async () => {
    const saved = { FRONTEND_URL: process.env.FRONTEND_URL, APP_BASE_URL: process.env.APP_BASE_URL }
    process.env.FRONTEND_URL = 'https://app.example.test'
    process.env.APP_BASE_URL = 'https://old.example.test'
    try {
      const out = await dispatchPipelineRun({ workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1' })
      const [payload] = hoisted.onRunStart.mock.calls[0] as [{ runUrl: string }]
      expect(payload.runUrl).toBe(`https://app.example.test/workspaces/ws-1/variants/v-1/runs/${out.runId}`)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('threads targetUrlOverride through to buildRunRequest', async () => {
    await dispatchPipelineRun({
      workspaceId: 'ws-1',
      templateId: 'tpl-1',
      apiKeyId: 'tok-1',
      targetUrlOverride: 'https://preview.example.com',
    })
    const buildCall = hoisted.buildRunRequest.mock.calls[0][1] as Record<string, unknown>
    expect(buildCall.targetUrlOverride).toBe('https://preview.example.com')
  })

  it('throws PipelineRunCrossTenantError when template resolves to a different workspace', async () => {
    hoisted.buildRunRequest.mockResolvedValue({ ...BUILT, workspaceId: 'ws-other' })
    await expect(
      dispatchPipelineRun({ workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1' }),
    ).rejects.toBeInstanceOf(PipelineRunCrossTenantError)
    expect(hoisted.runCreate).not.toHaveBeenCalled()
    expect(hoisted.startTestRun).not.toHaveBeenCalled()
  })

  it('propagates AgentPromptRequiredError', async () => {
    hoisted.assertAgentPromptPresent.mockImplementation(() => {
      throw new hoistedErrors.FakeAgentPromptRequiredError()
    })
    await expect(
      dispatchPipelineRun({ workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1' }),
    ).rejects.toBeInstanceOf(hoistedErrors.FakeAgentPromptRequiredError)
    expect(hoisted.runCreate).not.toHaveBeenCalled()
  })

  it('propagates PlanError from admission gate', async () => {
    hoisted.admitRun.mockRejectedValue(new hoistedErrors.FakePlanError({
      status: 429, code: 'concurrent-cap', message: 'too many runs',
    }))
    await expect(
      dispatchPipelineRun({ workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1' }),
    ).rejects.toBeInstanceOf(hoistedErrors.FakePlanError)
  })

  it('propagates TriggerInputError from buildRunRequest', async () => {
    hoisted.buildRunRequest.mockRejectedValue(
      new hoistedErrors.FakeTriggerInputError(`template 'missing' not found`, 404),
    )
    await expect(
      dispatchPipelineRun({ workspaceId: 'ws-1', templateId: 'missing', apiKeyId: 'tok-1' }),
    ).rejects.toBeInstanceOf(hoistedErrors.FakeTriggerInputError)
  })

  it('awaitTerminal resolves with the CI summary when progress callback reports terminal', async () => {
    // Stub startTestRun to invoke progress with a terminal status.
    hoisted.runFindOneByIdInWorkspace.mockResolvedValue({
      _id: 'run-X',
      workspaceId: 'ws-1',
      status: 'completed',
      summary: { passed: 1, failed: 0, skipped: 0, total: 1 },
    })
    hoisted.startTestRun.mockImplementation((async (...args: unknown[]) => {
      const onProgress = args[2] as (p: unknown) => Promise<void> | void
      await onProgress({
        runId: 'placeholder',
        status: 'completed',
        results: [],
        summary: { passed: 1, failed: 0, skipped: 0, total: 1 },
      })
      return 'placeholder'
    }) as (...a: unknown[]) => Promise<string>)
    const out = await dispatchPipelineRun({
      workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1',
    })
    // The findOneByIdInWorkspace mock returns a fixed _id; the
    // re-read returns that, which the summary transformer renders.
    const summary = await out.awaitTerminal(5_000)
    expect(summary).toMatchObject({ runId: 'run-X', status: 'completed' })
  })

  it('awaitTerminal rejects with PipelineRunTimeout when terminal not reached in time', async () => {
    // startTestRun returns without invoking the progress callback.
    hoisted.startTestRun.mockResolvedValue('placeholder')
    const out = await dispatchPipelineRun({
      workspaceId: 'ws-1', templateId: 'tpl-1', apiKeyId: 'tok-1',
    })
    await expect(out.awaitTerminal(50)).rejects.toBeInstanceOf(PipelineRunTimeout)
  })
})
