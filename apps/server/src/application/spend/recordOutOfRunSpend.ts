/**
 * Out-of-run usage accounting — the sibling of `recordRunSpend` for
 * LLM spend that happens OUTSIDE a test run and so never produces a
 * `RunMetrics` row.
 *
 * Two operations reach it today:
 *   - the variant scanner (3 `callLlm` calls per scan), and
 *   - the candidate proposer (1 `callLlm` call per proposal).
 *
 * Both already record their per-call usage into a per-execution
 * `TokenTracker` via the LLM gate's `usageSink` port. This function
 * closes the loop: at the operation's end it summarizes that tracker
 * → integer cents, derives the `YYYY-MM` period, and rolls the cost
 * into the org's `OrgUsage` counter — incrementing `agentCostCents`
 * (the summary total the Usage / Billing views already read) AND a
 * per-`source` `bySource` breakdown, but NOT `runCount` (this is not a
 * run).
 *
 * Layer placement: `application/spend/`, next to `recordRunSpend`.
 * It reads a domain repository (`spend/orgUsage`) and an
 * infrastructure pricing source (`infrastructure/bi` model pricing) to
 * drive a counter increment — exactly the measuring shape its in-run
 * sibling has, and like it carries no billing dependency. Kept in a
 * SEPARATE file from `recordRunSpend.ts`
 * so the run-finalize hook stays focused; the two share nothing but
 * the `periodForDate` helper and the `orgUsageRepo` they both call.
 *
 * Differences from the in-run path (deliberate):
 *
 *  • No idempotency key. The in-run path dedups on `runId` because it
 *    re-reads a PERSISTED cost (`RunMetrics.totalCostCents`) and a
 *    re-finalize would re-read the same number. The out-of-run path
 *    accounts a TRANSIENT per-execution `TokenTracker` exactly once,
 *    at the operation's end — there is no persisted per-operation cost
 *    to re-read, so a single call can never be counted twice. A retried
 *    scan / proposal is a NEW execution making NEW, real LLM calls, so
 *    accounting it again is correct, not double-counting.
 *
 *  • `source` is a plain string parameter, keyed straight into the
 *    `bySource` map — no `if (source === 'scanner')` branching here or
 *    in the repository. A new out-of-run source ('embeddings' in a
 *    later slice) needs zero changes to this function.
 *
 * Best-effort, exactly like its in-run sibling: the whole body is
 * wrapped in try/catch and logs a warning on failure — accounting must
 * NEVER fail a scan or a proposal. Unknown-price models are already
 * "warn + skip" inside `TokenTracker.summarize`, so a missing price
 * row drops that model's tokens from the cost figure rather than
 * throwing.
 */
import * as orgUsageRepo from '@server/domain/spend/orgUsageRepository.js'
import * as outOfRunSpendRepo from '@server/domain/spend/outOfRunSpendRepository.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import { periodForDate } from './usagePeriod.js'
import { queueOutOfRunCallChargeLookups } from './callChargeLookup.js'
import type { TokenSummaryPerModel, TokenTracker } from '@server/application/agents/tokenTracker.js'

import type { PerModelUsageRow } from '@server/types/perModelUsage.js'

/** Project the tracker's summary onto the shape the ledger persists.
 *
 * A projection, not a second builder. It drops `price`, which is the
 * rate-card row the cost was worked out from: working state for the pricing
 * function, and no business being written to a collection.
 *
 * Kept local because this is its only caller. The in-run path builds its own
 * `byModel` from per-(agent, model) tuples rather than from a summary, on
 * purpose, so there is no shared construction to extract yet.
 *
 * Returns `undefined` for an empty summary so the field stays absent rather
 * than an empty object, which would read as "we looked and found no models". */
function toPerModelUsage(
  perModel: readonly TokenSummaryPerModel[],
): Record<string, PerModelUsageRow> | undefined {
  if (perModel.length === 0) return undefined
  const out: Record<string, PerModelUsageRow> = {}
  for (const m of perModel) {
    out[m.modelSpec] = {
      promptTokens: m.promptTokens,
      completionTokens: m.completionTokens,
      totalTokens: m.totalTokens,
      reasoningTokens: m.reasoningTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
      costCents: m.costCents,
      costSource: m.costSource,
    }
  }
  return out
}

/** Everything `recordOutOfRunSpend` needs to roll one out-of-run
 * operation's spend into `OrgUsage`. */
export interface OutOfRunUsageInputs {
  /** Owning org of the operation's workspace. The caller resolves this
   * from the workspace before calling (the scan route + the proposer
   * transport both have a `workspaceId` in hand). */
  orgId: string
  /** The out-of-run source label, used as the `bySource` key and in
   * the log line. Plain string, data-driven — today `'scanner'` or
   * `'proposer'`. */
  source: string
  /** The per-execution tracker the operation's `callLlm` calls
   * recorded into via `tracker.asUsageSink()`. Summarized here against
   * the live pricing catalog. */
  tokenTracker: TokenTracker
  /** When the operation happened — buckets the cost into a `YYYY-MM`
   * period. Defaults to now (the common case: accounting runs at the
   * tail of the operation, so "now" and the operation time agree). */
  timestamp?: Date
  /** Acting user, when known — the triggering user's regex-safe `_id`.
   * Recorded on the ledger row AND used to attribute this operation's
   * spend under `OrgUsage.byUser`. The scan route passes the
   * signed-in user; the proposer transport passes the outbox row's
   * `triggeredByUserId`. Absent for the proposer boot-backfill (no user) →
   * the `system` bucket via `resolveByUserKey`. */
  userId?: string
  /** Logger for the best-effort warning. Defaults to `console` so a
   * missing wiring doesn't lose the signal. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** Outcome of an out-of-run accounting attempt — returned so callers
 * (and tests) can assert what happened. */
export interface OutOfRunUsageResult {
  /** True when a non-zero cost was rolled into `OrgUsage`. False when
   * the cost was zero (no usage / all models unpriced) or accounting
   * failed (the error is logged, never thrown). */
  accounted: boolean
  /** The `YYYY-MM` period the cost was bucketed into. */
  period: string
  /** Cost rolled in, in integer cents (0 when `accounted` is false). */
  agentCostCents: number
}

/** Roll one out-of-run operation's LLM spend into its org's `OrgUsage`
 * counter. Best-effort — never throws.
 *
 * Sequence:
 *   1. Load the model pricing catalog (the SAME rows the run path
 *      loads via `MetricsRepository.listModelPricing`).
 *   2. Summarize the tracker → `totalCostCents` (the SAME pure rollup
 *      the run path uses — no parallel cost logic).
 *   3. Derive the `YYYY-MM` period from `timestamp ?? now`.
 *   4. When the cost is > 0, two best-effort writes, LEDGER FIRST:
 *      a. Append an `OutOfRunSpend` ledger row — the durable source of
 *         truth a recompute rebuilds from. Wrapped in its OWN
 *         try/catch so a ledger failure logs but does NOT block the
 *         cache increment (mirroring RunMetrics → OrgUsage for in-run
 *         spend: source-of-truth write, then cache write).
 *      b. Apply one `$inc` to the `(orgId, period)` `OrgUsage` cache:
 *         `agentCostCents` += cost AND `bySource.<source>.costCents`
 *         += cost. `runCount` is left untouched — this is not a run.
 *
 * NOT atomic (no cross-collection transaction) — that is against the
 * best-effort/never-throw grain of this function. If the ledger write
 * lands but the cache `$inc` fails, a recompute reconciles the cache
 * from the ledger; if the cache `$inc` lands but the ledger write
 * failed, the cache is correct now and only a later recompute would
 * lose that one event (logged, the operator's signal).
 *
 * A zero cost skips both writes entirely (the repository would skip the
 * `$inc` anyway, but returning early keeps the log honest about whether
 * anything was accounted, and avoids a zero-cost ledger row).
 */
export async function recordOutOfRunSpend(
  inputs: OutOfRunUsageInputs,
): Promise<OutOfRunUsageResult> {
  try {
    return await accountOutOfRunSpend(inputs)
  } finally {
    // Calls this operation gave up on that the supplier may still charge.
    // Queued after the accounting attempt, whatever it did: an operation
    // whose only call timed out costs 0 here, and a pricing or write
    // failure must not lose the lookup either. Never throws.
    const calls = inputs.tokenTracker.getAbandonedCalls()
    if (calls.length > 0) {
      await queueOutOfRunCallChargeLookups({
        orgId: inputs.orgId,
        source: inputs.source,
        ...(inputs.userId !== undefined ? { userId: inputs.userId } : {}),
        calls,
      })
    }
  }
}

async function accountOutOfRunSpend(
  inputs: OutOfRunUsageInputs,
): Promise<OutOfRunUsageResult> {
  const log =
    inputs.log ??
    ((level, msg) => console[level === 'info' ? 'log' : level](msg))
  // Resolve the effective time ONCE and derive both the period and the
  // ledger row's timestamp from it. Two separate `new Date()` calls
  // could straddle a month boundary and disagree (period in one month,
  // timestamp in the next), breaking the "period derived from timestamp"
  // invariant for any rollup that buckets by `timestamp`.
  const effectiveAt = inputs.timestamp ?? new Date()
  const period = periodForDate(effectiveAt)

  try {
    // Step 1 + 2: same pricing catalog + same pure `summarize` rollup
    // the in-run path uses (no parallel cost logic).
    const pricingRows = await getMetricsRepository().listModelPricing()
    const { totalCostCents, perModel } = inputs.tokenTracker.summarize(pricingRows)

    // Step 4 (early-out): nothing to account. Common for a scan whose
    // models are all unpriced, or a no-op execution. Return without an
    // increment rather than issue an all-zero `$inc`.
    if (totalCostCents <= 0) {
      return { accounted: false, period, agentCostCents: 0 }
    }

    // Write 4a — the durable ledger row FIRST. Its own
    // try/catch: the ledger is the recompute source of truth, but a
    // failure to append it must not block the cache increment below
    // (and must never fail the scan / proposal). A dropped ledger row
    // only means a future recompute can't reproduce this one event —
    // the same best-effort contract the whole function honors.
    try {
      await outOfRunSpendRepo.recordOutOfRunSpend({
        orgId: inputs.orgId,
        period,
        source: inputs.source,
        costCents: totalCostCents,
        timestamp: effectiveAt,
        userId: inputs.userId,
        byModel: toPerModelUsage(perModel),
      })
    } catch (ledgerErr) {
      log(
        'warn',
        `[billing.usage] failed to append out-of-run ${inputs.source} ledger row ` +
          `for org ${inputs.orgId} period ${period}: ` +
          `${ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr)}`,
      )
    }

    // Write 4b — the `OrgUsage` cache `$inc`. The cost lands BOTH on the
    // summary total (`agentCostCents`) and under the per-source
    // breakdown (`bySource[source].costCents`) — same value, so the
    // breakdown always reconciles to the out-of-run portion of the
    // total. `runCount` is deliberately omitted.
    await orgUsageRepo.incrementUsage(
      inputs.orgId,
      period,
      {
        agentCostCents: totalCostCents,
        bySource: { [inputs.source]: { costCents: totalCostCents } },
        // Attribute this operation's spend to the acting user,
        // keyed the same as `bySource` — `resolveByUserKey` coerces an
        // absent/unsafe user to the `system` bucket. The early-out on a
        // zero cost above means this is only ever a positive increment.
        byUser: {
          [orgUsageRepo.resolveByUserKey(inputs.userId)]: { costCents: totalCostCents },
        },
      },
    )

    log(
      'info',
      `[billing.usage] accounted out-of-run ${inputs.source} spend for org ` +
        `${inputs.orgId} period ${period}: ${totalCostCents}¢`,
    )
    return { accounted: true, period, agentCostCents: totalCostCents }
  } catch (err) {
    // Best-effort: accounting must never fail a scan or a proposal.
    // Log and swallow. This outer catch covers the pricing load /
    // summarize and the cache `$inc` (the ledger write has its own inner
    // catch above). When the `$inc` is what failed, the ledger row was
    // still written — a later recompute reconciles the cache
    // from it, so the cost is NOT permanently lost the way it was before
    // the ledger existed. The warning remains the operator's signal that
    // the cache increment was dropped and the cache is momentarily behind.
    log(
      'warn',
      `[billing.usage] failed to account out-of-run ${inputs.source} spend ` +
        `for org ${inputs.orgId}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { accounted: false, period, agentCostCents: 0 }
  }
}
