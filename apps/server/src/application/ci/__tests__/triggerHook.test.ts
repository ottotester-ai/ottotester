/**
 * triggerHook — fan-out enqueue on terminal-state runs + reporter dispatch.
 *
 * Mocks the integration repo, outbox repo, and reporter registry at their
 * module boundaries. Asserts on:
 *   - webhook fan-out behavior (existing cases, unchanged)
 *   - reporter dispatch based on template flags
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const listByWorkspace = vi.fn<(workspaceId: string) => unknown>()
const enqueue = vi.fn<(input: unknown) => unknown>()
const decryptCi = vi.fn<(envelope: string) => string>()
const findById = vi.fn<(id: string) => unknown>()
const issueTrackerDispatch = vi.fn<(payload: unknown) => Promise<void>>()
const checkRunDispatch = vi.fn<(payload: unknown) => Promise<void>>()

vi.mock('@server/domain/ci/integrations/index.js', () => ({
  listByWorkspace: (workspaceId: string) => listByWorkspace(workspaceId),
  // Stubs for other re-exports the test doesn't drive.
  findOneByIdInWorkspace: vi.fn(),
  findOneByWorkspaceAndProvider: vi.fn(),
  create: vi.fn(),
  updateOneByIdInWorkspace: vi.fn(),
  deleteOneByIdInWorkspace: vi.fn(),
  touchLastUsedAt: vi.fn(),
}))
vi.mock('@server/domain/ci/webhookOutbox/index.js', () => ({
  enqueue: (input: unknown) => enqueue(input),
}))
vi.mock('@server/db/models/CiIntegration.js', () => ({
  decryptCiIntegrationSecret: (envelope: string) => decryptCi(envelope),
  CI_INTEGRATION_PROVIDERS: ['webhook', 'github', 'gitlab', 'azureDevops'],
}))
vi.mock('@server/domain/runTemplates/runTemplateRepository.js', () => ({
  findById: (id: string) => findById(id),
}))

// Reporter registry mock — lets individual tests assert reporter dispatch
// without exercising the real reporters (which have their own Mongo deps).
vi.mock('@server/application/ci/reporters/index.js', () => ({
  getReporter: (name: string) => {
    if (name === 'issueTracker') {
      return { name: 'issueTracker', dispatch: (p: unknown) => issueTrackerDispatch(p) }
    }
    if (name === 'checkRun') {
      return { name: 'checkRun', dispatch: (p: unknown) => checkRunDispatch(p) }
    }
    return undefined
  },
}))

import { onRunTerminal } from '@server/application/ci/triggerHook.js'

function integration(over: Partial<{
  _id: string
  workspaceId: string
  provider: 'webhook' | 'github' | 'gitlab' | 'azureDevops'
  callbackUrl: string
  secret: string
}> = {}): any {
  return {
    _id: 'i-1',
    workspaceId: 'ws-1',
    provider: 'webhook',
    callbackUrl: 'https://customer.example.com/webhook',
    secret: 'enc:v1:fake',
    ...over,
  }
}

function replayTemplate(over: Partial<{
  _id: string
  kind: 'replay' | 'generation' | 'resume'
  createIssueOnFailure: boolean
  postCheckRunOnFailure: boolean
}> = {}): any {
  return {
    _id: 'tpl-1',
    kind: 'replay',
    createIssueOnFailure: false,
    postCheckRunOnFailure: false,
    ...over,
  }
}

beforeEach(() => {
  listByWorkspace.mockReset()
  enqueue.mockReset().mockResolvedValue({})
  decryptCi.mockReset().mockReturnValue('my-secret')
  findById.mockReset().mockResolvedValue(null)
  issueTrackerDispatch.mockReset().mockResolvedValue(undefined)
  checkRunDispatch.mockReset().mockResolvedValue(undefined)
})

// ── Webhook fan-out (existing behavior, unchanged) ──────────────────────

describe('onRunTerminal — webhook fan-out', () => {
  it('enqueues one outbox row per webhook integration with snapshotted url+secret', async () => {
    listByWorkspace.mockResolvedValueOnce([
      integration({ _id: 'i-A', callbackUrl: 'https://a.example.com/hook' }),
      integration({ _id: 'i-B', callbackUrl: 'https://b.example.com/hook' }),
    ])
    await onRunTerminal({
      workspaceId: 'ws-1',
      runId: 'run-1',
      runUrl: 'https://app.example.com/workspaces/ws-1/variants/v-1/runs/run-1',
      status: 'completed',
      summary: { passed: 5, failed: 0, skipped: 0, total: 5 },
    })
    expect(enqueue).toHaveBeenCalledTimes(2)
    const ids = (enqueue.mock.calls as any[][]).map(([arg]) => (arg as { integrationId: string }).integrationId)
    expect(ids.sort()).toEqual(['i-A', 'i-B'])
    const firstArg = enqueue.mock.calls[0][0] as Record<string, unknown>
    expect(firstArg.workspaceId).toBe('ws-1')
    expect(firstArg.runId).toBe('run-1')
    expect(firstArg.event).toBe('run.completed')
    expect(firstArg.callbackUrl).toMatch(/example\.com/)
    expect(firstArg.secret).toBe('my-secret')
  })

  it('caps failingTests at 50 in the payload and flags truncation', async () => {
    listByWorkspace.mockResolvedValueOnce([integration()])
    const failing = Array.from({ length: 80 }, (_, i) => ({
      id: `t-${i}`, name: `test ${i}`, errorMessage: 'boom',
    }))
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'failed', failingTests: failing,
    })
    const enqueued = enqueue.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect((enqueued.payload.failingTests as unknown[])).toHaveLength(50)
    expect(enqueued.payload.failingTestsTruncated).toBe(true)
    expect(enqueued.payload.failingTestsTotal).toBe(80)
  })

  it('omits failingTests / truncation flags when the list is empty', async () => {
    listByWorkspace.mockResolvedValueOnce([integration()])
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed', failingTests: [],
    })
    const enqueued = enqueue.mock.calls[0][0] as { payload: Record<string, unknown> }
    expect(enqueued.payload).not.toHaveProperty('failingTests')
    expect(enqueued.payload).not.toHaveProperty('failingTestsTruncated')
  })

  it('maps status to event name correctly', async () => {
    listByWorkspace.mockResolvedValue([integration()])
    for (const [status, expected] of [
      ['completed', 'run.completed'],
      ['failed',    'run.failed'],
      ['cancelled', 'run.cancelled'],
    ] as const) {
      enqueue.mockClear()
      await onRunTerminal({
        workspaceId: 'ws-1', runId: 'run-1',
        runUrl: 'https://app/x', status,
      })
      expect((enqueue.mock.calls[0][0] as { event: string }).event).toBe(expected)
    }
  })

  it('uses perTriggerCallbackUrl override when supplied (but keeps the integration secret)', async () => {
    listByWorkspace.mockResolvedValueOnce([integration({ callbackUrl: 'https://default.example.com/hook' })])
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed',
      perTriggerCallbackUrl: 'https://override.example.com/hook',
    })
    const enqueued = enqueue.mock.calls[0][0] as { callbackUrl: string; secret: string }
    expect(enqueued.callbackUrl).toBe('https://override.example.com/hook')
    expect(enqueued.secret).toBe('my-secret') // still from the integration
  })

  it('skips non-webhook providers (Phase B/C not shipped yet)', async () => {
    listByWorkspace.mockResolvedValueOnce([
      integration({ _id: 'i-G', provider: 'github' }),
      integration({ _id: 'i-W', provider: 'webhook' }),
    ])
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed',
    })
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect((enqueue.mock.calls[0][0] as { integrationId: string }).integrationId).toBe('i-W')
  })

  it('no-ops gracefully when no webhook integration is registered', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed',
      perTriggerCallbackUrl: 'https://override.example.com/hook',
    })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('does not throw when listByWorkspace rejects (best-effort, continues to reporter dispatch)', async () => {
    listByWorkspace.mockRejectedValueOnce(new Error('mongo blew up'))
    await expect(onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed',
    })).resolves.toBeUndefined()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('does not throw when one integration enqueue rejects (fans out remaining)', async () => {
    listByWorkspace.mockResolvedValueOnce([
      integration({ _id: 'i-A' }),
      integration({ _id: 'i-B' }),
    ])
    enqueue
      .mockRejectedValueOnce(new Error('insert blew up'))
      .mockResolvedValueOnce({})
    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1',
      runUrl: 'https://app/x', status: 'completed',
    })
    // Both integrations get an enqueue attempt; the first throws but
    // is caught + logged.
    expect(enqueue).toHaveBeenCalledTimes(2)
  })
})

// ── Reporter dispatch ───────────────────────────────────────────────────

describe('onRunTerminal — reporter dispatch', () => {
  it('dispatches to issueTracker reporter when createIssueOnFailure:true + status:failed', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({ createIssueOnFailure: true }))

    await onRunTerminal({
      workspaceId: 'ws-1',
      runId: 'run-1',
      runUrl: 'https://app/x',
      status: 'failed',
      summary: { passed: 0, failed: 2, skipped: 0, total: 2 },
      templateId: 'tpl-1',
      applicationId: 'app-1',
    })

    expect(issueTrackerDispatch).toHaveBeenCalledOnce()
    const payload = issueTrackerDispatch.mock.calls[0][0] as Record<string, unknown>
    expect(payload.runId).toBe('run-1')
    expect(payload.workspaceId).toBe('ws-1')
    expect(payload.applicationId).toBe('app-1')
    expect(payload.templateId).toBe('tpl-1')
    expect(payload.status).toBe('failed')
  })

  it('does NOT dispatch issueTracker when status is completed (not a failure)', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({ createIssueOnFailure: true }))

    await onRunTerminal({
      workspaceId: 'ws-1',
      runId: 'run-1',
      runUrl: 'https://app/x',
      status: 'completed',
      templateId: 'tpl-1',
      applicationId: 'app-1',
    })

    expect(issueTrackerDispatch).not.toHaveBeenCalled()
  })

  it('does NOT dispatch issueTracker when status is canceled', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({ createIssueOnFailure: true }))

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-1', runUrl: 'https://app/x',
      status: 'cancelled', templateId: 'tpl-1', applicationId: 'app-1',
    })

    expect(issueTrackerDispatch).not.toHaveBeenCalled()
  })

  it('dispatches to checkRun reporter when postCheckRunOnFailure:true + status:failed + buildMetadata', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({ postCheckRunOnFailure: true }))

    await onRunTerminal({
      workspaceId: 'ws-1',
      runId: 'run-2',
      runUrl: 'https://app/x',
      status: 'failed',
      summary: { passed: 0, failed: 1, skipped: 0, total: 1 },
      buildMetadata: { commitSha: 'abc123', repo: 'my-org/my-repo' },
      templateId: 'tpl-2',
      applicationId: 'app-1',
    })

    expect(checkRunDispatch).toHaveBeenCalledOnce()
    const payload = checkRunDispatch.mock.calls[0][0] as Record<string, unknown>
    expect(payload.runId).toBe('run-2')
    expect(payload.templateId).toBe('tpl-2')
    expect(payload.status).toBe('failed')
    expect((payload.buildMetadata as any).commitSha).toBe('abc123')
  })

  it('dispatches both reporters when both flags are set', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({
      createIssueOnFailure: true,
      postCheckRunOnFailure: true,
    }))

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-3', runUrl: 'https://app/x',
      status: 'failed',
      templateId: 'tpl-3', applicationId: 'app-1',
      buildMetadata: { commitSha: 'xyz', repo: 'org/repo' },
    })

    expect(issueTrackerDispatch).toHaveBeenCalledOnce()
    expect(checkRunDispatch).toHaveBeenCalledOnce()
  })

  it('skips both reporters when neither flag is set', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({
      createIssueOnFailure: false,
      postCheckRunOnFailure: false,
    }))

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-4', runUrl: 'https://app/x',
      status: 'failed',
      templateId: 'tpl-4', applicationId: 'app-1',
    })

    expect(issueTrackerDispatch).not.toHaveBeenCalled()
    expect(checkRunDispatch).not.toHaveBeenCalled()
  })

  it('skips reporter dispatch when templateId is absent (backwards-compat callers)', async () => {
    listByWorkspace.mockResolvedValueOnce([])

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-5', runUrl: 'https://app/x',
      status: 'failed',
      // No templateId — legacy caller path.
    })

    expect(findById).not.toHaveBeenCalled()
    expect(issueTrackerDispatch).not.toHaveBeenCalled()
    expect(checkRunDispatch).not.toHaveBeenCalled()
  })

  it('skips reporter dispatch for generation and resume templates (kind guard)', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    // A generation template — dispatch should skip the reporter check entirely.
    findById.mockResolvedValueOnce({ _id: 'tpl-g', kind: 'generation' })

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-6', runUrl: 'https://app/x',
      status: 'failed',
      templateId: 'tpl-g', applicationId: 'app-1',
    })

    expect(issueTrackerDispatch).not.toHaveBeenCalled()
    expect(checkRunDispatch).not.toHaveBeenCalled()
  })

  it('does not throw when reporter dispatch rejects (best-effort)', async () => {
    listByWorkspace.mockResolvedValueOnce([])
    findById.mockResolvedValueOnce(replayTemplate({ createIssueOnFailure: true }))
    issueTrackerDispatch.mockRejectedValueOnce(new Error('reporter blew up'))

    await expect(onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-7', runUrl: 'https://app/x',
      status: 'failed',
      templateId: 'tpl-7', applicationId: 'app-1',
    })).resolves.toBeUndefined()
  })

  it('fires webhook fan-out AND reporters independently when both are configured', async () => {
    listByWorkspace.mockResolvedValueOnce([integration()])
    findById.mockResolvedValueOnce(replayTemplate({ createIssueOnFailure: true }))

    await onRunTerminal({
      workspaceId: 'ws-1', runId: 'run-8', runUrl: 'https://app/x',
      status: 'failed',
      summary: { passed: 0, failed: 1, skipped: 0, total: 1 },
      templateId: 'tpl-8', applicationId: 'app-1',
    })

    // Webhook was enqueued.
    expect(enqueue).toHaveBeenCalledTimes(1)
    // Issue-tracker reporter also fired.
    expect(issueTrackerDispatch).toHaveBeenCalledOnce()
  })
})

// ── Check Run stub reporter unit tests ─────────────────────────────────

describe('buildCheckRunPayload (checkRunReporter helper)', () => {
  it('returns null when buildMetadata is absent', async () => {
    const { buildCheckRunPayload } = await import('@server/application/ci/reporters/checkRunReporter.js')
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1',
      applicationId: 'app-1',
      runId: 'run-1',
      templateId: 'tpl-1',
      status: 'failed',
      runUrl: 'https://app/x',
      buildMetadata: undefined,
    })
    expect(result).toBeNull()
  })

  it('returns null when commitSha is missing from buildMetadata', async () => {
    const { buildCheckRunPayload } = await import('@server/application/ci/reporters/checkRunReporter.js')
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { repo: 'org/repo' },
    })
    expect(result).toBeNull()
  })

  it('returns null when repo is missing from buildMetadata', async () => {
    const { buildCheckRunPayload } = await import('@server/application/ci/reporters/checkRunReporter.js')
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed', runUrl: 'https://app/x',
      buildMetadata: { commitSha: 'abc123' },
    })
    expect(result).toBeNull()
  })

  it('builds the payload when commitSha + repo are present', async () => {
    const { buildCheckRunPayload } = await import('@server/application/ci/reporters/checkRunReporter.js')
    const result = buildCheckRunPayload({
      workspaceId: 'ws-1', applicationId: 'app-1', runId: 'run-1',
      templateId: 'tpl-1', status: 'failed',
      runUrl: 'https://app.example.com/runs/run-1',
      summary: { passed: 2, failed: 3, skipped: 0, total: 5 },
      buildMetadata: { commitSha: 'abc123', repo: 'my-org/my-repo' },
    })
    expect(result).not.toBeNull()
    expect(result!.headSha).toBe('abc123')
    expect(result!.repo).toBe('my-org/my-repo')
    expect(result!.conclusion).toBe('failure')
    expect(result!.name).toBe('OttoTester')
    expect(result!.detailsUrl).toBe('https://app.example.com/runs/run-1')
    expect(result!.output.title).toBe('3 of 5 tests failed')
  })
})
