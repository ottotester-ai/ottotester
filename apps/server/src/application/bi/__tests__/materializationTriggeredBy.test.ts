/**
 * Tests that `materializeRunMetrics` denormalizes `triggeredByUserId`
 * onto the `RunMetrics` rollup it writes.
 *
 * The per-user spend recompute rebuilds `byUser` straight from
 * `RunMetrics`, so the triggering user's id MUST land on the rollup —
 * not only on `TestRun`. This pins the write-time half of that contract:
 * the orchestrator passes `triggeredByUserId` in `MaterializationInputs`,
 * and the materializer threads it through to `writeRunMetrics`.
 *
 * Two invariants beyond plain plumbing:
 *   1. The value is a regex-safe id (matches the usage map-key guard
 *      `/^[A-Za-z0-9_-]+$/`) — an email would be silently dropped by that
 *      guard, the exact bug this field exists to prevent.
 *   2. Absence is genuine absence: an automated run (no triggering user)
 *      writes NO `triggeredByUserId` key rather than `undefined`, so the
 *      recompute buckets it under `system`.
 *
 * Mirrors `materializationOrgId.test.ts` — mocks the out-of-process deps
 * and drives a real (empty) `TokenTracker`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const writeRunMetrics = vi.fn(async (_input: Record<string, unknown>) => {})

vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    writeRunMetrics,
    listModelPricing: async () => [],
  }),
}))

vi.mock('@server/db/models/RunExecutionSummary.js', () => ({
  RunExecutionSummary: {
    findOne: () => ({
      lean: () => ({
        exec: async () => null,
      }),
    }),
  },
}))

// The materializer reads the run doc's `semanticDedup`; mock it to null.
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

/** The usage map-key guard S4 keys `byUser` on. A captured id must pass
 * it; an email (with `@`/`.`) would not. */
const MAP_KEY_GUARD = /^[A-Za-z0-9_-]+$/

beforeEach(() => {
  writeRunMetrics.mockClear()
})

describe('materializeRunMetrics — triggeredByUserId', () => {
  it('threads a regex-safe triggeredByUserId into the written RunMetrics doc', async () => {
    // A representative Better Auth user id — alphanumeric, no `@`/`.`.
    const userId = 'aB3xY7_kL9-Qz'
    await materializeRunMetrics({
      runId: 'run-1',
      workspaceId: 'ws-1',
      orgId: 'org-42',
      triggeredByUserId: userId,
      startedAt: new Date(0),
      completedAt: new Date(1_000),
      tokenTracker: new TokenTracker(),
      log: () => {},
    })

    expect(writeRunMetrics).toHaveBeenCalledTimes(1)
    const written = writeRunMetrics.mock.calls[0]![0]
    expect(written.triggeredByUserId).toBe(userId)
    // The whole point of the slice: the captured value survives the
    // map-key guard that would silently drop an email.
    expect(written.triggeredByUserId as string).toMatch(MAP_KEY_GUARD)
  })

  it('omits triggeredByUserId entirely for an automated run (no user)', async () => {
    await materializeRunMetrics({
      runId: 'run-2',
      workspaceId: 'ws-1',
      orgId: 'org-42',
      // No triggeredByUserId — a scheduler / CI / pipeline run.
      startedAt: new Date(0),
      completedAt: new Date(1_000),
      tokenTracker: new TokenTracker(),
      log: () => {},
    })

    const written = writeRunMetrics.mock.calls[0]![0]
    // Genuine absence — NOT `triggeredByUserId: undefined`. S4 maps an
    // absent key to the reserved `system` bucket.
    expect('triggeredByUserId' in written).toBe(false)
  })
})
