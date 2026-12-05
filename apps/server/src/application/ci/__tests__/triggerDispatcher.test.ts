/**
 * triggerDispatcher — unit tests for the MatchableEvent-based dispatcher.
 *
 * Covers:
 *   - No-match case: dispatchMatchedRules([]) → no runs fired
 *   - Single match: one rule → one run pre-created + orchestrator called
 *   - Multi-match: two rules → two runs
 *   - Dedupe: same (templateId, sha) within window → dispatched once
 *   - buildMetadata populated correctly from MatchableEvent
 *   - Admission error → skip rule, log, continue
 *   - TriggerInputError (orphaned template) → skip rule, log, continue
 *
 * We mock the entire dependency graph so no Mongo connection or real
 * orchestrator is needed. The mocks are injected via vi.mock with
 * vi.importActual passthrough for types/constants.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AnyTriggerRule } from '@server/domain/triggerRules/triggerRuleRepository.js'
import type { MatchableEvent } from '@server/application/ci/triggerDispatcher.js'

// ── Mock the dependencies ──────────────────────────────────────

const mockBuildRunRequest = vi.fn()
const mockAdmitRun = vi.fn()
const mockRunRepoCreate = vi.fn()
const mockUpdateRunStatus = vi.fn()
const mockStartTestRun = vi.fn()
const mockDedupeAndWarn = vi.fn((results: unknown[], _onDuplicate?: (names: string[]) => void) => results)
const mockSummarizeResults = vi.fn((results: unknown, summary: unknown) => summary)
const mockOnRunTerminal = vi.fn()
const mockOnRunStart = vi.fn()

vi.mock('@server/application/runs/buildRunRequest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/buildRunRequest.js')>()
  return {
    ...actual,
    buildRunRequest: (...a: unknown[]) => mockBuildRunRequest(...a),
  }
})

vi.mock('@server/application/runs/admissionGate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/runs/admissionGate.js')>()
  return {
    ...actual,
    admitRun: (...a: unknown[]) => mockAdmitRun(...a),
  }
})

vi.mock('@server/domain/testRuns/runRepository.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/domain/testRuns/runRepository.js')>()
  return {
    ...actual,
    create: (...a: unknown[]) => mockRunRepoCreate(...a),
    updateRunStatus: (...a: unknown[]) => mockUpdateRunStatus(...a),
  }
})

vi.mock('@server/application/pipeline/orchestrator.js', () => ({
  startTestRun: (...a: unknown[]) => mockStartTestRun(...a),
}))

vi.mock('@server/application/pipeline/resultDedup.js', () => ({
  dedupeAndWarn: (results: unknown[], onDuplicate?: (names: string[]) => void) =>
    mockDedupeAndWarn(results, onDuplicate),
  summarizeResults: (results: unknown, summary?: unknown) => mockSummarizeResults(results, summary),
}))

vi.mock('@server/application/ci/triggerHook.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@server/application/ci/triggerHook.js')>()
  return {
    ...actual,
    onRunTerminal: (...a: unknown[]) => mockOnRunTerminal(...a),
    onRunStart: (...a: unknown[]) => mockOnRunStart(...a),
  }
})

// Import AFTER mocks
const { dispatchMatchedRules, _clearDedupeCacheForTests } =
  await import('@server/application/ci/triggerDispatcher.js')

// ── Helpers ────────────────────────────────────────────────────

function makeRule(overrides: Partial<AnyTriggerRule> = {}): AnyTriggerRule {
  return {
    _id: 'rule-1',
    provider: 'github',
    workspaceId: 'ws-1',
    integrationId: 'int-1',
    repoIdentifier: 'acme/checkout',
    templateId: 'tpl-replay',
    eventType: 'deployment_status',
    isDefault: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as AnyTriggerRule
}

function makeEvent(overrides: Partial<MatchableEvent> = {}): MatchableEvent {
  return {
    provider: 'github',
    repoIdentifier: 'acme/checkout',
    branch: 'main',
    sha: 'abc1234567890',
    environment: 'Preview',
    environmentUrl: 'https://acme-checkout-pr42.preview.acme.com',
    ...overrides,
  }
}

function makeBuiltRunRequest(overrides: Record<string, unknown> = {}) {
  return {
    request: { id: 'run-1', phases: ['execute'] },
    browserConfig: { type: 'chromium', headless: true, timeout: 10000 },
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    template: {
      _id: 'tpl-replay',
      kind: 'replay',
      variantId: 'var-1',
      suiteId: '__all__',
    },
    ...overrides,
  }
}

// ── Tests ──────────────────────────────────────────────────────

beforeEach(() => {
  _clearDedupeCacheForTests()
  mockBuildRunRequest.mockReset()
  mockAdmitRun.mockReset()
  mockRunRepoCreate.mockReset()
  mockUpdateRunStatus.mockReset()
  mockStartTestRun.mockReset()
  mockOnRunTerminal.mockReset()
  mockOnRunStart.mockReset()
  // Default happy-path stubs
  mockBuildRunRequest.mockResolvedValue(makeBuiltRunRequest())
  mockAdmitRun.mockResolvedValue(undefined)
  mockRunRepoCreate.mockResolvedValue({})
  mockStartTestRun.mockResolvedValue('run-1')
  mockOnRunTerminal.mockResolvedValue(undefined)
  mockOnRunStart.mockResolvedValue(undefined)
})

describe('dispatchMatchedRules — no-match case', () => {
  it('dispatches nothing when rules array is empty', async () => {
    await dispatchMatchedRules([], makeEvent(), 'ws-1')
    expect(mockBuildRunRequest).not.toHaveBeenCalled()
    expect(mockRunRepoCreate).not.toHaveBeenCalled()
  })
})

describe('dispatchMatchedRules — single match', () => {
  it('pre-creates a run and calls startTestRun for one matched rule', async () => {
    const rule = makeRule()
    await dispatchMatchedRules([rule], makeEvent(), 'ws-1')

    expect(mockBuildRunRequest).toHaveBeenCalledOnce()
    expect(mockAdmitRun).toHaveBeenCalledOnce()
    expect(mockRunRepoCreate).toHaveBeenCalledOnce()
    expect(mockStartTestRun).toHaveBeenCalledOnce()
  })

  it("hands the reporters an absolute run link from FRONTEND_URL, never APP_BASE_URL", async () => {
    const saved = { FRONTEND_URL: process.env.FRONTEND_URL, APP_BASE_URL: process.env.APP_BASE_URL }
    process.env.FRONTEND_URL = 'https://app.example.test'
    process.env.APP_BASE_URL = 'https://old.example.test'
    try {
      await dispatchMatchedRules([makeRule()], makeEvent(), 'ws-1')
      const [payload] = mockOnRunStart.mock.calls[0] as [{ runUrl: string }]
      expect(payload.runUrl).toMatch(/^https:\/\/app\.example\.test\/workspaces\/ws-1\/variants\/var-1\/runs\/[^/]+$/)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('populates buildMetadata from MatchableEvent fields', async () => {
    const rule = makeRule()
    const event = makeEvent({
      sha: 'deadbeef1234',
      environment: 'Production',
      environmentUrl: 'https://acme.com',
    })
    await dispatchMatchedRules([rule], event, 'ws-1')

    const [, input] = mockBuildRunRequest.mock.calls[0] as [string, { buildMetadata: Record<string, unknown> }]
    expect(input.buildMetadata?.provider).toBe('github')
    expect(input.buildMetadata?.sha).toBe('deadbeef1234')
    expect(input.buildMetadata?.branch).toBe('main')
    expect(input.buildMetadata?.repoIdentifier).toBe('acme/checkout')
    // Check Run reporter aliases — same SHA + repo under
    // commitSha + repo so the reporter can read either key.
    expect(input.buildMetadata?.commitSha).toBe('deadbeef1234')
    expect(input.buildMetadata?.repo).toBe('acme/checkout')
    // Deployment-status threading
    expect(input.buildMetadata?.environment).toBe('Production')
    expect(input.buildMetadata?.environmentUrl).toBe('https://acme.com')
    expect(input.buildMetadata?.triggeredByRuleId).toBe('rule-1')
  })

  it('overrides targetUrl via TriggerInput.targetUrlOverride', async () => {
    const rule = makeRule()
    const event = makeEvent({
      environmentUrl: 'https://acme-pr42.preview.acme.com',
    })
    await dispatchMatchedRules([rule], event, 'ws-1')

    // The dispatcher threads `environmentUrl` into buildRunRequest's
    // `targetUrlOverride` so the resolved TestRunRequest hits the deploy
    // URL — not the variant's static URL.
    const [, input] = mockBuildRunRequest.mock.calls[0] as [string, { targetUrlOverride?: string }]
    expect(input.targetUrlOverride).toBe('https://acme-pr42.preview.acme.com')
  })

  it('omits buildMetadata.environment/environmentUrl when event lacks them', async () => {
    const rule = makeRule()
    const event: MatchableEvent = {
      provider: 'github',
      repoIdentifier: 'acme/checkout',
      branch: 'main',
      sha: 'abc1234567890',
      // No environment / environmentUrl
    }
    await dispatchMatchedRules([rule], event, 'ws-1')

    const [, input] = mockBuildRunRequest.mock.calls[0] as [string, { buildMetadata: Record<string, unknown>; targetUrlOverride?: string }]
    expect(input.buildMetadata?.environment).toBeUndefined()
    expect(input.buildMetadata?.environmentUrl).toBeUndefined()
    expect(input.targetUrlOverride).toBeUndefined()
  })
})

describe('dispatchMatchedRules — multi-match', () => {
  it('fires one run per matched rule', async () => {
    const rules = [
      makeRule({ _id: 'rule-a', templateId: 'tpl-1' }),
      makeRule({ _id: 'rule-b', templateId: 'tpl-2' }),
    ]
    // Different templateIds → different dedupe keys
    mockBuildRunRequest
      .mockResolvedValueOnce(makeBuiltRunRequest({ template: { _id: 'tpl-1', kind: 'replay', variantId: 'v-1' } }))
      .mockResolvedValueOnce(makeBuiltRunRequest({ template: { _id: 'tpl-2', kind: 'replay', variantId: 'v-2' } }))

    await dispatchMatchedRules(rules, makeEvent({ sha: 'sha-multi' }), 'ws-1')

    expect(mockBuildRunRequest).toHaveBeenCalledTimes(2)
    expect(mockRunRepoCreate).toHaveBeenCalledTimes(2)
    expect(mockStartTestRun).toHaveBeenCalledTimes(2)
  })
})

describe('dispatchMatchedRules — dedupe', () => {
  it('dispatches at most once per (templateId, sha) within the window', async () => {
    const rule = makeRule()
    const event = makeEvent({ sha: 'fixed-sha' })

    await dispatchMatchedRules([rule], event, 'ws-1')
    await dispatchMatchedRules([rule], event, 'ws-1')

    // Only one run pre-created — second call was deduped
    expect(mockRunRepoCreate).toHaveBeenCalledOnce()
  })

  it('does NOT dedupe when sha differs', async () => {
    const rule = makeRule()

    await dispatchMatchedRules([rule], makeEvent({ sha: 'sha-a' }), 'ws-1')
    await dispatchMatchedRules([rule], makeEvent({ sha: 'sha-b' }), 'ws-1')

    expect(mockRunRepoCreate).toHaveBeenCalledTimes(2)
  })

  it('does NOT dedupe when templateId differs', async () => {
    const rules = [makeRule({ templateId: 'tpl-a' }), makeRule({ _id: 'rule-2', templateId: 'tpl-b' })]

    mockBuildRunRequest.mockResolvedValue(makeBuiltRunRequest())
    await dispatchMatchedRules(rules, makeEvent({ sha: 'same-sha' }), 'ws-1')

    expect(mockRunRepoCreate).toHaveBeenCalledTimes(2)
  })
})

describe('dispatchMatchedRules — error handling', () => {
  it('skips rule when TriggerInputError (orphaned template) — does not throw', async () => {
    const { TriggerInputError } = await import('@server/application/runs/buildRunRequest.js')
    mockBuildRunRequest.mockRejectedValue(new TriggerInputError('orphaned', 410))

    const rule = makeRule()
    await expect(dispatchMatchedRules([rule], makeEvent(), 'ws-1')).resolves.toBeUndefined()
    expect(mockRunRepoCreate).not.toHaveBeenCalled()
  })

  it('skips rule when admitRun throws PlanError — does not throw', async () => {
    const { PlanError } = await import('@server/application/runs/admissionGate.js')
    mockAdmitRun.mockRejectedValue(new PlanError({ message: 'capacity', status: 429, code: 'concurrency_exceeded' }))

    const rule = makeRule()
    await expect(dispatchMatchedRules([rule], makeEvent({ sha: 'admit-test' }), 'ws-1')).resolves.toBeUndefined()
    expect(mockRunRepoCreate).not.toHaveBeenCalled()
  })

  it('continues to next rule when one rule errors', async () => {
    const rules = [
      makeRule({ _id: 'rule-bad', templateId: 'tpl-bad' }),
      makeRule({ _id: 'rule-good', templateId: 'tpl-good' }),
    ]
    mockBuildRunRequest
      .mockRejectedValueOnce(new Error('unexpected error'))
      .mockResolvedValueOnce(makeBuiltRunRequest({ template: { _id: 'tpl-good', kind: 'replay', variantId: 'v' } }))

    await dispatchMatchedRules(rules, makeEvent({ sha: 'err-test' }), 'ws-1')

    // Second rule still dispatches
    expect(mockRunRepoCreate).toHaveBeenCalledOnce()
  })
})
