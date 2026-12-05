/**
 * Usage recompute — the repair half of the spend-accounting subsystem.
 *
 * `RunMetrics` is the authoritative source of truth for per-run
 * spend + run kind; the `OrgUsage` doc is a fast cache the run-finalize
 * increment maintains. Caches drift — a lost increment (the rare
 * window where `claimUsageAccounting` succeeded but the `$inc` then
 * failed), a manual DB edit, a bug in a prior release. This module
 * rebuilds an `(orgId, period)` usage doc from `RunMetrics` and
 * overwrites the cached doc with the authoritative snapshot.
 *
 * Lives in `application/spend/` alongside `recordRunSpend.ts`
 * — spend measuring that reads the `RunMetrics` rollup and the
 * domain repository, carrying no billing dependency of its own. It is
 * exposed to a superadmin via a minimal repair route
 * (`routes/admin/billing.ts`).
 *
 * The recompute mirrors the combined counting policy of BOTH accrual
 * paths, so a recompute of a period produces the same numbers the
 * increments would have if none were lost:
 *
 *  • agentCostCents = Σ `RunMetrics.totalCostCents` (in-run) PLUS the
 *    out-of-run spend for the period (see below).
 *  • runCount       = number of `RunMetrics` rollups in the period.
 *  • authoringRunCount = rollups with `runType: 'discovery'`.
 *  • replayCount       = rollups with `runType: 'replay'`.
 *  • bySource       = the per-source out-of-run breakdown, rebuilt from
 *    the ledger.
 *  • byUser         = the per-user breakdown, rebuilt fully from
 *    `RunMetrics.triggeredByUserId` (in-run) + the ledger's `userId`
 *    (out-of-run), coercing unattributed spend to the `system` bucket. A
 *    PURE rebuild — no pre-ledger preserve case, unlike `bySource`.
 *
 * "In the period" = `RunMetrics.completedAt` in `[start, end)` of the
 * `YYYY-MM` month — the same `completedAt` the increment derived its
 * period from. A rollup with no `runType` (older legacy rows the
 * `backfillRunType` migration didn't reach) is counted in `runCount`
 * but in neither subset — it cannot be classified, and inventing a
 * class would corrupt the authoring-vs-replay split. This is a
 * deliberate, logged degradation, not silent data loss.
 *
 * Out-of-run spend. Scanner / proposer / embedding LLM cost
 * never produces a `RunMetrics` rollup, so before the ledger a recompute
 * rebuilt `agentCostCents` from `RunMetrics` alone and clobbered *out*
 * that portion of the total (leaving `bySource` stale). The
 * `OutOfRunSpend` ledger is the missing source of truth: this module
 * sums it (grouped by `source`) and folds the total back in, rebuilding
 * `bySource` at the same time.
 *
 * Pre-ledger periods. Out-of-run spend accrued BEFORE the ledger
 * shipped has no ledger rows to rebuild from — only the existing
 * `OrgUsage.bySource` still holds it. When the ledger has zero rows for
 * a period, the recompute derives the out-of-run total from that
 * existing breakdown and PRESERVES `bySource` as-is, rather than zeroing
 * a real historical figure. So a repair of a historical period never
 * regresses its out-of-run total, and the total↔breakdown invariant
 * (`agentCostCents` = in-run + Σ `bySource`) holds either way.
 */
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import * as outOfRunSpendRepo from '@server/domain/spend/outOfRunSpendRepository.js'
import { periodBounds } from './usagePeriod.js'

/** The result of a recompute — the authoritative snapshot that was
 * written, plus diagnostics. Returned so the superadmin route can
 * echo it back and so tests can assert the aggregation. */
export interface RecomputeResult {
  orgId: string
  period: string
  /** The COMBINED total written to the `OrgUsage` doc — in-run
   * (`RunMetrics`) plus out-of-run (the ledger, or the preserved
   * pre-ledger breakdown). */
  agentCostCents: number
  runCount: number
  authoringRunCount: number
  replayCount: number
  /** `RunMetrics` rollups in the period that carried no `runType`
   * and so could not be classified as authoring or replay. Counted
   * in `runCount`; surfaced here so an operator running the repair
   * knows the split may be slightly under-attributed. */
  unclassifiedRuns: number
  /** The out-of-run portion folded into `agentCostCents` —
   * summed from the ledger, or (for a pre-ledger period with no ledger
   * rows) derived from the preserved existing `bySource`. Surfaced as a
   * diagnostic so the operator can see how much of the total is
   * out-of-run vs in-run. */
  outOfRunCostCents: number
}

/** Recompute the `(orgId, period)` usage doc from `RunMetrics` and
 * overwrite the cached `OrgUsage` document with the result.
 *
 * `period` must be a valid `YYYY-MM` string — `periodBounds` throws
 * otherwise (a recompute against a garbage period is a caller bug).
 *
 * The `RunMetrics` query is bounded by the period window AND the
 * `orgId`; `limit` is set high enough to cover a month of an org's
 * runs in one read. A single org producing more than 100k runs in a
 * calendar month is far outside any realistic tier, but if it ever
 * happened the count would be capped at the limit — acceptable for a
 * manual repair action, and a paginated recompute can be added later
 * if needed. */
export async function recomputeOrgPeriodUsage(
  orgId: string,
  period: string,
): Promise<RecomputeResult> {
  const { start, end } = periodBounds(period)

  // `findRunMetrics` filters `completedAt` with an inclusive lower
  // and inclusive upper bound. We want a half-open `[start, end)`
  // window so a run completing exactly at midnight on the 1st of the
  // next month is NOT double-counted into two periods. Pass `end`
  // minus 1ms as the inclusive upper bound to express the exclusive
  // end.
  const completedBefore = new Date(end.getTime() - 1)

  const rollups = await getMetricsRepository().findRunMetrics({
    orgId,
    completedAfter: start,
    completedBefore,
    limit: 100_000,
  })

  let inRunCostCents = 0
  let runCount = 0
  let authoringRunCount = 0
  let replayCount = 0
  let unclassifiedRuns = 0
  // Per-user rebuild. Accumulated in the SAME single pass over
  // the rollups — grouped by `RunMetrics.triggeredByUserId`, coerced to a
  // safe key (absent → `system`). `byUser` is a PURE rebuild: unlike
  // `bySource`, there is no pre-ledger "preserve existing" case, because
  // per-user attribution is brand new and always reconstructed from the
  // authoritative sources (this loop for in-run + the ledger below for
  // out-of-run). This is what makes the invariant hold — after a recompute
  // each `byUser` total equals `RunMetrics` grouped by `triggeredByUserId`
  // plus `OutOfRunSpend` grouped by `userId` for the period (AC7).
  const byUser: Record<string, { costCents: number }> = {}

  for (const r of rollups) {
    const cost = r.totalCostCents ?? 0
    inRunCostCents += cost
    runCount += 1
    if (r.runType === 'discovery') authoringRunCount += 1
    else if (r.runType === 'replay') replayCount += 1
    else unclassifiedRuns += 1
    // Only spend is attributed — a zero-cost run adds nothing to `byUser`
    // (a user with only zero-cost runs simply has no entry), matching the
    // increment path which skips a zero `byUser` entry.
    if (cost > 0) {
      const key = orgUsageRepo.resolveByUserKey(r.triggeredByUserId)
      byUser[key] = { costCents: (byUser[key]?.costCents ?? 0) + cost }
    }
  }

  // Out-of-run half: fold the ledger's per-source spend into the
  // total and rebuild `bySource`.
  const ledger = await outOfRunSpendRepo.sumOutOfRunByPeriod(orgId, period)

  let outOfRunCostCents: number
  // `bySource` handed to `overwriteUsage`: a WHOLE-FIELD replacement
  // (drops stale keys) when we have something to write, or `undefined`
  // to leave the field untouched when there is nothing.
  let bySource: Record<string, { costCents: number }> | undefined

  if (ledger.hasRows) {
    // The common, post-ledger case: the ledger is the source of truth.
    // Rebuild both the out-of-run total and `bySource` from it, dropping
    // any stale key the cached doc still carried.
    outOfRunCostCents = ledger.totalCostCents
    bySource = ledger.bySource
  } else {
    // Pre-ledger period: out-of-run spend was accrued before the ledger
    // shipped, so it lives ONLY in the existing `OrgUsage.bySource`.
    // Preserve that breakdown and derive the out-of-run total from it,
    // so the recompute never regresses a real historical figure. When
    // the doc has no `bySource` either (an in-run-only period), leave it
    // undefined so `overwriteUsage` doesn't materialize an empty object.
    const existing = await orgUsageRepo.findByOrgPeriod(orgId, period)
    const existingBySource = existing?.bySource
    if (existingBySource && Object.keys(existingBySource).length > 0) {
      outOfRunCostCents = Object.values(existingBySource).reduce(
        (sum, entry) => sum + (entry?.costCents ?? 0),
        0,
      )
      bySource = existingBySource
    } else {
      outOfRunCostCents = 0
      bySource = undefined
    }
  }

  // Merge the ledger's per-user out-of-run spend into the in-run `byUser`
  // built above. The ledger already coerced each row's `userId`
  // to a safe key (absent → `system`), so this is a plain additive merge.
  // Unlike `bySource`, `byUser` has no pre-ledger preserve case — a
  // pre-ledger period's out-of-run spend has no `userId` to rebuild from
  // and simply doesn't appear here, which keeps the AC7 invariant exact
  // (byUser == RunMetrics-by-user + OutOfRunSpend-by-user).
  for (const [key, { costCents }] of Object.entries(ledger.byUser)) {
    byUser[key] = { costCents: (byUser[key]?.costCents ?? 0) + costCents }
  }

  const agentCostCents = inRunCostCents + outOfRunCostCents

  await orgUsageRepo.overwriteUsage(orgId, period, {
    agentCostCents,
    runCount,
    authoringRunCount,
    replayCount,
    bySource,
    // Omit when the rebuild produced nothing, so `overwriteUsage` leaves
    // the field untouched rather than writing an empty object onto a doc
    // that never had `byUser` (additive / no-materialize-empty, matching
    // the `bySource` treatment).
    byUser: Object.keys(byUser).length > 0 ? byUser : undefined,
  })

  return {
    orgId,
    period,
    agentCostCents,
    runCount,
    authoringRunCount,
    replayCount,
    unclassifiedRuns,
    outOfRunCostCents,
  }
}
