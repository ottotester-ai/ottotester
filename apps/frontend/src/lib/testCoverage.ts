/**
 * Shared Test Coverage display vocabulary.
 *
 * The Proposed tab's Scripted bar reads its tooltip from here, and
 * every coverage pill (the strip, the Requirements covered and Defects
 * covered cards) reads one threshold-to-color rule. The dashboard no
 * longer has a Test Coverage card: its number is the second line of
 * Requirements covered, whose tooltip lives in `issueCoverage.ts`.
 *
 * The bar's label is "Scripted" and the brand name is "OttoTester"; the
 * code identifiers around the data stay
 * `candidateCoverage` (brand rule: only displayed strings change).
 */

/** Threshold cutoffs for the coverage pills, in one place so a future
 * tuning PR changes one line. `good` and above → success/green;
 * `warn` up to `good` → warning/amber; below `warn` → destructive/red. */
export const COVERAGE_THRESHOLDS = { good: 80, warn: 50 } as const

/** Tooltip for the Proposed tab's Scripted bar. The bar counts proposed
 * tests with a script in this variant; a plan alone does not count. It is
 * named "Scripted", not "Coverage", because coverage on the dashboard
 * means requirements with a passing test, and the tooltip points there. */
export const TEST_COVERAGE_TOOLTIP =
  "Scripted counts the proposed tests that have a test script in this variant, out of all of them. A proposed test with only a plan and no script isn't counted yet. For how many requirements have a passing test, see Requirements covered on the dashboard."

/** Map a 0-100 percent to its soft status tone. Single source of truth for
 * the threshold → color mapping. */
export function coverageTone(pct: number): 'statusOk' | 'statusWarn' | 'statusBad' {
  if (pct >= COVERAGE_THRESHOLDS.good) return 'statusOk'
  if (pct >= COVERAGE_THRESHOLDS.warn) return 'statusWarn'
  return 'statusBad'
}
