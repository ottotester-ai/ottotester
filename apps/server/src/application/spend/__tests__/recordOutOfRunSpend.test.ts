/**
 * Tests for `recordOutOfRunSpend` — the out-of-run sibling of
 * `recordRunSpend` that rolls scanner / proposer LLM spend into
 * `OrgUsage`.
 *
 * Covers the load-bearing requirements:
 *
 *  • Increment correctness — a tracker with known model + tokens
 *    produces exactly one `incrementUsage` call carrying BOTH the
 *    summary total (`agentCostCents`) AND a per-source breakdown
 *    (`bySource.<source>.costCents`), with NO `runCount` (this is not
 *    a run).
 *  • Data-driven source — the `bySource` key is the `source` parameter
 *    verbatim, so a different source lands under a different key with
 *    no code change.
 *  • Cost reuse — cost comes from the SAME `TokenTracker.summarize` +
 *    pricing catalog the run path uses (a real tracker is driven here,
 *    not a mocked cost).
 *  • Zero-cost skip — an empty tracker (or all-unpriced models)
 *    accounts nothing and issues no increment.
 *  • Best-effort — a thrown error inside accounting is swallowed
 *    (logged), never propagated, so a scan / proposal can't fail.
 *
 * The two seams — the metrics repository (the pricing source) and
 * `orgUsageRepo` (the `$inc`) — are mocked. A REAL `TokenTracker` is
 * driven so the cost rollup under test is the production one, not a
 * stub (per the "exercise the real builder" discipline).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

// ── Seam mocks ─────────────────────────────────────────────────────────

// The pricing catalog. `listModelPricing` returns the rows the real
// `TokenTracker.summarize` looks up — so the cost figure is computed by
// production code, not faked.
const metricsState = vi.hoisted(() => ({
  listModelPricing: vi.fn(),
}))
vi.mock('@server/infrastructure/bi/index.js', () => ({
  getMetricsRepository: () => ({
    listModelPricing: metricsState.listModelPricing,
  }),
}))

// The `$inc` seam — captured so the test asserts exactly what was
// handed to the repository.
const orgUsageState = vi.hoisted(() => ({
  incrementUsage: vi.fn().mockResolvedValue(undefined),
}))
// Spread the REAL module and override only the DB-touching `incrementUsage`
// — `resolveByUserKey` is a pure helper the accounting path
// calls, so it must be the real implementation, not stubbed away.
vi.mock('@server/domain/spend/orgUsageRepository.js', async () => {
  const actual = await vi.importActual<
    typeof import('@server/domain/spend/orgUsageRepository.js')
  >('@server/domain/spend/orgUsageRepository.js')
  return { ...actual, incrementUsage: orgUsageState.incrementUsage }
})

// The spend-event ledger seam — captured so the test asserts the
// ledger row written at accrual time and its best-effort contract.
const ledgerState = vi.hoisted(() => ({
  recordOutOfRunSpend: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@server/domain/spend/outOfRunSpendRepository.js', () => ({
  recordOutOfRunSpend: ledgerState.recordOutOfRunSpend,
}))

import { recordOutOfRunSpend } from '../recordOutOfRunSpend.js'
import { periodForDate } from '../usagePeriod.js'
import { TokenTracker } from '@server/application/agents/tokenTracker.js'

/** Minimal `IModelPricing` row literal — same shape as the real
 * converter emits; the lookup ignores `_id` / timestamps. Mirrors the
 * helper in `tokenTracker.test.ts`. */
function row(
  namePattern: string,
  inputCentsPer1M: number,
  outputCentsPer1M: number,
): IModelPricing {
  return {
    _id: 'test',
    namePattern,
    provider: null,
    inputCentsPer1M,
    outputCentsPer1M,
    effectiveFrom: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as unknown as IModelPricing
}

// Haiku: 100¢/M input, 500¢/M output.
const PRICING_ROWS: IModelPricing[] = [row('anthropic:claude-haiku-4-5', 100, 500)]

/** A tracker carrying a known, priced spend:
 *   1,000,000 prompt tokens × 100¢/M = 100¢
 *     200,000 completion tokens × 500¢/M = 100¢
 *   → totalCostCents = 200¢ */
function trackerWith200Cents(): TokenTracker {
  const t = new TokenTracker()
  t.record(
    1,
    { prompt_tokens: 1_000_000, completion_tokens: 200_000, total_tokens: 1_200_000 },
    { agent: 'agent:scanner:call1', model: 'anthropic:claude-haiku-4-5' },
  )
  return t
}

beforeEach(() => {
  metricsState.listModelPricing.mockReset()
  metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)
  orgUsageState.incrementUsage.mockClear()
  ledgerState.recordOutOfRunSpend.mockReset()
  ledgerState.recordOutOfRunSpend.mockResolvedValue(undefined)
})

describe('recordOutOfRunSpend', () => {
  it('increments agentCostCents AND bySource.<source>.costCents, never runCount', async () => {
    const result = await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      timestamp: new Date(Date.UTC(2026, 4, 15)), // 2026-05
      log: () => {},
    })

    expect(result.accounted).toBe(true)
    expect(result.period).toBe('2026-05')
    expect(result.agentCostCents).toBe(200)

    expect(orgUsageState.incrementUsage).toHaveBeenCalledTimes(1)
    const [orgId, period, inc] = orgUsageState.incrementUsage.mock.calls[0]!
    expect(orgId).toBe('org-42')
    expect(period).toBe('2026-05')
    // Summary total AND the per-source breakdown both carry the cost.
    expect(inc.agentCostCents).toBe(200)
    expect(inc.bySource).toEqual({ scanner: { costCents: 200 } })
    // No acting user supplied → the spend accrues under the reserved
    // `system` bucket, never dropped.
    expect(inc.byUser).toEqual({ system: { costCents: 200 } })
    // runCount (and the run-split counters) are NEVER touched — this is
    // not a run. This is the regression the scan-path test also guards.
    expect(inc.runCount).toBeUndefined()
    expect(inc.authoringRunCount).toBeUndefined()
    expect(inc.replayCount).toBeUndefined()
  })

  it('keys bySource by the source parameter (data-driven, not hardcoded)', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-7',
      source: 'proposer',
      tokenTracker: trackerWith200Cents(),
      timestamp: new Date(Date.UTC(2026, 4, 1)),
      log: () => {},
    })

    const inc = orgUsageState.incrementUsage.mock.calls[0]![2]
    expect(inc.bySource).toEqual({ proposer: { costCents: 200 } })
  })

  it('uses the same pricing catalog the run path uses (cost from summarize)', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      log: () => {},
    })
    // The pricing catalog was loaded via the metrics repo, not faked.
    expect(metricsState.listModelPricing).toHaveBeenCalledTimes(1)
  })

  it('writes a ledger row (durable source of truth) on a non-zero accrual', async () => {
    const ts = new Date(Date.UTC(2026, 4, 15)) // 2026-05
    await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      timestamp: ts,
      log: () => {},
    })

    expect(ledgerState.recordOutOfRunSpend).toHaveBeenCalledTimes(1)
    const row = ledgerState.recordOutOfRunSpend.mock.calls[0]![0]
    expect(row).toMatchObject({
      orgId: 'org-42',
      period: '2026-05',
      source: 'scanner',
      costCents: 200,
      timestamp: ts,
    })
  })

  it('derives the ledger timestamp and the period from ONE instant', async () => {
    // No explicit timestamp → the function resolves "now" once and uses
    // it for both the period and the ledger row, so they can never
    // disagree across a month boundary.
    const result = await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      log: () => {},
    })
    const row = ledgerState.recordOutOfRunSpend.mock.calls[0]![0]
    expect(periodForDate(row.timestamp)).toBe(result.period)
  })

  it('threads userId onto the ledger row when provided', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'proposer',
      tokenTracker: trackerWith200Cents(),
      userId: 'user-7',
      log: () => {},
    })
    expect(ledgerState.recordOutOfRunSpend.mock.calls[0]![0].userId).toBe('user-7')
  })

  it('attributes the spend to the acting user under byUser when provided', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'proposer',
      tokenTracker: trackerWith200Cents(),
      userId: 'user-7',
      log: () => {},
    })
    const inc = orgUsageState.incrementUsage.mock.calls[0]![2]
    expect(inc.byUser).toEqual({ 'user-7': { costCents: 200 } })
  })

  it('buckets an operation with no acting user under system', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      // No userId — e.g. the proposer boot-backfill.
      log: () => {},
    })
    const inc = orgUsageState.incrementUsage.mock.calls[0]![2]
    expect(inc.byUser).toEqual({ system: { costCents: 200 } })
  })

  it('is best-effort on the ledger write: a ledger failure still lets the cache increment run', async () => {
    ledgerState.recordOutOfRunSpend.mockRejectedValueOnce(new Error('ledger down'))
    const warnings: string[] = []

    const result = await recordOutOfRunSpend({
      orgId: 'org-42',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg)
      },
    })

    // The operation still succeeds — the cache `$inc` ran despite the
    // ledger failure (writes are independent best-effort, not atomic).
    expect(result.accounted).toBe(true)
    expect(orgUsageState.incrementUsage).toHaveBeenCalledTimes(1)
    // The ledger failure surfaced as a warning.
    expect(warnings.some((w) => w.includes('failed to append out-of-run scanner ledger'))).toBe(
      true,
    )
  })

  it('writes NO ledger row for a zero-cost accrual', async () => {
    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: new TokenTracker(), // no usage
      log: () => {},
    })
    expect(ledgerState.recordOutOfRunSpend).not.toHaveBeenCalled()
  })

  it('accounts nothing for a zero-cost (empty) tracker', async () => {
    const result = await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: new TokenTracker(), // no usage recorded
      log: () => {},
    })
    expect(result.accounted).toBe(false)
    expect(result.agentCostCents).toBe(0)
    expect(orgUsageState.incrementUsage).not.toHaveBeenCalled()
  })

  it('accounts nothing when every model is unpriced (no matching row)', async () => {
    metricsState.listModelPricing.mockResolvedValue([]) // empty catalog
    const result = await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      log: () => {},
    })
    expect(result.accounted).toBe(false)
    expect(orgUsageState.incrementUsage).not.toHaveBeenCalled()
  })

  it('is best-effort: a thrown error is swallowed, never propagated', async () => {
    orgUsageState.incrementUsage.mockRejectedValueOnce(new Error('mongo down'))
    const warnings: string[] = []
    // Must not throw — a scan / proposal can never fail on accounting.
    const result = await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg)
      },
    })
    expect(result.accounted).toBe(false)
    expect(result.agentCostCents).toBe(0)
    // The failure surfaced as a warning (the operator's only signal).
    expect(warnings.some((w) => w.includes('failed to account out-of-run scanner'))).toBe(true)
  })
})


describe('what the spend was made of', () => {
  it('writes the per-model breakdown alongside the total', async () => {
    // The defect this closes: the ledger row said an org spent 200 cents
    // and could not say on what. `summarize()` had the model, the tokens
    // and the provenance all along; the accrual path dropped them.
    metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)

    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
    })

    const written = ledgerState.recordOutOfRunSpend.mock.calls[0]![0]
    expect(written.byModel).toBeDefined()
    const model = written.byModel!['anthropic:claude-haiku-4-5']
    expect(model).toBeDefined()
    expect(model.promptTokens).toBe(1_000_000)
    expect(model.completionTokens).toBe(200_000)
    expect(model.costCents).toBe(200)
  })

  it('records that this figure was worked out, not billed', async () => {
    // Nobody reported a cost for this call, so the rate card produced it.
    // A reader has to be able to tell that from a seller's own number.
    metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)

    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
    })

    const written = ledgerState.recordOutOfRunSpend.mock.calls[0]![0]
    expect(written.byModel!['anthropic:claude-haiku-4-5'].costSource).toBe('estimated')
  })

  it('still writes the same total it always did', async () => {
    // The breakdown is additive. The recompute sums `costCents` and never
    // reads the new field, so org totals must be untouched by this change.
    metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)

    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
    })

    expect(ledgerState.recordOutOfRunSpend.mock.calls[0]![0].costCents).toBe(200)
  })

  it('sums to the total it is written beside', async () => {
    // The invariant a reader will assume the moment they see both. If the
    // parts and the whole disagree, one of them is wrong and the screen
    // cannot say which.
    metricsState.listModelPricing.mockResolvedValue(PRICING_ROWS)

    await recordOutOfRunSpend({
      orgId: 'org-1',
      source: 'scanner',
      tokenTracker: trackerWith200Cents(),
    })

    const written = ledgerState.recordOutOfRunSpend.mock.calls[0]![0]
    const summed = Object.values(
      written.byModel! as Record<string, { costCents: number }>,
    ).reduce((n, m) => n + m.costCents, 0)
    expect(summed).toBe(written.costCents)
  })
})
