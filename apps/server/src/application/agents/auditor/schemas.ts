/**
 * Shared zod schema fragments for auditor stages.
 *
 * Per ADR 0014, every per-stage auditor scores its dimensions on a
 * uniform integer 0-4 scale. Before extraction this constraint was
 * declared inline at every dimension field across both auditor prompt
 * modules (~8 occurrences total). Centralizing the constraint here
 * means a future change to the scale or the integer-ness invariant is
 * a single edit, AND ensures no per-stage schema drifts to a subtly
 * different range. New per-stage auditors (healer, analyzer) should
 * import from here rather than redeclaring.
 */
import { z } from 'zod'

/** Integer in [0, 4]. The shared range every audit dimension uses
 * per ADR 0014's V&V framing — same scale across stages so dashboards
 * can render distributions uniformly. */
export const AUDIT_SCORE_SCHEMA = z.number().int().min(0).max(4)

/** A score as `runJudge` returns it that can be saved: a whole number from
 * 0 to 4, the range `AUDIT_SCORE_SCHEMA` declares. The shared judge has
 * already read a number sent as text, so anything else is missing, out of
 * range, a fraction, or not a number. `runJudge` keeps an answer that
 * failed its schema, so every stage checks its scores with this before
 * saving them: an unreadable score is never saved as 0. */
export function isReadableScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4
}

/** True when every named score of a judge's answer is readable. */
export function hasReadableScores<T extends object>(item: T, fields: ReadonlyArray<keyof T>): boolean {
  return fields.every(f => isReadableScore(item[f]))
}
