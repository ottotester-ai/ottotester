/**
 * Pipeline-ordering test for the Pipeline Integration spawn contract.
 *
 * Per CLAUDE.md "Pipeline-ordering tests for cross-phase contracts":
 * when a PR makes phase B depend on phase A's side effects, an
 * ordering test in the same PR is mandatory. Unit tests of the
 * individual phases will not catch contract regressions.
 *
 * The contract pinned here:
 *
 *   1. The lifecycle order for a pipeline spawn matches the order
 *      `dispatchTemplateRun` uses for the deployment_status webhook:
 *      buildRunRequest → admitRun → runRepo.create → onRunStart →
 *      startTestRun → onRunTerminal.
 *
 *   2. Given identical `templateId` + `targetUrlOverride` inputs, both
 *      paths invoke `buildRunRequest` with the SAME camelCase shape,
 *      so the spawned TestRunRequest is identical. (The contract
 *      difference between the two paths is the buildMetadata and the
 *      `source` discriminator — those ARE expected to differ; this
 *      test pins that everything else stays in lockstep.)
 *
 * A future refactor that reorders any lifecycle step in EITHER path,
 * or that diverges the shared buildRunRequest call shape, breaks this
 * test.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Capture an ordered event log across the mocks ───────────────────────
const callLog: Array<{ where: 'pipeline' | 'webhook'; step: string; args?: unknown }> = []

const mockBuildRunRequest = vi.fn<(...a: unknown[]) => Promise<unknown>>(async (...args) => {
  callLog.push({ where: 'pending', step: 'buildRunRequest', args: args[1] } as never)
  return makeBuiltRunRequest()
})
const mockAdmitRun = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push({ where: 'pending', step: 'admitRun' } as never)
})
const mockRunRepoCreate = vi.fn<(...a: unknown[]) => Promise<unknown>>(async (...args) => {
  callLog.push({ where: 'pending', step: 'runRepo.create', args: args[0] } as never)
  return {}
})
const mockStartTestRun = vi.fn<(...a: unknown[]) => Promise<string>>(async (...args) => {
  callLog.push({ where: 'pending', step: 'startTestRun' } as never)
  // Drive the progress callback synchronously so onRunTerminal lands
  // in the log before the dispatch resolves.
  const onProgress = args[2] as (p: unknown) => Promise<void> | void
  await onProgress({
    runId: 'placeholder',
    status: 'completed',
    results: [],
    summary: { passed: 1, failed: 0, skipped: 0, total: 1 },
  })
  return 'placeholder'
})
const mockOnRunStart = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push({ where: 'pending', step: 'onRunStart' } as never)
})
const mockOnRunTerminal = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push({ where: 'pending', step: 'onRunTerminal' } as never)
})

vi.mock('@server/application/runs/buildRunRequest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/buildRunRequest.js')>()
  return { ...actual, buildRunRequest: (...a: unknown[]) => mockBuildRunRequest(...a) }
})
vi.mock('@server/application/runs/admissionGate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/admissionGate.js')>()
  return { ...actual, admitRun: (...a: unknown[]) => mockAdmitRun(...a) }
})
vi.mock('@server/domain/testRuns/runRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testRuns/runRepository.js')>()
  return {
    ...actual,
    create: (...a: unknown[]) => mockRunRepoCreate(...a),
    updateRunStatus: vi.fn(async () => {}),
    findOneByIdInWorkspace: vi.fn(async () => ({
      _id: 'placeholder',
      workspaceId: 'ws-1',
      status: 'completed',
      startedAt: new Date(),
      summary: { passed: 1, failed: 0, skipped: 0, total: 1 },
    })),
  }
})
vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...a: unknown[]) => mockStartTestRun(...a),
  assertAgentPromptPresent: vi.fn(),
  AgentPromptRequiredError: class extends Error {},
}))
vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (r: unknown) => r,
  summarizeResults: (_r: unknown, s: unknown) => s,
}))
vi.mock('@server/application/ci/triggerHook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/ci/triggerHook.js')>()
  return {
    ...actual,
    onRunStart: (...a: unknown[]) => mockOnRunStart(...a),
    onRunTerminal: (...a: unknown[]) => mockOnRunTerminal(...a),
  }
})

const { dispatchPipelineRun } = await import('@server/application/runs/dispatchPipelineRun.js')
const { dispatchMatchedRules, _clearDedupeCacheForTests } =
  await import('@server/application/ci/triggerDispatcher.js')

function makeBuiltRunRequest(): unknown {
  return {
    request: {
      id: 'placeholder',
      applicationId: 'app-1',
      targetUrl: 'https://preview.example.com',
      variant: { id: 'v-1', name: 'v', baseUrl: 'https://example.com', status: 'active' },
      objectName: '', fields: [], relativePath: '',
      testCaseIds: ['tc-1'],
      phases: ['execute'],
    },
    browserConfig: { type: 'chromium', headless: true, timeout: 5000 },
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    template: { _id: 'tpl-1', kind: 'replay', variantId: 'v-1', workspaceId: 'ws-1' },
  }
}

function makeRule(): unknown {
  return {
    _id: 'rule-1',
    provider: 'github',
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    repoIdentifier: 'acme/checkout',
    templateId: 'tpl-1',
    eventType: 'deployment_status',
    isDefault: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

beforeEach(() => {
  callLog.length = 0
  _clearDedupeCacheForTests()
  mockBuildRunRequest.mockClear()
  mockAdmitRun.mockClear()
  mockRunRepoCreate.mockClear()
  mockStartTestRun.mockClear()
  mockOnRunStart.mockClear()
  mockOnRunTerminal.mockClear()
})

describe('pipeline-ordering: /api/v1/pipelines/runs vs. deployment_status webhook', () => {
  it('Pipeline spawn fires buildRunRequest → admitRun → runRepo.create → onRunStart → startTestRun → onRunTerminal in order', async () => {
    await dispatchPipelineRun({
      workspaceId: 'ws-1',
      templateId: 'tpl-1',
      apiKeyId: 'tok-1',
      targetUrlOverride: 'https://preview.example.com',
    })
    const steps = callLog.map(c => c.step)
    expect(steps[0]).toBe('buildRunRequest')
    expect(steps[1]).toBe('admitRun')
    expect(steps[2]).toBe('runRepo.create')
    expect(steps[3]).toBe('onRunStart')
    expect(steps[4]).toBe('startTestRun')
    expect(steps[5]).toBe('onRunTerminal')
  })

  it('Webhook spawn fires the same lifecycle in the same order', async () => {
    await dispatchMatchedRules(
      [makeRule() as never],
      {
        provider: 'github',
        repoIdentifier: 'acme/checkout',
        branch: 'main',
        sha: 'deadbeef',
        environment: 'Preview',
        environmentUrl: 'https://preview.example.com',
      },
      'ws-1',
    )
    const steps = callLog.map(c => c.step)
    expect(steps[0]).toBe('buildRunRequest')
    expect(steps[1]).toBe('admitRun')
    expect(steps[2]).toBe('runRepo.create')
    expect(steps[3]).toBe('onRunStart')
    expect(steps[4]).toBe('startTestRun')
    expect(steps[5]).toBe('onRunTerminal')
  })

  it('Both paths invoke buildRunRequest with the same camelCase shape given identical inputs', async () => {
    // Pipeline path
    callLog.length = 0
    await dispatchPipelineRun({
      workspaceId: 'ws-1',
      templateId: 'tpl-1',
      apiKeyId: 'tok-1',
      targetUrlOverride: 'https://preview.example.com',
    })
    const pipelineBuildArgs = callLog.find(c => c.step === 'buildRunRequest')?.args as Record<string, unknown>

    // Webhook path
    callLog.length = 0
    _clearDedupeCacheForTests()
    await dispatchMatchedRules(
      [makeRule() as never],
      {
        provider: 'github',
        repoIdentifier: 'acme/checkout',
        branch: 'main',
        sha: 'deadbeef',
        environmentUrl: 'https://preview.example.com',
      },
      'ws-1',
    )
    const webhookBuildArgs = callLog.find(c => c.step === 'buildRunRequest')?.args as Record<string, unknown>

    // The CONTRACT: both call buildRunRequest with the same templateId
    // and the same targetUrlOverride. The two paths' buildMetadata
    // differs (intentional — webhook stamps commit / repo / branch,
    // pipeline stamps pipelineTokenId), but that's a runRepo.create
    // argument, not a buildRunRequest argument.
    expect(pipelineBuildArgs.templateId).toBe(webhookBuildArgs.templateId)
    expect(pipelineBuildArgs.targetUrlOverride).toBe(webhookBuildArgs.targetUrlOverride)
    expect(pipelineBuildArgs.targetUrlOverride).toBe('https://preview.example.com')
  })

  it('Pipeline spawn stamps source: pipeline, webhook spawn stamps source: github_deployment_status', async () => {
    // Pipeline path
    callLog.length = 0
    await dispatchPipelineRun({
      workspaceId: 'ws-1',
      templateId: 'tpl-1',
      apiKeyId: 'tok-1',
    })
    const pipelineCreateArgs = callLog.find(c => c.step === 'runRepo.create')?.args as Record<string, unknown>
    expect(pipelineCreateArgs.source).toBe('pipeline')

    // Webhook path
    callLog.length = 0
    _clearDedupeCacheForTests()
    await dispatchMatchedRules(
      [makeRule() as never],
      {
        provider: 'github',
        repoIdentifier: 'acme/checkout',
        branch: 'main',
        sha: 'deadbeef',
      },
      'ws-1',
    )
    const webhookCreateArgs = callLog.find(c => c.step === 'runRepo.create')?.args as Record<string, unknown>
    expect(webhookCreateArgs.source).toBe('github_deployment_status')
  })
})
