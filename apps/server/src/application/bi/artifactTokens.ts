/**
 * Per-artifact token capture helpers.
 *
 * The run's `TokenTracker` accumulates token usage monotonically
 * across every agent firing. To attribute LLM spend to ONE artifact
 * (a generated test script, a test plan) we snapshot the tracker's
 * cumulative totals immediately before and after that artifact's
 * producing agent fires, then take the delta.
 *
 * Three call sites use these helpers — the generator (per script, around
 * each generator firing), the healer (per attempt, around each healer
 * firing), and the orchestrator (per plan, around the planner phase) —
 * kept in one place so the snapshot/delta convention can't drift between
 * them.
 *
 * The elapsed-time counterpart lives here too. Cost and time are measured with
 * the SAME bracket on purpose: an artifact's tokens and its duration then
 * describe exactly the same work, retries included, and a reader comparing
 * the two is never comparing different spans.
 */
import type { ArtifactTokenUsage } from '@server/db/biModels/tokenUsage.js'
import type { TokenTracker } from '@server/application/agents/tokenTracker.js'

/** Snapshot the tracker's cumulative token counts as an
 * `ArtifactTokenUsage`. The cache counts come along because the
 * artifact's cost is priced from them: `promptTokens` includes cached
 * input, and without them all of it would be priced as fresh. */
export function snapshotTokens(tracker: TokenTracker): ArtifactTokenUsage {
  const t = tracker.getTotals()
  return {
    promptTokens: t.promptTokens,
    completionTokens: t.completionTokens,
    totalTokens: t.totalTokens,
    cacheReadTokens: t.cachedTokens,
    cacheWriteTokens: t.cacheWriteTokens,
  }
}

/** Token consumption between two snapshots — `after - before`. The
 * tracker is monotonic so the delta is non-negative in practice;
 * `Math.max(0, …)` is defensive against a snapshot ordering mistake
 * surfacing as a nonsensical negative count on a report row. */
export function deltaTokens(
  before: ArtifactTokenUsage,
  after: ArtifactTokenUsage,
): ArtifactTokenUsage {
  return {
    promptTokens: Math.max(0, after.promptTokens - before.promptTokens),
    completionTokens: Math.max(0, after.completionTokens - before.completionTokens),
    totalTokens: Math.max(0, after.totalTokens - before.totalTokens),
    cacheReadTokens: Math.max(0, (after.cacheReadTokens ?? 0) - (before.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, (after.cacheWriteTokens ?? 0) - (before.cacheWriteTokens ?? 0)),
  }
}

/** Wall-clock milliseconds between two marks taken with `Date.now()`.
 *
 * Trivial arithmetic, deliberately given a name and a home next to the
 * token helpers: the point is that all three call sites measure the same
 * way. A site that hand-rolled its own bracket could quietly start (say)
 * excluding retries, and the resulting numbers would still look plausible
 * on a report while no longer being comparable with each other.
 *
 * `Math.max(0, …)` guards a marks-out-of-order mistake surfacing as a
 * negative duration on a report row, mirroring `deltaTokens`. */
export function elapsedMs(startedAtMs: number, endedAtMs: number): number {
  return Math.max(0, endedAtMs - startedAtMs)
}
