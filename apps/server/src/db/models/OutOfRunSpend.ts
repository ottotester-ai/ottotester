/**
 * OutOfRunSpend — the append-only spend-event ledger for LLM cost that
 * happens OUTSIDE a test run.
 *
 * One immutable row per out-of-run accounting event: the scanner and
 * the candidate proposer today, embeddings once those are accounted.
 * Each row records `(orgId, period, source, costCents, timestamp)` — a
 * durable per-operation record of the spend.
 *
 * Why it exists. In-run spend rebuilds from `RunMetrics` (one rollup
 * per run) when the `OrgUsage` cache drifts; out-of-run spend had NO
 * equivalent source of truth, so a `recomputeOrgPeriodUsage` rebuilt
 * `agentCostCents` from `RunMetrics` alone and clobbered *out* the
 * out-of-run portion of the total (leaving `OrgUsage.bySource` stale
 * and un-reconciled). This ledger is that missing source: recompute
 * sums it (grouped by `source`) to fold the out-of-run total back in
 * and rebuild `bySource`. Parallel to RunMetrics(source-of-truth) →
 * OrgUsage(cache) for in-run spend.
 *
 * Append-only. A new row is written at accrual time for every
 * non-zero out-of-run event; rows are never updated or deleted. That
 * is what makes a recompute able to reproduce the exact figure — the
 * same reason `RunMetrics` rollups are immutable. It is also the seed
 * of the eventual immutable credit-transaction ledger that credit
 * billing plans to use as its long-term accounting source.
 *
 * Lives on the OLTP connection (the default mongoose connection), like
 * `OrgUsage` and `BillingAccount` — transactional billing state, NOT
 * the BI analytics rollup `RunMetrics` lives on. Org-scoped, NOT
 * workspace-scoped: billing/usage is an org-tier concern, so it
 * deliberately does not register through `db/scoped.ts`
 * (`WORKSPACE_ID_FIELD`) — the same call `OrgUsage` and `BillingAccount`
 * make. `orgId` + `period` are the query key (many rows per pair), NOT
 * a unique natural key — this is a log, not a counter.
 *
 * Currency convention: integer cents, matching the codebase-wide
 * convention (`TokenTracker`, `RunMetrics.totalCostCents`,
 * `OrgUsage.agentCostCents`).
 */
import mongoose, { Schema, Document } from 'mongoose'
import { randomUUID } from 'node:crypto'
import type { UsagePeriod } from './OrgUsage.js'
import type { PerModelUsageRow } from '@server/types/perModelUsage.js'

export interface IOutOfRunSpend extends Document<string> {
  _id: string
  /** Owning org of the operation's workspace. */
  orgId: string
  /** `YYYY-MM` calendar month this spend event is bucketed into —
   * derived from `timestamp` by the accrual path, the same period key
   * `OrgUsage` uses so the two reconcile. */
  period: UsagePeriod
  /** The out-of-run source label — `'scanner'` / `'proposer'` today,
   * `'embeddings'` once those are accounted. Grouped on by the recompute to
   * rebuild `OrgUsage.bySource`. Data-driven (a plain string), never a
   * hardcoded per-source branch — a new source needs no schema change. */
  source: string
  /** The spend for this one event, in integer cents. Always > 0 — the
   * accrual path early-outs on a zero cost, so a zero-cost row is never
   * written. */
  costCents: number
  /** The acting user, when known. Optional; feeds the per-user usage
   * breakdown. Callers such as the scan route and the proposer
   * transport pass it when a user started the work, and it is absent
   * otherwise. Recording it lets the `byUser` recompute rebuild from
   * the same ledger. */
  userId?: string
  /** What the spend was actually made of, keyed by `provider:model`.
   *
   * `costCents` above is the sum of these. The breakdown is here because
   * without it a ledger row can say an org spent 40 cents and cannot say
   * on what: not which model, not how many tokens, not whether the figure
   * came from the seller or from our own arithmetic. A run already records
   * all of that, and there was no reason for a scan to record
   * less.
   *
   * Same shape and same key as `runMetrics.byModel`, so the two are
   * directly comparable. Optional: rows written before this carry only
   * the total, and no backfill can recover a breakdown that was never
   * kept. */
  byModel?: Record<string, PerModelUsageRow>

  /** When the out-of-run operation happened — the accrual timestamp the
   * `period` was derived from. Kept as a real `Date` (not just the
   * period string) so a future finer-grained rollup (per-day, per-user)
   * can bucket without re-accruing. */
  timestamp: Date

  /** Set on a late charge, a call given up outside a run that the supplier
   * charged anyway: our own id for that call. Unique, so a retried lookup
   * finds the row it already wrote instead of adding a second. Its amount
   * is the supplier's, reported in `byModel` with no token counts. */
  lateChargeCallId?: string

  /** Audit — when the ledger row was written. Equals `timestamp` in the
   * common case (accounting runs at the tail of the operation). */
  createdAt: Date
  updatedAt: Date
}

const OutOfRunSpendSchema = new Schema<IOutOfRunSpend>(
  {
    _id: { type: String, default: () => randomUUID() },
    orgId: { type: String, required: true },
    period: { type: String, required: true },
    source: { type: String, required: true },
    // `min: 1` enforces the "always > 0" contract at the schema level —
    // the accrual path early-outs on a zero/negative cost, so a valid
    // event is always >= 1¢. Rejecting a non-positive row keeps a bad
    // insert from muddying the recompute's reconciliation later.
    costCents: { type: Number, required: true, min: 1 },
    // Optional — absent on rows written without a known user. No
    // default; the field stays absent
    // rather than materializing a null.
    userId: { type: String },
    // `Mixed` because the keys are model specs and vary per row,
    // matching how `runMetrics.byModel` is declared. `default: undefined`
    // so a row with no breakdown stays absent rather than materializing
    // an empty object that reads as "we looked and there were no models".
    byModel: { type: Schema.Types.Mixed, default: undefined },
    timestamp: { type: Date, required: true },
    lateChargeCallId: { type: String },
  },
  { timestamps: true, collection: 'outOfRunSpend' },
)

// `(orgId, period)` is the recompute's query key — it reads every row
// for one org+period and groups by `source`. NOT unique: this is an
// append-only log with many rows per pair, not a per-period counter
// like `OrgUsage`. The compound index makes the recompute's scan a
// covered range read rather than a collection scan.
OutOfRunSpendSchema.index({ orgId: 1, period: 1 })

// One row per late charge, so a retried lookup can never append twice.
// Partial: every ordinary row has no call id.
OutOfRunSpendSchema.index(
  { lateChargeCallId: 1 },
  { name: 'late_charge_call_id_unique', unique: true, partialFilterExpression: { lateChargeCallId: { $type: 'string' } } },
)

export const OutOfRunSpend = mongoose.model<IOutOfRunSpend>(
  'OutOfRunSpend',
  OutOfRunSpendSchema,
)
