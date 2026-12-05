/**
 * Tests that `materializeRunMetrics` records how many scripts a run
 * generated.
 *
 * Why this matters: the Model Leaderboard divides an agent's cost by a
 * per-run denominator. The only one available was `testCaseCount`, which
 * counts tests that RAN — zero for any generate-only run — so those runs
 * reported no cost at all while their quality scores displayed normally.
 *
 * The load-bearing test is the last one. The count is PASSED IN rather
 * than re-read from `TestRun.generatedCount`, because the orchestrator
 * stamps that field fire-and-forget and the materializer runs later: a
 * read here could observe a value that has not landed and silently record
 * zero, reintroducing the bug intermittently. The `TestRun` mock below
 * returns null, so a regression to re-reading fails loudly.
 *
 * Mocks mirror `materializationOrgId.test.ts` — the same three
 * out-of-process deps, driven by a real (empty) TokenTracker.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    writeRunMetrics,
    listModelPricing: async () => [],
  }),
}))

// A generate-only run never starts Playwright, so there is no execution
// summary — `null` here IS the scenario under test, not a convenience.
vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({ lean: () => ({ exec: async () => null }) }),
  },
}))

// Returns null deliberately: nothing about the script count may depend on
// reading the run document. See the file header.
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: {
    findById: () => ({ select: () => ({ lean: () => ({ exec: async () => null }) }) }),
  },
}))

vi.mock('@server/application/agents/auditor/scoresService.js', () => ({
  fetchScoresForRun: async () => ({
    summary: { testCount: 0, tqi: 0, perDimension: {} },
  }),
}))

const { materializeRunMetrics } = await import('../materialization.js')
const { TokenTracker } = await import('@server/application/agents/tokenTracker.js')

const base = {
  workspaceId: 'ws-1',
  orgId: 'org-1',
  startedAt: new Date(0),
  completedAt: new Date(1_000),
  log: () => {},
}

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe('materializeRunMetrics — testScriptCount', () => {
  it('records the scripts a generate-only run produced, with executions left at zero', async () => {
    await materializeRunMetrics({
      ...base,
      runId: 'run-1',
      generatedCount: 3,
      tokenTracker: new TokenTracker(),
    })

    const written = writeRunMetrics.mock.calls[0]![0]
    expect(written.testScriptCount).toBe(3)
    // No Playwright run, so the execution count is legitimately zero —
    // the two fields answer different questions and must not be conflated.
    expect(written.testCaseCount).toBe(0)
  })

  it('records zero for a run that generated nothing', async () => {
    // A plan-only or execute-only run. Zero is correct here, not a gap:
    // the cost denominator falls back to the execution count.
    await materializeRunMetrics({
      ...base,
      runId: 'run-2',
      generatedCount: 0,
      tokenTracker: new TokenTracker(),
    })

    expect(writeRunMetrics.mock.calls[0]![0].testScriptCount).toBe(0)
  })

  it('defaults to zero when a caller predating the field omits it', async () => {
    await materializeRunMetrics({
      ...base,
      runId: 'run-3',
      tokenTracker: new TokenTracker(),
    })

    expect(writeRunMetrics.mock.calls[0]![0].testScriptCount).toBe(0)
  })

  it('takes the count from its input, never from the run document', async () => {
    // The regression guard for the race: `TestRun.findById` is mocked to
    // resolve null, mimicking a `generatedCount` stamp that has not landed
    // yet. The written value must still be the one the caller passed.
    await materializeRunMetrics({
      ...base,
      runId: 'run-4',
      generatedCount: 7,
      tokenTracker: new TokenTracker(),
    })

    expect(writeRunMetrics.mock.calls[0]![0].testScriptCount).toBe(7)
  })
})
