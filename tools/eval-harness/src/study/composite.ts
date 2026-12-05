/**
 * Composite formula for trial scoring.
 *
 * `composite = audit_score × pass_rate × test_count / cost_cents`
 *
 * Interpretation: "quality × output volume, normalized by spend." A
 * trial that produces 3 high-quality, high-pass-rate tests for 10
 * cents scores higher than one that produces the same 3 tests for
 * 100 cents.
 *
 * Edge cases:
 *   - `cost_cents === 0` (suite-mode runs that never invoke an LLM, or
 *     legacy runs without cost capture) → composite undefined.
 *     Dividing by zero would produce Infinity which corrupts CSV
 *     sorting; surfacing `undefined` is honest about "no signal."
 *   - `test_count === 0` (no tests generated) → composite 0. The
 *     trial produced nothing of value regardless of audit score.
 *   - Any input undefined → composite undefined.
 *
 * The formula is deliberately simple. Downstream analysts can
 * re-derive a different composite from the raw fields in `summary.csv`
 * (audit_score, pass_rate, test_count, cost_cents are all surfaced
 * individually).
 */
export interface CompositeInputs {
  auditScore?: number
  passRate?: number
  testCount?: number
  costCents?: number
}

export function composite({
  auditScore,
  passRate,
  testCount,
  costCents,
}: CompositeInputs): number | undefined {
  if (
    auditScore === undefined ||
    passRate === undefined ||
    testCount === undefined ||
    costCents === undefined
  ) {
    return undefined
  }
  if (testCount === 0) return 0
  if (costCents === 0) return undefined
  return (auditScore * passRate * testCount) / costCents
}
