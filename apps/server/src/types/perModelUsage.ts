/**
 * One model's usage and cost, as it is persisted.
 *
 * Two collections in two different databases store this same shape:
 * `runMetrics.byModel` on the BI connection, for spend inside a run, and
 * `outOfRunSpend.byModel` on the OLTP connection, for a scan or a proposal.
 * Both need every field and both need them to mean the same thing, because
 * a reader comparing what a run cost against what a scan cost is comparing
 * these two.
 *
 * **Why it lives here rather than beside either model.** `db/models/` has
 * never imported `db/biModels/` and should not start; the nearest existing
 * shape, `TokenSummaryPerModel`, lives in `application/`, which `db/` may
 * not import upward. `types/` sits at top level for exactly this case. The
 * alternative was two definitions of one persisted shape, which drift, and
 * the field that goes missing is never the one anyone is looking at.
 *
 * This is the PERSISTED shape, deliberately narrower than
 * `TokenSummaryPerModel`. That type also carries the rate-card row the cost
 * was worked out from, which is working state for the pricing function and
 * has no business being written to a collection.
 */

/**
 * Where a cost figure came from.
 *
 * `reported` is what the seller charged. `estimated` is our own arithmetic
 * against the rate card, which is a fallback and is marked as one.
 *
 * A row with NEITHER value is not the same as `estimated`: it was written
 * before we recorded this at all, and a backfill would have to invent an
 * answer it cannot know. Readers show nothing for that case rather than
 * presenting a guess as a fact.
 */
export type CostSource = 'reported' | 'estimated'

/** One model's contribution, keyed in its collection by `provider:model`. */
export interface PerModelUsageRow {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** Tokens spent thinking before answering. A SUBSET of
   * `completionTokens`, never an addition, so totals still reconcile with
   * the bill. Optional: absent on rows written before this was recorded. */
  reasoningTokens?: number
  /** Tokens written into the prompt cache. Zero where the model has no
   * prompt caching. */
  cacheWriteTokens: number
  /** Tokens read from cache. Already counted within `promptTokens` by every
   * provider that reports it; this surfaces the cached subset so a
   * cache-hit ratio can be computed without opening a trace. */
  cacheReadTokens: number
  costCents: number
  /** See {@link CostSource}. Optional because rows written before this
   * was recorded carry no answer. */
  costSource?: CostSource
}
