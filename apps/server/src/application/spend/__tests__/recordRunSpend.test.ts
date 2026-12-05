/**
 * Tests for `recordRunSpend` — the
 * run-finalize hook that rolls a run's spend + run count into the
 * org's `OrgUsage` counter.
 *
 * Covers the load-bearing correctness requirements:
 *
 *  • Increment correctness — a finalized run produces exactly one
 *    `incrementUsage` call with the right dimensions.
 *  • Idempotency — a run finalized twice increments exactly once
 *    (the second call loses the `usageAccountedAt` claim).
 *  • Counting policy — `runType: 'discovery'` is an authoring run
 *    (consumes the authoring count); `runType: 'replay'` is a replay
 *    (does not); cost accrues on both.
 *  • Cost reuse — the run's cost is read from the `RunMetrics`
 *    rollup, not recomputed; `TestRun.costCents` is the fallback
 *    when the rollup is missing.
 *  • Period bucketing — the `YYYY-MM` period is taken from
 *    `RunMetrics.completedAt`, the same field the recompute repair
 *    action buckets by, so the live cache and a recompute can never
 *    disagree on which period a run lands in.
 *
 * The three seams — `runRepo` (the atomic claim), `orgUsageRepo`
 * (the `$inc`), and the metrics repository (the cost source) — are
 * mocked. The atomic claim's wire behavior is covered separately in
 * `runRepository`'s test; here the claim is a boolean the test
 * controls, so the accounting logic's branching is the thing under
 * test.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// ── Seam mocks ─────────────────────────────────────────────────────────

const runRepoState = vi.hoisted(() => ({
  claimUsageAccounting: vi.fn(),
}))
vi.mock('@server/domain/testRuns/runRepository.js', () => ({
  claimUsageAccounting: runRepoState.claimUsageAccounting,
}))

const orgUsageState = vi.hoisted(() => ({
  incrementUsage: vi.fn().mockResolvedValue(undefined),
}))
// Spread the REAL module and override only the DB-touching `incrementUsage`
// so `resolveByUserKey` runs its real coercion logic.
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return { ...actual, incrementUsage: orgUsageState.incrementUsage }
})

const metricsState = vi.hoisted(() => ({
  findRunMetricsByRunId: vi.fn(),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    findRunMetricsByRunId: metricsState.findRunMetricsByRunId,
  }),
}))

// Pure measuring: the credit-allowance snapshot and the approaching-limit
// notification that this module used to feed were billing, and billing was
// deleted. This module now just counts spend.

import { recordRunSpend } from '../recordRunSpend.js'

beforeEach(() => {
  runRepoState.claimUsageAccounting.mockReset()
  orgUsageState.incrementUsage.mockClear()
  metricsState.findRunMetricsByRunId.mockReset()
})

/** Default happy-path inputs — a discovery run completing in May. */
function inputs(overrides: Partial<Parameters<typeof recordRunSpend>[0]> = {}) {
  return {
    runId: 'run-1',
    orgId: 'org-1',
    runType: 'discovery' as const,
    completedAt: new Date('2026-05-22T12:00:00Z'),
    costCentsFallback: 0,
    log: () => {},
    ...overrides,
  }
}

/** Default `RunMetrics` rollup — May 2026, zero cost. `completedAt`
 * is the authoritative timestamp `recordRunSpend` buckets the period
 * by; `totalCostCents` is the authoritative cost. */
function rollup(
  overrides: {
    totalCostCents?: number
    completedAt?: Date
    triggeredByUserId?: string
  } = {},
) {
  return {
    totalCostCents: 0,
    completedAt: new Date('2026-05-22T12:00:00Z'),
    ...overrides,
  }
}

describe('recordRunSpend — increment correctness', () => {
  it('increments the (orgId, period) usage doc exactly once for a finalized run', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 314 }))

    const result = await recordRunSpend(inputs())

    expect(result.accounted).toBe(true)
    expect(result.period).toBe('2026-05')
    expect(orgUsageState.incrementUsage).toHaveBeenCalledTimes(1)
    const [orgId, period, inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(orgId).toBe('org-1')
    expect(period).toBe('2026-05')
    expect(inc).toEqual({
      agentCostCents: 314,
      runCount: 1,
      authoringRunCount: 1,
      replayCount: 0,
      // No triggering user on the default rollup → the run's whole spend
      // accrues under the reserved `system` bucket.
      byUser: { system: { costCents: 314 } },
    })
  })

  it('claims the usage marker BEFORE incrementing (ordering)', async () => {
    const order: string[] = []
    runRepoState.claimUsageAccounting.mockImplementation(async () => {
      order.push('claim')
      return true
    })
    orgUsageState.incrementUsage.mockImplementation(async () => {
      order.push('increment')
    })
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup())

    await recordRunSpend(inputs())

    expect(order).toEqual(['claim', 'increment'])
  })
})

describe('recordRunSpend — idempotency', () => {
  it('a run finalized twice increments exactly once', async () => {
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 100 }))
    // First finalize: wins the claim.
    runRepoState.claimUsageAccounting.mockResolvedValueOnce(true)
    // Second finalize (retry / resume): loses the claim — the marker
    // is already set.
    runRepoState.claimUsageAccounting.mockResolvedValueOnce(false)

    const first = await recordRunSpend(inputs())
    const second = await recordRunSpend(inputs())

    expect(first.accounted).toBe(true)
    expect(second.accounted).toBe(false)
    // Exactly one increment despite two finalizations.
    expect(orgUsageState.incrementUsage).toHaveBeenCalledTimes(1)
  })

  it('does not read cost or increment when the claim is lost', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(false)

    const result = await recordRunSpend(inputs())

    expect(result.accounted).toBe(false)
    expect(result.agentCostCents).toBe(0)
    // The cost read is skipped entirely on a lost claim — no wasted
    // RunMetrics query, no increment.
    expect(metricsState.findRunMetricsByRunId).not.toHaveBeenCalled()
    expect(orgUsageState.incrementUsage).not.toHaveBeenCalled()
  })
})

describe('recordRunSpend — counting policy', () => {
  it('a discovery run is an authoring run — consumes authoringRunCount', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 50 }))

    await recordRunSpend(inputs({ runType: 'discovery' }))

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.authoringRunCount).toBe(1)
    expect(inc.replayCount).toBe(0)
    expect(inc.runCount).toBe(1)
  })

  it('a replay run does NOT consume authoringRunCount', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 50 }))

    await recordRunSpend(inputs({ runType: 'replay' }))

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.authoringRunCount).toBe(0)
    expect(inc.replayCount).toBe(1)
    expect(inc.runCount).toBe(1)
  })

  it('cost accrues regardless of run type', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 777 }))

    await recordRunSpend(inputs({ runType: 'replay' }))

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.agentCostCents).toBe(777)
  })

  it('cost accrues even for a zero-cost run (run count still moves)', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 0 }))

    await recordRunSpend(inputs())

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.agentCostCents).toBe(0)
    expect(inc.runCount).toBe(1)
  })
})

describe('recordRunSpend — cost source', () => {
  it('reads cost from the RunMetrics rollup, not recomputed', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    // The rollup says 500; the fallback says 999. The rollup wins —
    // RunMetrics is the authoritative source.
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 500 }))

    const result = await recordRunSpend(inputs({ costCentsFallback: 999 }))

    expect(result.agentCostCents).toBe(500)
    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.agentCostCents).toBe(500)
  })

  it('falls back to TestRun.costCents when the RunMetrics rollup is absent', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(null)

    const result = await recordRunSpend(inputs({ costCentsFallback: 888 }))

    expect(result.agentCostCents).toBe(888)
    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.agentCostCents).toBe(888)
  })

  it('falls back to TestRun.costCents when the RunMetrics read throws', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockRejectedValue(new Error('BI down'))

    const result = await recordRunSpend(inputs({ costCentsFallback: 444 }))

    // A failed cost read must not lose the run — it falls back and
    // still increments (the run already accrued spend).
    expect(result.accounted).toBe(true)
    expect(result.agentCostCents).toBe(444)
  })
})

describe('recordRunSpend — period bucketing', () => {
  it('buckets the period by RunMetrics.completedAt, not the orchestrator-passed completedAt', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    // The RunMetrics rollup — the source of truth — completed in May.
    metricsState.findRunMetricsByRunId.mockResolvedValue(
      rollup({ totalCostCents: 10, completedAt: new Date('2026-05-20T12:00:00Z') }),
    )

    // The orchestrator stamps its own `completedAt` for the accounting
    // call a moment later — here, in a different month. The period
    // must follow the rollup (May), not this value (June), so a live
    // increment and a recompute-from-RunMetrics never disagree.
    const result = await recordRunSpend(
      inputs({ completedAt: new Date('2026-06-20T12:00:00Z') }),
    )

    expect(result.period).toBe('2026-05')
    const [, period] = orgUsageState.incrementUsage.mock.calls[0]
    expect(period).toBe('2026-05')
  })

  it('falls back to the passed-in completedAt for the period when the rollup is absent', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(null)

    const result = await recordRunSpend(
      inputs({ completedAt: new Date('2026-06-20T12:00:00Z'), costCentsFallback: 5 }),
    )

    // No rollup to read `completedAt` from — the orchestrator's
    // `completedAt` is the documented fallback.
    expect(result.period).toBe('2026-06')
    const [, period] = orgUsageState.incrementUsage.mock.calls[0]
    expect(period).toBe('2026-06')
  })
})

describe('recordRunSpend — per-user attribution', () => {
  it('attributes the run spend to RunMetrics.triggeredByUserId (primary source)', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(
      rollup({ totalCostCents: 500, triggeredByUserId: 'aB3xY7_kL9-Qz' }),
    )

    await recordRunSpend(inputs())

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    // The whole run spend lands under the triggering user's id.
    expect(inc.byUser).toEqual({ 'aB3xY7_kL9-Qz': { costCents: 500 } })
  })

  it('the rollup id wins over the passed-in fallback when the rollup is present', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    // Rollup says user-A; the orchestrator-passed fallback says user-B. The
    // rollup is authoritative (like cost + period), so user-A wins.
    metricsState.findRunMetricsByRunId.mockResolvedValue(
      rollup({ totalCostCents: 200, triggeredByUserId: 'userA' }),
    )

    await recordRunSpend(inputs({ triggeredByUserId: 'userB' }))

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.byUser).toEqual({ userA: { costCents: 200 } })
  })

  it('falls back to the passed-in triggeredByUserId when the rollup is absent (crash path)', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    metricsState.findRunMetricsByRunId.mockResolvedValue(null)

    await recordRunSpend(inputs({ triggeredByUserId: 'userC', costCentsFallback: 88 }))

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    // No rollup to read the id from — the orchestrator's fallback attributes
    // the run, using the fallback cost.
    expect(inc.byUser).toEqual({ userC: { costCents: 88 } })
  })

  it('buckets an automated run (no triggering user) under system (AC5)', async () => {
    runRepoState.claimUsageAccounting.mockResolvedValue(true)
    // Neither the rollup nor the inputs carry a user — a scheduler / CI /
    // pipeline run.
    metricsState.findRunMetricsByRunId.mockResolvedValue(rollup({ totalCostCents: 130 }))

    await recordRunSpend(inputs())

    const [, , inc] = orgUsageState.incrementUsage.mock.calls[0]
    expect(inc.byUser).toEqual({ system: { costCents: 130 } })
  })
})
