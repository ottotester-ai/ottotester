/**
 * outOfRunSpendRepository — centralized access for the `OutOfRunSpend`
 * spend-event ledger model.
 *
 * The ONLY module that imports the `OutOfRunSpend` model. The accrual
 * path (`application/spend/recordOutOfRunSpend.ts`) writes rows
 * through `recordOutOfRunSpend`; the recompute repair
 * (`application/spend/recomputeUsage.ts`) reads them back through
 * `sumOutOfRunByPeriod`. Mirrors the `orgUsageRepository` /
 * `billingAccountRepository` shape: module-level functions, no class,
 * so `vi.mock` intercepts on the exact module path.
 *
 * Import convention:
 *   `import * as outOfRunSpendRepo from '@server/domain/spend/outOfRunSpendRepository.js'`
 */
import { randomUUID } from 'node:crypto'
import {
  OutOfRunSpend,
  type IOutOfRunSpend,
} from '@server/db/models/OutOfRunSpend.js'
import type { UsagePeriod } from '@server/db/models/OrgUsage.js'
import type { PerModelUsageRow } from '@server/types/perModelUsage.js'
import { isSafeBySourceKey, resolveByUserKey } from './orgUsageRepository.js'

export type { IOutOfRunSpend }

/** The fields a single out-of-run spend event carries into the ledger.
 * This is the ONE builder input for an `OutOfRunSpend` row — every
 * writer goes through `recordOutOfRunSpend` with this shape, so no path
 * hand-assembles the persisted document (CLAUDE.md "one builder per
 * domain object"). `_id` and the timestamps are set by the model, not
 * the caller. */
export interface OutOfRunSpendInput {
  orgId: string
  period: UsagePeriod
  /** Out-of-run source label — the `bySource` key the recompute groups
   * on. Taken verbatim from the caller (no per-source branching). */
  source: string
  /** Spend for this event, integer cents. Always > 0 (the accrual path
   * early-outs on zero). */
  costCents: number
  /** When the operation happened — the period was derived from this. */
  timestamp: Date
  /** Acting user, when known. Kept for later use; omitted today. */
  userId?: string
  /** What the spend was made of, keyed by `provider:model`. Sums
   * to `costCents` above. Omit only when the caller genuinely has no
   * breakdown; a caller that HAS one and drops it is the defect this
   * field exists to fix. */
  byModel?: Record<string, PerModelUsageRow>
}

/** The out-of-run spend for one `(orgId, period)`, rolled up from the
 * ledger — the shape the recompute folds back into `OrgUsage`. */
export interface OutOfRunSpendRollup {
  /** Combined out-of-run spend for the period, integer cents (Σ of
   * every source below). */
  totalCostCents: number
  /** Per-source breakdown — the exact shape `OrgUsage.bySource` stores,
   * so the recompute can `$set` it wholesale. Empty `{}` when there are
   * no rows. */
  bySource: Record<string, { costCents: number }>
  /** Per-user breakdown of the SAME rows, keyed by the ledger's
   * `userId` coerced through `resolveByUserKey` — a regex-safe user id, or
   * the reserved `'system'` bucket for a row with no (or an unsafe) user.
   * The exact shape `OrgUsage.byUser` stores, so the recompute merges it
   * with the in-run per-user totals and `$set`s the result. Reconciles to
   * `totalCostCents` (Σ byUser == Σ bySource == totalCostCents) — both maps
   * are groupings of the same usable rows. Empty `{}` when there are no
   * rows. */
  byUser: Record<string, { costCents: number }>
  /** Whether the ledger held ANY rows for this period. `false` marks a
   * PRE-LEDGER period (out-of-run spend accrued before this ledger
   * shipped, so there is nothing to rebuild from) — the recompute uses
   * this to preserve the existing `bySource` rather than zeroing it.
   * Distinct from "rows summing to zero", which cannot happen (zero-cost
   * events are never written). */
  hasRows: boolean
}

// ── Writes ─────────────────────────────────────────────────────────────

/** Append one out-of-run spend event to the ledger. Insert-only — a
 * ledger row is immutable, so this never updates or upserts. The
 * `(orgId, period)` index is non-unique; many events land in one
 * period.
 *
 * Called best-effort from the accrual path FIRST (before the `OrgUsage`
 * cache increment) — the ledger is the durable source of truth, the
 * counter is the fast cache rebuilt from it. */
/** Refuse a source key that can't become an `OrgUsage.bySource` field name.
 * Callers pass literal sources, so this only ever trips on a buggy or
 * hostile caller: rejected rather than written as a row a recompute
 * couldn't fold in. */
function assertSafeSource(source: string): void {
  if (!isSafeBySourceKey(source)) {
    throw new Error(
      `[outOfRunSpend] refusing to record an unsafe source key "${source}" — ` +
        `only [A-Za-z0-9_-] is allowed (it becomes a Mongo field name on recompute)`,
    )
  }
}

/** The one shape of a ledger row, for every writer. Optional fields are
 * left out, never stored as null: an absent breakdown means "not recorded",
 * which a later reader must be able to tell from "recorded, and empty". */
function ledgerRow(input: OutOfRunSpendInput): Record<string, unknown> {
  assertSafeSource(input.source)
  return {
    orgId: input.orgId,
    period: input.period,
    source: input.source,
    costCents: input.costCents,
    timestamp: input.timestamp,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    ...(input.byModel !== undefined ? { byModel: input.byModel } : {}),
  }
}

export async function recordOutOfRunSpend(input: OutOfRunSpendInput): Promise<void> {
  await OutOfRunSpend.create(ledgerRow(input))
}

/**
 * Append the ledger row for one late charge: a call given up outside a run
 * that the supplier charged anyway. Keyed by our own id for the call, so a
 * lookup retried after a crash finds the row it already wrote and adds no
 * second one. Written before the organization's spend is claimed and
 * increased, so a crash between the two leaves the ledger complete and a
 * recompute restores the spend from it.
 */
export async function recordLateOutOfRunCharge(input: OutOfRunSpendInput & { callId: string }): Promise<void> {
  await OutOfRunSpend.updateOne(
    { lateChargeCallId: input.callId },
    // The schema's id default doesn't run on an upsert.
    { $setOnInsert: { _id: randomUUID(), ...ledgerRow(input), lateChargeCallId: input.callId } },
    { upsert: true },
  )
}

// ── Reads ──────────────────────────────────────────────────────────────

/** Sum the ledger for one `(orgId, period)`, grouped by BOTH `source` and
 * `userId` — the out-of-run half of a recompute. Returns the combined
 * total, the per-source breakdown ready to write onto `OrgUsage.bySource`,
 * the per-user breakdown for `OrgUsage.byUser`, and whether any
 * rows existed (the pre-ledger-period signal).
 *
 * One aggregation, `$match` on the `(orgId, period)` index then a single
 * `$group` on the composite `{ source, userId }` key — so `bySource` and
 * `byUser` are two projections of the SAME one-pass scan, never two
 * queries. In JS, each composite group folds into both maps: `bySource`
 * keyed by `source`, `byUser` keyed by `resolveByUserKey(userId)` (absent
 * or unsafe user → the reserved `system` bucket, so attribution never
 * vanishes). Because a source can now appear across several user groups,
 * both maps accumulate additively. No rows → `{ totalCostCents: 0,
 * bySource: {}, byUser: {}, hasRows: false }`. */
/** One out-of-run spend event as the credit-balance fold consumes it —
 * a plain per-row shape (structurally the fold's `CreditSpendEvent`). */
export interface OutOfRunSpendEvent {
  id: string
  occurredAt: Date
  period: UsagePeriod
  cents: number
}

/**
 * Every out-of-run spend event for an org at or after `since` — the per-EVENT
 * reader the credit-balance fold uses, distinct from the per-period
 * `sumOutOfRunByPeriod` the usage recompute uses. Bounded by `timestamp` so the
 * fold only reads events since the oldest unexpired purchase lot. Lean read on
 * the `(orgId, …)` index, oldest-first.
 */
export async function listForOrgSince(
  orgId: string,
  since: Date,
): Promise<OutOfRunSpendEvent[]> {
  const rows = await OutOfRunSpend.find({ orgId, timestamp: { $gte: since } })
    // Project only what the fold needs — this is on the enforcement hot path
    // for orgs with lots.
    .select({ timestamp: 1, period: 1, costCents: 1 })
    .sort({ timestamp: 1 })
    .lean<
      Array<{ _id: string; timestamp: Date; period: UsagePeriod; costCents: number }>
    >()

  return rows.map((r) => ({
    id: r._id,
    occurredAt: r.timestamp,
    period: r.period,
    cents: r.costCents,
  }))
}

export async function sumOutOfRunByPeriod(
  orgId: string,
  period: UsagePeriod,
): Promise<OutOfRunSpendRollup> {
  const groups = await OutOfRunSpend.aggregate<{
    _id: { source: string; userId: string | null }
    costCents: number
  }>([
    { $match: { orgId, period } },
    {
      $group: {
        _id: { source: '$source', userId: '$userId' },
        costCents: { $sum: '$costCents' },
      },
    },
  ])

  const bySource: Record<string, { costCents: number }> = {}
  const byUser: Record<string, { costCents: number }> = {}
  let totalCostCents = 0
  let usableGroups = 0
  for (const g of groups) {
    const source = g._id.source
    // Skip a group whose source can't be a safe `OrgUsage.bySource` field
    // name — a legacy/corrupt row that predates or bypassed the write
    // guard must not brick the recompute's whole-field `$set`.
    // Dropping it (with a warning) degrades one bad source
    // rather than failing the entire repair. The whole composite group is
    // dropped — including its `byUser` contribution — so the two maps and
    // `totalCostCents` stay mutually reconciled (Σ byUser == Σ bySource ==
    // total); the corrupt spend is excluded wholesale, not silently
    // dropped from one projection while counted in another.
    if (!isSafeBySourceKey(source)) {
      console.warn(
        `[outOfRunSpend] skipping unsafe source key "${source}" for ` +
          `${orgId}/${period} — excluded from the recompute breakdown`,
      )
      continue
    }
    // `userId` is coerced to a safe key (real id or `system`) — a row with
    // no user, or a corrupt one, still lands its spend under `system`
    // rather than being dropped.
    const userKey = resolveByUserKey(g._id.userId)
    bySource[source] = { costCents: (bySource[source]?.costCents ?? 0) + g.costCents }
    byUser[userKey] = { costCents: (byUser[userKey]?.costCents ?? 0) + g.costCents }
    totalCostCents += g.costCents
    usableGroups += 1
  }

  // `hasRows` reflects USABLE rows: if every row for the period had an
  // unsafe source (should never happen), treat it as pre-ledger so the
  // recompute preserves the existing breakdown rather than zeroing it
  // from an all-dropped aggregate.
  return { totalCostCents, bySource, byUser, hasRows: usableGroups > 0 }
}
