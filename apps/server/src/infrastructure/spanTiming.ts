/**
 * spanTiming — how long a piece of work took, measured one way.
 *
 * Two modules report durations into the per-agent rollup: the agent span
 * helpers, which time a whole agent phase, and the embed chokepoint,
 * which times its own call because it has no agent phase to be timed by.
 * They must agree on two rules that are easy to get subtly different:
 *
 *   - **Measure on a monotonic clock.** `Date.now()` can step backwards
 *     on an NTP correction. A generator phase runs for ten minutes, so
 *     that is a real if rare risk, and a negative duration on an
 *     operator's report is nonsense.
 *   - **Never report a measured duration as zero.** The rollup spells
 *     "nobody measured this" as `0`, and the drill-down renders it as a
 *     dash. A span that genuinely opened and closed inside one
 *     millisecond therefore has to round UP, or measured work is
 *     reported as unmeasured — the exact confusion to avoid.
 *
 * A bare file at the infrastructure root, like `pathSafety.ts`, for the
 * same reason: it is a rule shared by two modules, and a copy in each is
 * how the two drift. (A first pass did ship the copy.)
 */

/**
 * A mark to measure from, in milliseconds since an arbitrary origin.
 *
 * Meaningful ONLY as a difference — never as a timestamp, never
 * persisted, never compared against a wall clock.
 */
export function monotonicNowMs(): number {
  return performance.now()
}

/**
 * Milliseconds elapsed since a {@link monotonicNowMs} mark, floored at 1.
 *
 * Returns `undefined` when there is no mark, which is how a caller says
 * it never measured — distinct from measuring a very fast one.
 */
export function elapsedSinceMark(startedAtMs: number | undefined): number | undefined {
  if (startedAtMs === undefined) return undefined
  return Math.max(1, Math.round(monotonicNowMs() - startedAtMs))
}
