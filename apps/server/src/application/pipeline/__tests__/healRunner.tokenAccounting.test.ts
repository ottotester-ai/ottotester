/**
 * The healer's LLM spend reaches the run rollup.
 *
 * THE regression test that would have caught the bug (and the class of bug
 * the earlier composition proofs structurally couldn't see). It drives
 * the REAL `runHealLoop` with the run's shared `TokenTracker`, has the
 * (mocked) healer record under `'healer'` into whatever tracker it's handed,
 * then runs the REAL `materializeRunMetrics` and asserts `byAgent['healer']`
 * + `byModel[<model>]` are populated. If `runHealLoop` regresses to a
 * throwaway tracker, the run tracker stays empty and (b)/(c) fail — the
 * exact gap that let the healer's tokens vanish from per-run Analytics.
 *
 * The healer is mocked to record spend but claim NO fix (returns empty
 * attempts) — that breaks the heal loop immediately after the healer call,
 * so no verify / checkpoint mocks are needed, AND it proves the accounting
 * is about SPEND, not success: a healer that ran and gave up still costs.
 *
 * Mock surface mirrors `materializationOrgId.test.ts` for the rollup deps,
 * plus three `runHealLoop` deps; the heavy playwright import is stubbed so
 * the module loads without the browser/MCP transitive chain.
 */
import { noRunUser } from '../../../infrastructure/playwright/__tests__/_runUser.js'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AgentContext } from '@server/application/agents/types.js'

const NORMALIZED_USAGE = {
  promptTokens: 4000, completionTokens: 600, totalTokens: 4600,
  inputTokens: 4000, outputTokens: 600,
  cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
}
const HEALER_MODEL = 'anthropic:claude-sonnet-4-6'

const hoisted = vi.hoisted(() => ({
  runMcpHealer: vi.fn(),
  parseFailuresFromResultsJson: vi.fn(),
  resolveTestCaseId: vi.fn(),
  writeRunMetrics: vi.fn(async (_doc: Record<string, unknown>) => {}),
}))

// --- runHealLoop deps ---
vi.mock('@server/application/agents/healer.js', () => ({
  runMcpHealer: hoisted.runMcpHealer,
}))
vi.mock('../resultParser.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../resultParser.js')>()),
  parseFailuresFromResultsJson: hoisted.parseFailuresFromResultsJson,
  resolveTestCaseId: hoisted.resolveTestCaseId,
}))
// Stub the heavy playwright import (not exercised on the decline path) so
// the module loads without the browser/MCP transitive chain.
vi.mock('@server/infrastructure/playwright/index.js', () => ({
  runPlaywright: vi.fn(),
  loadFailureGrounding: vi.fn(),
}))

// --- materializeRunMetrics deps (mirror materializationOrgId.test.ts) ---
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    writeRunMetrics: hoisted.writeRunMetrics,
    // A real rate for the healer's model, so the real pricing gives its
    // tokens a non-zero cost and the test can assert they count toward
    // the run's cost.
    listModelPricing: async () => [
      { namePattern: 'anthropic:claude-sonnet-4-6', provider: null, inputCentsPer1M: 300, outputCentsPer1M: 1500 },
    ],
  }),
}))
vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({ lean: () => ({ exec: async () => null }) }),
  },
}))
// The materializer reads the run doc's `semanticDedup`; stub to null so
// this unit test (no live Mongo) doesn't buffer/hang on the query.
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }),
  },
}))
vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({ summary: { testCount: 0, tqi: 0, perDimension: {} } }),
}))

const { runHealLoop } = await import('../healRunner.js')
const { materializeRunMetrics } = await import('@server/application/bi/materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

let capturedHealCtx: AgentContext | undefined

beforeEach(() => {
  Object.values(hoisted).forEach((m) => m.mockReset())
  capturedHealCtx = undefined
  hoisted.writeRunMetrics.mockImplementation(async () => {})
  // One failing test on disk; no resolvable test-case id (so the loop skips
  // TestCase + plan lookups entirely — see lookupFailureTestCases/loadHealPlan).
  hoisted.parseFailuresFromResultsJson.mockReturnValue([
    { testName: 'failing test', file: 'test.spec.ts', error: 'boom' },
  ])
  hoisted.resolveTestCaseId.mockResolvedValue(null)
  // The healer records its spend into the tracker it's HANDED, then declines
  // (empty attempts) → the heal loop breaks right after, no verify needed.
  hoisted.runMcpHealer.mockImplementation(async (healCtx: AgentContext) => {
    capturedHealCtx = healCtx
    healCtx.tokenTracker.recordCall(1, NORMALIZED_USAGE, { agent: 'healer', model: HEALER_MODEL })
    return { attempts: [], executionRecord: undefined }
  })
})

function buildHealLoopCtx(
  tokenTracker: InstanceType<typeof TokenTracker>,
  request: Record<string, unknown> = {},
): Parameters<typeof runHealLoop>[0] {
  return {
    runId: 'run-1',
    runDir: '/tmp/run-1',
    runUser: noRunUser,
    request: request as never,
    browserConfig: {} as never,
    progress: { results: [{ name: 'failing test', status: 'failed' }] } as never,
    scriptCount: 1,
    configFile: 'playwright.config.ts',
    workspaceId: 'ws-1',
    orgId: 'org-1',
    variantId: 'var-1',
    tokenTracker,
    checkpoint: { checkpoint: vi.fn(async () => {}) } as never,
    replayScriptIdByName: new Map(),
    testNameToId: new Map(),
    isCancelled: () => false,
    onProgress: () => {},
    log: () => {},
    hintTracker: { recordFailure: vi.fn() } as never,
  }
}

describe('healer spend reaches the run rollup', () => {
  it('hands the healer the RUN tracker, and its spend materializes into byAgent[healer] + byModel', async () => {
    const runTracker = new TokenTracker()
    await runHealLoop(buildHealLoopCtx(runTracker))

    // (a) Wiring: the healer's AgentContext carries the RUN tracker, not a
    //     throwaway. This is the exact invariant the fix restored.
    expect(capturedHealCtx?.tokenTracker).toBe(runTracker)

    // (b) The run tracker actually received the healer's spend, under the
    //     short canonical agent name the rollup joins on.
    expect(runTracker.getCalls().some((c) => c.tool === 'healer')).toBe(true)
    expect(runTracker.getByModel()[HEALER_MODEL]).toBeDefined()

    // (c) End-to-end through the REAL materializer: the healer shows up in
    //     the rollup the per-run Analytics drill-down reads.
    await materializeRunMetrics({
      runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-1',
      startedAt: new Date(0), completedAt: new Date(1_000),
      tokenTracker: runTracker, log: () => {},
    })
    expect(hoisted.writeRunMetrics).toHaveBeenCalledTimes(1)
    const written = hoisted.writeRunMetrics.mock.calls[0]![0] as {
      byAgent: Record<string, { promptTokens: number; costCents: number }>
      byModel: Record<string, { promptTokens: number }>
    }
    expect(written.byAgent['healer']).toBeDefined()
    expect(written.byAgent['healer'].promptTokens).toBe(NORMALIZED_USAGE.promptTokens)
    expect(written.byAgent['healer'].costCents).toBeGreaterThan(0) // tokens counted in run cost
    expect(written.byModel[HEALER_MODEL]).toBeDefined()
    expect(written.byModel[HEALER_MODEL].promptTokens).toBe(NORMALIZED_USAGE.promptTokens)
  })

  // The inverse proof, and the heal side of the rule "an exhausted
  // org's replay leaves agentCostCents UNCHANGED". Admission sets
  // `request.healOnFailure = false` for an exhausted org's replay (the
  // clean lever for both heal gates). This drives the REAL `runHealLoop`
  // with that request AND a failing test present, and proves the healer
  // never runs — so no heal spend enters the run tracker and nothing
  // materializes into the rollup.
  it('never calls the healer and adds zero heal spend when healOnFailure is false', async () => {
    const runTracker = new TokenTracker()
    const result = await runHealLoop(buildHealLoopCtx(runTracker, { healOnFailure: false }))

    // The heal gate short-circuits BEFORE the healer — the mocked healer,
    // which would have recorded spend, was never invoked.
    expect(hoisted.runMcpHealer).not.toHaveBeenCalled()
    expect(result.verifiedHeals).toEqual([])

    // Zero billable spend reached the run tracker (the AC7 invariant,
    // heal side): no healer calls, so the rollup carries no healer cost.
    expect(runTracker.getCalls()).toHaveLength(0)

    await materializeRunMetrics({
      runId: 'run-1', workspaceId: 'ws-1', orgId: 'org-1',
      startedAt: new Date(0), completedAt: new Date(1_000),
      tokenTracker: runTracker, log: () => {},
    })
    const written = hoisted.writeRunMetrics.mock.calls[0]![0] as {
      byAgent: Record<string, unknown>
    }
    expect(written.byAgent['healer']).toBeUndefined()
  })
})
