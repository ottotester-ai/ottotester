/**
 * Pipeline-ordering test for the run lifecycle reporter hooks.
 *
 * Per CLAUDE.md "Pipeline-ordering tests for cross-phase contracts":
 * when a PR makes phase B depend on phase A's side effects, an
 * ordering test in the same PR is mandatory. Unit tests of the
 * individual phases will not catch contract regressions.
 *
 * The contract we pin here:
 *
 *   1. `onRunStart` fires BEFORE the orchestrator boots
 *      (`startTestRun`). The Check Run reporter must POST the
 *      `in_progress` Check Run before the first test starts, so
 *      the PR's "Checks" tab shows "Tests running" the moment
 *      GitHub processed the event.
 *
 *   2. `runRepo.create` fires BEFORE `onRunStart`. The Check Run
 *      reporter stamps `externalCheckRunId` on the TestRun row;
 *      the row must exist when the reporter writes to it.
 *
 *   3. `onRunTerminal` fires AFTER the orchestrator's progress
 *      callback signals a non-running status. This is already
 *      pinned by the existing `triggerDispatcher.test.ts` for the
 *      rule-fire path; we re-assert it here in conjunction with
 *      the run-start hook so a future refactor can't reorder one
 *      without the other being noticed.
 *
 * The assertion strategy is the same one Vitest patterns use for
 * call-order checks across mocked surfaces: capture a flat event
 * log in mock fns, then compare to an expected sequence.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AnyTriggerRule } from '@server/domain/triggerRules/triggerRuleRepository.js'
import type { MatchableEvent } from '@server/application/ci/triggerDispatcher.js'

// ── Capture an ordered event log across the mocks ───────────────────────
const callLog: string[] = []

const mockBuildRunRequest = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => {
  callLog.push('buildRunRequest')
  return makeBuiltRunRequest()
})
const mockAdmitRun = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push('admitRun')
})
const mockRunRepoCreate = vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => {
  callLog.push('runRepo.create')
  return {}
})
const mockStartTestRun = vi.fn<(...a: unknown[]) => Promise<string>>(async () => {
  callLog.push('startTestRun')
  return 'run-1'
})
const mockOnRunStart = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push('onRunStart')
})
const mockOnRunTerminal = vi.fn<(...a: unknown[]) => Promise<void>>(async () => {
  callLog.push('onRunTerminal')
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
  }
})

vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...a: unknown[]) => mockStartTestRun(...a),
}))

vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (results: unknown) => results,
  summarizeResults: (_r: unknown, summary: unknown) => summary,
}))

vi.mock('@server/application/ci/triggerHook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/ci/triggerHook.js')>()
  return {
    ...actual,
    onRunStart: (...a: unknown[]) => mockOnRunStart(...a),
    onRunTerminal: (...a: unknown[]) => mockOnRunTerminal(...a),
  }
})

const { dispatchMatchedRules, _clearDedupeCacheForTests } =
  await import('@server/application/ci/triggerDispatcher.js')

// ── Test helpers ────────────────────────────────────────────────────────

function makeBuiltRunRequest(): unknown {
  return {
    request: {
      id: 'run-1',
      applicationId: 'app-1',
      targetUrl: 'http://example.com',
      variant: { id: 'v-1', name: 'v', baseUrl: 'http://example.com', status: 'active' },
      objectName: '',
      fields: [],
      relativePath: '',
      testCaseIds: ['tc-1'],
      phases: ['execute'],
    },
    browserConfig: { type: 'chromium', headless: true, timeout: 5000 },
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    template: { _id: 'tpl-1', kind: 'replay', variantId: 'v-1', workspaceId: 'ws-1' },
  }
}

function makeRule(overrides: Partial<AnyTriggerRule> = {}): AnyTriggerRule {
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
    ...overrides,
  } as AnyTriggerRule
}

function makeEvent(): MatchableEvent {
  return {
    provider: 'github',
    repoIdentifier: 'acme/checkout',
    branch: 'main',
    sha: 'deadbeef',
    environment: 'Preview',
    environmentUrl: 'https://preview.example.com',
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

// ── The ordering contract ───────────────────────────────────────────────

describe('triggerDispatcher run lifecycle ordering', () => {
  it('fires onRunStart AFTER runRepo.create and BEFORE startTestRun', async () => {
    await dispatchMatchedRules([makeRule()], makeEvent(), 'ws-1')

    // The fire-and-forget `startTestRun` is launched at the end of
    // `dispatchTemplateRun`. By the time `dispatchMatchedRules`
    // resolves, the synchronous chain through `onRunStart` has run,
    // and `startTestRun` has been INVOKED (its mock recorded the
    // call) even though we don't await its callback chain here.
    const idxCreate = callLog.indexOf('runRepo.create')
    const idxStart = callLog.indexOf('onRunStart')
    const idxRun = callLog.indexOf('startTestRun')

    expect(idxCreate).toBeGreaterThanOrEqual(0)
    expect(idxStart).toBeGreaterThanOrEqual(0)
    expect(idxRun).toBeGreaterThanOrEqual(0)

    // The contract: create → onRunStart → startTestRun.
    expect(idxCreate).toBeLessThan(idxStart)
    expect(idxStart).toBeLessThan(idxRun)
  })

  it('fires onRunTerminal AFTER the orchestrator progress callback completes', async () => {
    // The orchestrator mock invokes its progress callback with a
    // terminal status synchronously so we can observe the order.
    mockStartTestRun.mockImplementationOnce((async (...args: unknown[]) => {
      callLog.push('startTestRun')
      const onProgress = args[2] as (p: unknown) => Promise<void> | void
      // Simulate the orchestrator finishing immediately with a
      // terminal status. The dispatcher's progress callback should
      // then fire onRunTerminal.
      await onProgress({
        runId: 'run-1',
        status: 'failed',
        results: [],
        summary: { passed: 0, failed: 0, skipped: 0, total: 0 },
      })
      return 'run-1'
    }) as (...a: unknown[]) => Promise<string>)

    await dispatchMatchedRules([makeRule()], makeEvent(), 'ws-1')

    const idxRun = callLog.indexOf('startTestRun')
    const idxTerminal = callLog.indexOf('onRunTerminal')
    expect(idxRun).toBeGreaterThanOrEqual(0)
    expect(idxTerminal).toBeGreaterThan(idxRun)
  })
})
