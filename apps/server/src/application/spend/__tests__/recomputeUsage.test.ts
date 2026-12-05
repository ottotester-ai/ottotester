/**
 * Tests for `recomputeOrgPeriodUsage` — the
 * superadmin repair action that rebuilds an `(orgId, period)`
 * `OrgUsage` doc from the authoritative `RunMetrics` rollups.
 *
 * Covers:
 *  • the recompute reproduces the counters from `RunMetrics` — the
 *    same numbers `recordRunSpend` would have accumulated;
 *  • the period window is queried correctly (orgId + completedAt
 *    bounds);
 *  • the result overwrites the cached doc via `overwriteUsage`;
 *  • a rollup with no `runType` is counted in `runCount` but not
 *    classified into authoring / replay (a logged degradation).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const metricsState = vi.hoisted(() => ({
  findRunMetrics: vi.fn(),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    findRunMetrics: metricsState.findRunMetrics,
  }),
}))

const orgUsageState = vi.hoisted(() => ({
  overwriteUsage: vi.fn().mockResolvedValue(undefined),
  findByOrgPeriod: vi.fn().mockResolvedValue(null),
}))
// Spread the REAL module and override only the DB-touching functions so
// `resolveByUserKey` runs its real coercion logic during the
// byUser rebuild.
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return {
    ...actual,
    overwriteUsage: orgUsageState.overwriteUsage,
    findByOrgPeriod: orgUsageState.findByOrgPeriod,
  }
})

// The out-of-run spend ledger. Default: no rows for the period
// (an in-run-only recompute), so the out-of-run half is empty and the
// pre-legacy `agentCostCents` numbers the other tests assert are
// unchanged.
const ledgerState = vi.hoisted(() => ({
  sumOutOfRunByPeriod: vi
    .fn()
    .mockResolvedValue({ totalCostCents: 0, bySource: {}, byUser: {}, hasRows: false }),
}))
vi.mock('@server/domain/spend/outOfRunSpendRepository.js', () => ({
  sumOutOfRunByPeriod: ledgerState.sumOutOfRunByPeriod,
}))

import { recomputeOrgPeriodUsage } from '../recomputeUsage.js'

beforeEach(() => {
  metricsState.findRunMetrics.mockReset()
  orgUsageState.overwriteUsage.mockClear()
  orgUsageState.findByOrgPeriod.mockReset()
  orgUsageState.findByOrgPeriod.mockResolvedValue(null)
  ledgerState.sumOutOfRunByPeriod.mockReset()
  ledgerState.sumOutOfRunByPeriod.mockResolvedValue({
    totalCostCents: 0,
    bySource: {},
    byUser: {},
    hasRows: false,
  })
})

describe('recomputeOrgPeriodUsage — aggregation', () => {
  it('reproduces the usage doc from RunMetrics rollups', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 100, runType: 'discovery' },
      { totalCostCents: 250, runType: 'discovery' },
      { totalCostCents: 75, runType: 'replay' },
      { totalCostCents: 0, runType: 'replay' },
    ])

    const result = await recomputeOrgPeriodUsage('org-1', '2026-05')

    expect(result).toEqual({
      orgId: 'org-1',
      period: '2026-05',
      agentCostCents: 425, // 100 + 250 + 75 + 0 (in-run only; no ledger rows)
      runCount: 4,
      authoringRunCount: 2, // two discovery rollups
      replayCount: 2, // two replay rollups
      unclassifiedRuns: 0,
      outOfRunCostCents: 0,
    })
  })

  it('overwrites the cached OrgUsage doc with the recomputed snapshot', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 500, runType: 'discovery' },
    ])

    await recomputeOrgPeriodUsage('org-2', '2026-04')

    expect(orgUsageState.overwriteUsage).toHaveBeenCalledTimes(1)
    const [orgId, period, snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    expect(orgId).toBe('org-2')
    expect(period).toBe('2026-04')
    expect(snapshot).toEqual({
      agentCostCents: 500,
      runCount: 1,
      authoringRunCount: 1,
      replayCount: 0,
      // The single discovery rollup carried no triggeredByUserId → its
      // spend rebuilds under the `system` bucket.
      byUser: { system: { costCents: 500 } },
    })
  })

  it('queries RunMetrics scoped to the org and the period window', async () => {
    metricsState.findRunMetrics.mockResolvedValue([])

    await recomputeOrgPeriodUsage('org-3', '2026-05')

    const filter = metricsState.findRunMetrics.mock.calls[0][0]
    expect(filter.orgId).toBe('org-3')
    // Inclusive lower bound at the period start (UTC).
    expect(filter.completedAfter.toISOString()).toBe('2026-05-01T00:00:00.000Z')
    // Exclusive end expressed as inclusive-upper at end-minus-1ms so a
    // run completing exactly at the next month's midnight is NOT
    // double-counted into two periods.
    expect(filter.completedBefore.toISOString()).toBe('2026-05-31T23:59:59.999Z')
  })

  it('writes an explicit zeroed snapshot for a period with no runs', async () => {
    metricsState.findRunMetrics.mockResolvedValue([])

    const result = await recomputeOrgPeriodUsage('org-4', '2026-03')

    expect(result).toMatchObject({
      agentCostCents: 0,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
    })
    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    expect(snapshot).toEqual({
      agentCostCents: 0,
      runCount: 0,
      authoringRunCount: 0,
      replayCount: 0,
    })
  })

  it('counts a runType-less rollup in runCount but leaves it unclassified', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 100, runType: 'discovery' },
      { totalCostCents: 50 }, // legacy rollup — no runType
      { totalCostCents: 30, runType: 'replay' },
    ])

    const result = await recomputeOrgPeriodUsage('org-5', '2026-05')

    expect(result.runCount).toBe(3)
    expect(result.authoringRunCount).toBe(1)
    expect(result.replayCount).toBe(1)
    // The legacy rollup is counted but cannot be classified.
    expect(result.unclassifiedRuns).toBe(1)
    expect(result.agentCostCents).toBe(180)
  })

  it('tolerates a rollup missing totalCostCents (treats as 0)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { runType: 'discovery' }, // no totalCostCents
      { totalCostCents: 200, runType: 'replay' },
    ])

    const result = await recomputeOrgPeriodUsage('org-6', '2026-05')

    expect(result.agentCostCents).toBe(200)
    expect(result.runCount).toBe(2)
  })
})

describe('recomputeOrgPeriodUsage — out-of-run folding', () => {
  it('folds ledger out-of-run spend into the total and rebuilds bySource', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 300, runType: 'discovery' },
    ])
    // Ledger has out-of-run spend across two sources for the period, all
    // attributed to one user.
    ledgerState.sumOutOfRunByPeriod.mockResolvedValue({
      totalCostCents: 120,
      bySource: { scanner: { costCents: 80 }, proposer: { costCents: 40 } },
      byUser: { 'user-x': { costCents: 120 } },
      hasRows: true,
    })

    const result = await recomputeOrgPeriodUsage('org-1', '2026-05')

    // The combined total = in-run (300) + out-of-run (120).
    expect(result.agentCostCents).toBe(420)
    expect(result.outOfRunCostCents).toBe(120)

    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    expect(snapshot.agentCostCents).toBe(420)
    // bySource is rebuilt from the ledger (whole-field replace).
    expect(snapshot.bySource).toEqual({
      scanner: { costCents: 80 },
      proposer: { costCents: 40 },
    })
    // byUser merges the in-run rebuild (the unattributed 300 → system) with
    // the ledger's per-user out-of-run spend (120 → user-x).
    expect(snapshot.byUser).toEqual({
      system: { costCents: 300 },
      'user-x': { costCents: 120 },
    })
    // The pre-ledger fallback path must NOT be consulted when the ledger
    // has rows.
    expect(orgUsageState.findByOrgPeriod).not.toHaveBeenCalled()
  })

  it('preserves existing bySource for a pre-ledger period (no ledger rows)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 200, runType: 'replay' },
    ])
    // No ledger rows — historical period accrued before the ledger.
    ledgerState.sumOutOfRunByPeriod.mockResolvedValue({
      totalCostCents: 0,
      bySource: {},
      byUser: {},
      hasRows: false,
    })
    // The cached doc still carries the out-of-run breakdown.
    orgUsageState.findByOrgPeriod.mockResolvedValue({
      bySource: { scanner: { costCents: 90 } },
    })

    const result = await recomputeOrgPeriodUsage('org-9', '2026-01')

    // In-run (200) + preserved out-of-run (90) — the historical total is
    // NOT regressed.
    expect(result.agentCostCents).toBe(290)
    expect(result.outOfRunCostCents).toBe(90)
    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    expect(snapshot.agentCostCents).toBe(290)
    // The existing breakdown is preserved untouched.
    expect(snapshot.bySource).toEqual({ scanner: { costCents: 90 } })
    // byUser is a PURE rebuild with NO pre-ledger preserve case: the
    // pre-ledger out-of-run 90 has no userId to rebuild from, so it does
    // NOT appear in byUser — only the in-run 200 (unattributed → system).
    // This keeps the AC7 invariant exact (byUser == RunMetrics-by-user +
    // OutOfRunSpend-by-user, and the ledger has no rows here).
    expect(snapshot.byUser).toEqual({ system: { costCents: 200 } })
  })

  it('leaves bySource untouched for an in-run-only period (no ledger, no existing breakdown)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 500, runType: 'discovery' },
    ])
    // No ledger rows and the cached doc has no bySource.
    orgUsageState.findByOrgPeriod.mockResolvedValue({ bySource: undefined })

    const result = await recomputeOrgPeriodUsage('org-10', '2026-02')

    expect(result.agentCostCents).toBe(500)
    expect(result.outOfRunCostCents).toBe(0)
    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    // Omitted so overwriteUsage doesn't materialize an empty object.
    expect(snapshot.bySource).toBeUndefined()
  })
})

describe('recomputeOrgPeriodUsage — per-user rebuild', () => {
  it('rebuilds byUser grouped by RunMetrics.triggeredByUserId (two distinct users → AC2)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 100, runType: 'discovery', triggeredByUserId: 'userA' },
      { totalCostCents: 250, runType: 'replay', triggeredByUserId: 'userB' },
      { totalCostCents: 50, runType: 'discovery', triggeredByUserId: 'userA' },
    ])

    await recomputeOrgPeriodUsage('org-1', '2026-05')

    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    // Two users land in DISTINCT byUser entries; userA's two runs sum.
    expect(snapshot.byUser).toEqual({
      userA: { costCents: 150 },
      userB: { costCents: 250 },
    })
  })

  it('coerces a rollup with no triggeredByUserId to the system bucket (AC5)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 100, runType: 'discovery', triggeredByUserId: 'userA' },
      { totalCostCents: 40, runType: 'replay' }, // automated run — no user
    ])

    await recomputeOrgPeriodUsage('org-1', '2026-05')

    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    expect(snapshot.byUser).toEqual({
      userA: { costCents: 100 },
      system: { costCents: 40 },
    })
  })

  it('does not create a byUser entry for a zero-cost run', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 0, runType: 'discovery', triggeredByUserId: 'userZero' },
      { totalCostCents: 70, runType: 'replay', triggeredByUserId: 'userPaid' },
    ])

    await recomputeOrgPeriodUsage('org-1', '2026-05')

    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    // byUser tracks spend — a user whose only run cost nothing has no entry.
    expect(snapshot.byUser).toEqual({ userPaid: { costCents: 70 } })
  })

  it('merges in-run and ledger per-user spend for the same user (AC7 shape)', async () => {
    metricsState.findRunMetrics.mockResolvedValue([
      { totalCostCents: 100, runType: 'discovery', triggeredByUserId: 'userA' },
    ])
    // The ledger attributes out-of-run spend to the SAME user plus another.
    ledgerState.sumOutOfRunByPeriod.mockResolvedValue({
      totalCostCents: 90,
      bySource: { scanner: { costCents: 90 } },
      byUser: { userA: { costCents: 60 }, userB: { costCents: 30 } },
      hasRows: true,
    })

    await recomputeOrgPeriodUsage('org-1', '2026-05')

    const [, , snapshot] = orgUsageState.overwriteUsage.mock.calls[0]
    // userA = in-run 100 + out-of-run 60; userB = out-of-run 30.
    expect(snapshot.byUser).toEqual({
      userA: { costCents: 160 },
      userB: { costCents: 30 },
    })
  })
})

describe('recomputeOrgPeriodUsage — input validation', () => {
  it('throws on a malformed period string', async () => {
    await expect(recomputeOrgPeriodUsage('org-1', '2026-5')).rejects.toThrow(
      /Invalid usage period/,
    )
  })
})
