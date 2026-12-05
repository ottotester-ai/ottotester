/**
 * Usage accounting — the run-finalize hook that rolls a finished
 * run's spend + run count into the org's `OrgUsage` counter doc.
 *
 * Lives in `application/spend/`: measuring what a run cost
 * is an ENGINE concern, not billing — every install counts spend,
 * whether or not it is billed. It reads domain repositories
 * (`testRuns`, `spend/orgUsage`) and the authoritative `RunMetrics`
 * rollup to drive a counter increment. It carries no billing dependency:
 * billing (the credit-allowance snapshot and the approaching-limit
 * notifications it used to feed) has been deleted, and this module is
 * pure measuring. The `OrgUsage` entity's lifecycle is owned by
 * `domain/spend/orgUsageRepository.ts`; this module never touches the
 * model directly.
 *
 * This module only accounts — counters accumulate, NOTHING is
 * enforced here. No run is rejected. The guard that compares these
 * counters against `TIER_LIMITS` and throws the 402 is
 * `requirePlanCapacity` in `application/capacity/`.
 *
 * Correctness contract:
 *
 *  • Idempotent by runId. The `TestRun.usageAccountedAt` marker is
 *    claimed atomically (`runRepo.claimUsageAccounting`) BEFORE any
 *    increment. The `OrgUsage` `$inc` runs only when this call won
 *    the claim — a re-finalized run (retry, resume, orphan-reaper
 *    re-entry) loses the claim and skips the increment, so usage is
 *    never double-counted.
 *
 *  • Atomic. The increment itself is a single-document `$inc` upsert
 *    (`orgUsageRepo.incrementUsage`) — concurrent finalizations for
 *    the same org cannot lose updates.
 *
 *  • Cost is reused, never recomputed. The run's agent spend is read
 *    off the `RunMetrics` rollup the materializer already wrote
 *    (`totalCostCents`), with `TestRun.costCents` as a fallback for
 *    the rare ordering where the BI rollup write failed. Do not
 *    recompute cost.
 *
 *  • Period is bucketed by `RunMetrics.completedAt` — the SAME field
 *    the recompute repair action (`recomputeUsage.ts`) buckets by. A
 *    live increment and a recompute therefore always agree on which
 *    `YYYY-MM` a run belongs to, even for a run finishing near a
 *    month boundary. The orchestrator's `completedAt` is only a
 *    fallback for the rare case where the `RunMetrics` rollup is
 *    missing — bucketing by it directly would let the cache and its
 *    source of truth drift apart at a boundary.
 *
 * Counting policy, mapped onto the real
 * `runType` enum:
 *
 *  • Cost-cents accrue for EVERY run by actual spend regardless of
 *    outcome — both `runType: 'discovery'` and `runType: 'replay'`.
 *  • `runType: 'discovery'` is an AUTHORING run — it increments
 *    `runCount` AND `authoringRunCount` (the dimension that consumes
 *    against the test-script count).
 *  • `runType: 'replay'` increments `runCount` AND `replayCount`,
 *    NOT `authoringRunCount` — replays do not consume the script
 *    count.
 *  • A run counts once execution begins. This module is called from
 *    the orchestrator's finalize block, which is reached only after
 *    `executeTestRun` has begun. Admission-rejections and
 *    pre-execution setup failures never reach finalize, so they
 *    never call here and never count — exactly as the policy says, by
 *    construction. A run that crashed mid-execution still finalizes
 *    (via the orchestrator's catch/finally path) and still counts:
 *    correct, real spend happened.
 *
 * Best-effort: the orchestrator calls this wrapped so an accounting
 * failure logs and is swallowed — usage accounting must NEVER fail a
 * run. The usage doc is a cache; the superadmin recompute action
 * (`recomputeUsage.ts`) rebuilds it from `RunMetrics` if an
 * increment is ever lost.
 */
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { periodForDate } from './usagePeriod.js'
import type { RunType } from '@server/db/models/TestExecution.js'

/** Everything the orchestrator already has in hand at finalize.
 * Passing these in (rather than re-reading the run) keeps the
 * accounting hook a thin, fast call on the finalize path — the
 * orchestrator resolved `orgId`, decided `runType`, and computed the
 * final cost before it reaches the accounting step. */
export interface RunUsageInputs {
  runId: string
  /** Owning org of the run's workspace. The orchestrator resolves
   * this from the variant's workspace before the pipeline runs. */
  orgId: string
  /** `'discovery'` = authoring run, `'replay'` = replay. Maps to the
   * authoring-vs-replay counting split (see module doc). */
  runType: RunType
  /** Run-end timestamp. Used as the `usageAccountedAt` idempotency
   * marker value, and as the period FALLBACK when the `RunMetrics`
   * rollup can't be read. The period a run buckets into normally
   * comes from `RunMetrics.completedAt` (see module doc), so live
   * accounting and the recompute repair action never disagree. */
  completedAt: Date
  /** The run's final agent spend in integer cents, as
   * `materializeRunMetrics` computed it. Used only as a fallback when the
   * `RunMetrics` rollup can't be read back — the rollup's
   * `totalCostCents` is the primary source, and both are the same
   * calculation (ADR 0039). */
  costCentsFallback: number
  /** The triggering user's stable, regex-safe `_id` — used to
   * attribute this run's spend under `OrgUsage.byUser`. The PRIMARY source
   * is `RunMetrics.triggeredByUserId` on the run's rollup (read below);
   * this field is the FALLBACK for the rare no-rollup path (the crash
   * path where the BI rollup was never materialized), mirroring
   * `costCentsFallback`. Absent for automated runs (scheduler / CI /
   * pipeline / PAT), which resolve to the `system` bucket. */
  triggeredByUserId?: string
  /** Optional logger threaded through for diagnostics. Defaults to
   * `console` so a missing wiring doesn't lose the signal. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** Outcome of an accounting attempt — returned so the caller (and
 * tests) can assert which branch was taken. */
export interface RunUsageResult {
  /** True when this call won the idempotency claim and applied the
   * increment; false when the run was already accounted (re-finalize). */
  accounted: boolean
  /** The `YYYY-MM` period the run was bucketed into (set whether or
   * not the increment ran — useful for logging). */
  period: string
  /** Agent spend rolled in, in integer cents (0 when `accounted` is
   * false). */
  agentCostCents: number
}

/** Roll a finished run's usage into its org's `OrgUsage` counter doc.
 *
 * Sequence:
 *   1. Claim the `usageAccountedAt` marker atomically. If the claim
 *      is lost (re-finalize), return early WITHOUT incrementing.
 *   2. Read the run's `RunMetrics` rollup — the authoritative source
 *      for both cost (`totalCostCents`) and the period-bucketing
 *      timestamp (`completedAt`). Fall back to the passed-in
 *      `TestRun` values if the rollup is missing.
 *   3. Derive the `YYYY-MM` period from that timestamp.
 *   4. Apply one `$inc` upsert to the `(orgId, period)` usage doc,
 *      with the run-count split decided by `runType`.
 *
 * The claim happens FIRST so that even if a later step throws, the
 * run is marked accounted and a retry won't double-count — the
 * recompute repair action is the backstop for the (rare) case where
 * the claim succeeded but the increment did not. This is the
 * deliberate trade-off: never double-count, and
 * tolerate a recoverable under-count.
 */
export async function recordRunSpend(
  inputs: RunUsageInputs,
): Promise<RunUsageResult> {
  const log = inputs.log ?? ((level, msg) => console[level === 'info' ? 'log' : level](msg))

  // ── Step 1: idempotency claim ──
  const won = await runRepo.claimUsageAccounting(inputs.runId, inputs.completedAt)
  if (!won) {
    log(
      'info',
      `[billing.usage] run ${inputs.runId} already accounted — skipping (re-finalize)`,
    )
    return {
      accounted: false,
      period: periodForDate(inputs.completedAt),
      agentCostCents: 0,
    }
  }

  // ── Step 2: read the RunMetrics rollup (cost + period timestamp) ──
  // The materializer wrote `RunMetrics` just before the orchestrator
  // calls this. The rollup is the authoritative source for BOTH the
  // run's cost (`totalCostCents`) AND the timestamp the period is
  // bucketed by (`completedAt`) — the recompute repair action reads
  // the same `completedAt`, so a live increment and a recompute can
  // never disagree on which period a run lands in. If the rollup is
  // somehow absent (BI write failed — it is best-effort), fall back
  // to the cost and timestamp the orchestrator passed in.
  let agentCostCents = inputs.costCentsFallback
  let periodSource = inputs.completedAt
  // Triggering user for per-user attribution. The rollup is the
  // authoritative source (the same rollup that supplies cost + period), so
  // when it is present its `triggeredByUserId` wins outright — falling back
  // to the passed-in id only on the no-rollup crash path, exactly like
  // `costCentsFallback`. An automated run leaves this absent → the `system`
  // bucket via `resolveByUserKey` below.
  let triggeredByUserId = inputs.triggeredByUserId
  try {
    const rollup = await getMetricsRepository().findRunMetricsByRunId(inputs.runId)
    if (rollup) {
      agentCostCents = rollup.totalCostCents
      periodSource = rollup.completedAt
      triggeredByUserId = rollup.triggeredByUserId
    } else {
      log(
        'warn',
        `[billing.usage] no RunMetrics rollup for ${inputs.runId} — using ` +
        `fallbacks (cost ${inputs.costCentsFallback}¢, period from completedAt)`,
      )
    }
  } catch (err) {
    log(
      'warn',
      `[billing.usage] RunMetrics read failed for ${inputs.runId}: ` +
      `${err instanceof Error ? err.message : String(err)} — using fallbacks`,
    )
  }

  // ── Step 3: derive the period from the authoritative timestamp ──
  const period = periodForDate(periodSource)

  // ── Step 4: the atomic $inc upsert ──
  // runType maps onto the counting policy: discovery → authoring,
  // replay → replay. Cost accrues on both; runCount on both.
  const isAuthoring = inputs.runType === 'discovery'
  await orgUsageRepo.incrementUsage(
    inputs.orgId,
    period,
    {
      agentCostCents,
      runCount: 1,
      authoringRunCount: isAuthoring ? 1 : 0,
      replayCount: isAuthoring ? 0 : 1,
      // Attribute this run's whole spend to the triggering user.
      // `resolveByUserKey` coerces an absent/unsafe id to the `system`
      // bucket, so attribution never vanishes. A zero-cost run is a no-op on
      // `byUser` (the repo skips a zero entry) while `runCount` still moves —
      // `byUser` tracks spend, not run count.
      byUser: {
        [orgUsageRepo.resolveByUserKey(triggeredByUserId)]: { costCents: agentCostCents },
      },
    },
  )

  log(
    'info',
    `[spend.usage] accounted run ${inputs.runId} for org ${inputs.orgId} ` +
    `period ${period}: ${isAuthoring ? 'authoring' : 'replay'} run, ${agentCostCents}¢`,
  )

  return { accounted: true, period, agentCostCents }
}
