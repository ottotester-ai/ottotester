/**
 * OrgUsage — the per-org-per-period usage counter document.
 *
 * One doc per `(orgId, period)`, `period` being a `YYYY-MM` calendar
 * month. It is the *fast cache* the billing guard reads to
 * decide whether an org is over its tier limits — `RunMetrics`
 * remains the authoritative source of truth, and the superadmin
 * recompute action rebuilds this doc from `RunMetrics` when the cache
 * drifts.
 *
 * Period-keyed by design: a new calendar month resolves to a fresh
 * `(orgId, period)` key, so the doc for the new month is created on
 * the first increment starting at zero. No reset job, no rollover
 * cron — rollover is free.
 *
 * Lives on the OLTP connection (the default mongoose connection),
 * NOT the BI connection. It is transactional billing state read on
 * the run-creation hot path by the phase-3 guard — the same class of
 * data as `OrganizationSettings`, not an analytics rollup like
 * `RunMetrics`. (`RunMetrics`, the analytics rollup it is recomputed
 * from, is the thing that lives on the BI connection.)
 *
 * Increment semantics: every counter moves via a single-document
 * `$inc` upsert (`incrementUsage` in the repository) so concurrent
 * run finalizations for the same org cannot lose updates. The
 * caller's idempotency — not double-counting a re-finalized run —
 * is enforced one layer up by the `TestRun.usageAccountedAt` marker
 * (see `application/spend/recordRunSpend.ts`); this document just
 * accumulates whatever increments it is handed.
 *
 * Currency convention: integer cents, matching the codebase-wide
 * convention (`TokenTracker`, `RunMetrics.totalCostCents`,
 * `TIER_LIMITS.maxMonthlyAgentCostCents`).
 */
import mongoose, { Schema, Document } from 'mongoose'

/** `YYYY-MM` calendar-month period key. Documented as a string type
 * alias so call sites read intentionally; the schema stores a plain
 * string. */
export type UsagePeriod = string

export interface IOrgUsage extends Document<string> {
  _id: string
  /** Owning org. Paired with `period` as the document's natural key. */
  orgId: string
  /** `YYYY-MM` calendar month this counter covers. */
  period: UsagePeriod

  /** Total agent (LLM) spend accrued this period, in integer cents.
   * Accrues for EVERY run by actual spend regardless of outcome.
   * Sourced from `RunMetrics.totalCostCents`, plus out-of-run spend
   * (scanner, proposer) — the
   * summary total includes both run and out-of-run LLM cost. */
  agentCostCents: number

  /** Per-source cost breakdown, in integer cents. Keyed by a
   * `source` string — today `'scanner'` and `'proposer'`, the two
   * out-of-run LLM operations whose spend never produces a
   * `RunMetrics` row. Data-driven (keyed by a `source` parameter,
   * exactly like `RunMetrics.byAgent`), NOT hardcoded per-source
   * fields, so a new out-of-run source needs no schema change.
   *
   * Optional + additive: absent on every doc created before
   * this feature; a dotted `$inc` path (`bySource.scanner.costCents`)
   * materializes the nested path on the first out-of-run increment, so
   * no migration is needed. `Schema.Types.Mixed` (not a Mongoose `Map`)
   * is required for that dotted `$inc` to work — a `Map` would reject
   * the path-style update.
   *
   * The per-source breakout UI is a fast-follow; this captures the
   * historical data now so the breakout has it when the UI ships. The
   * summary total (`agentCostCents`) surfaces immediately via the
   * existing Usage / Billing views — see `usageView.ts`. */
  bySource?: Record<string, { costCents: number }>

  /** Per-user cost breakdown, in integer cents. Keyed by the
   * triggering user's stable, regex-safe `_id` — never an email (an email
   * key is silently dropped by the map-key guard, the exact bug this
   * breakdown is built to avoid). Every user-driven LLM dollar is attributable to
   * whoever triggered it: the in-run path keys on
   * `RunMetrics.triggeredByUserId`, the out-of-run path on the ledger's
   * `userId`. Spend with no human trigger (scheduler / CI / pipeline /
   * proposer-backfill) accrues under the reserved key `'system'` — never
   * silently dropped (the UI renders it "System / automated" in a later
   * slice). The `'system'` literal is regex-safe and can't collide with a
   * 24-hex ObjectId.
   *
   * Same storage decision as `bySource`: `Schema.Types.Mixed` (NOT a
   * Mongoose `Map`) with `default: undefined`, so the dotted `$inc`
   * (`byUser.<userId>.costCents`) materializes the nested path on first
   * use and the field stays absent on every doc created before this
   * feature — additive, no migration. Growth is period-scoped: `byUser`
   * grows with the distinct triggering users PER `(orgId, period)`,
   * bounded by an org's active users that month and reset with the period,
   * exactly like `bySource`. */
  byUser?: Record<string, { costCents: number }>

  /** Count of runs whose execution began this period — authoring +
   * replay combined. The fair-use run allowance (`maxMonthlyRuns`)
   * is checked against this. */
  runCount: number

  /** Subset of `runCount`: authoring (discovery) runs. An authoring
   * run is the one that consumes against the test-script count
   * dimension. Tracked separately so the period's authoring vs
   * replay split is visible without re-deriving from `RunMetrics`. */
  authoringRunCount: number

  /** Subset of `runCount`: replay runs. Replays do NOT consume the
   * test-script count — they are governed by cost + the fair-use
   * run allowance. Tracked for the same visibility reason. */
  replayCount: number

  /** Audit. `createdAt` is when the period's doc was first created
   * (first increment of the month); `updatedAt` bumps on every
   * increment / recompute. */
  createdAt: Date
  updatedAt: Date
}

const OrgUsageSchema = new Schema<IOrgUsage>(
  {
    _id: { type: String, required: true },
    orgId: { type: String, required: true },
    period: { type: String, required: true },

    // All four counters default to 0 so a doc materialized by the
    // first `$inc` upsert of a period reads cleanly even before the
    // `$inc` is applied, and so a recompute that finds no runs writes
    // an explicit zeroed doc rather than a doc with absent fields.
    agentCostCents: { type: Number, required: true, default: 0 },
    runCount: { type: Number, required: true, default: 0 },
    authoringRunCount: { type: Number, required: true, default: 0 },
    replayCount: { type: Number, required: true, default: 0 },

    // Per-source out-of-run cost breakdown. `Schema.Types.Mixed`
    // with `default: undefined` — NOT a Mongoose `Map`: the repository
    // increments it with a dotted `$inc` path (`bySource.scanner.costCents`)
    // and only a `Mixed` subtree accepts that path-style update, creating
    // the nested object on the first out-of-run increment. Additive +
    // optional: `default: undefined` leaves the field absent on every
    // doc created before this feature (and on docs that only ever see
    // in-run accounting), so existing data is untouched and no migration
    // is required. The summary total still lands on `agentCostCents`
    // alongside this breakdown.
    bySource: { type: Schema.Types.Mixed, default: undefined },

    // Per-user cost breakdown. Same storage decision as
    // `bySource`: `Schema.Types.Mixed` with `default: undefined` — NOT a
    // Mongoose `Map` — because the repository increments it with a dotted
    // `$inc` path (`byUser.<userId>.costCents`) that only a `Mixed` subtree
    // accepts, materializing the nested object on the first user-attributed
    // increment. Additive + optional: absent on every doc created before
    // this feature, so existing data is untouched and no migration is
    // required. Keys are regex-safe user `_id`s (or the reserved `'system'`
    // bucket for unattributed spend), guaranteed safe by `resolveByUserKey`
    // upstream so a `.`/`$` can never reach the dotted `$inc` path.
    byUser: { type: Schema.Types.Mixed, default: undefined },
  },
  { timestamps: true, collection: 'orgUsage' },
)

// `(orgId, period)` is the document's natural key — at most one doc
// per org per month. Unique so the `$inc` upsert in the repository
// is race-safe: two concurrent first-increments for the same
// `(orgId, period)` resolve to one insert + one update, never two
// docs.
OrgUsageSchema.index({ orgId: 1, period: 1 }, { unique: true })

export const OrgUsage = mongoose.model<IOrgUsage>('OrgUsage', OrgUsageSchema)
