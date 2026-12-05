/**
 * Failure categorizer — rules-based mapping from an error message string
 * to an `ErrorType` enum value. Used by the results reporter at write time
 * so the dashboard layer can filter and aggregate by
 * failure category without re-parsing raw error text at read time.
 *
 * Design notes:
 * - Rules are evaluated in order; first match wins. This makes the rule
 *   order load-bearing — keep "more specific" patterns before broader
 *   catch-alls (e.g. `network-error` before `navigation-error`, since
 *   a `net::ERR_*` is technically also a navigation failure).
 * - `unknown` is the fallback. We resist the temptation to grow the
 *   enum here for one-off categories — phases B/C should aggregate
 *   `unknown` and surface "this many failures we couldn't classify."
 *   Adding a category in v1 that nothing renders for is dead weight.
 * - v1: test-level only. Step-level errors are not categorized — the
 *   parent test's `errorType` covers the diagnostic. Step granularity
 *   exists for "where did it fail" not "what kind of failure."
 *
 * Rules are exported as a `ReadonlyArray` so tests can iterate them.
 */

export type ErrorType =
  | 'selector-not-found'
  | 'timeout'
  | 'assertion-failure'
  | 'navigation-error'
  | 'network-error'
  | 'unknown'

export interface FailureCategorizationRule {
  pattern: RegExp
  type: ErrorType
}

/**
 * Ordered rules. First-match-wins. Add new rules above `unknown`-bound
 * fallbacks; keep the ordering so the most distinctive substrings
 * win over broader ones.
 *
 * Note: kept verbose deliberately. Tweaking these without test
 * coverage is a load-bearing change — every shift in pattern ordering
 * can re-label thousands of historical rows once aggregation lands.
 */
export const FAILURE_CATEGORIZATION_RULES: ReadonlyArray<FailureCategorizationRule> = [
  // Network-level transport errors come BEFORE navigation/selector
  // patterns — a `net::ERR_NAME_NOT_RESOLVED` triggered inside a
  // `page.goto()` reads as a network failure, not a navigation one.
  { pattern: /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|net::ERR/i, type: 'network-error' },
  // Selector / element-not-found failures (most common Playwright
  // failure shape). Kept before generic timeout because Playwright
  // surfaces selector waits as "Test timeout … waiting for selector".
  { pattern: /locator.*timeout|waiting for selector|target closed|element is not (visible|attached|stable)/i, type: 'selector-not-found' },
  // Generic Playwright timeouts — global or action-level.
  { pattern: /Test timeout of \d+ms exceeded|exceeded timeout|Timeout \d+ms exceeded/i, type: 'timeout' },
  // Expect-style assertions. The catch-all `expected/received` is
  // last in this block so the structured `toBe/toEqual/toContain`
  // patterns win when both match.
  { pattern: /expect\(.*\)\.(toBe|toEqual|toContain|toHaveText|toHaveValue|toBeVisible|toBeHidden|toMatch)/i, type: 'assertion-failure' },
  { pattern: /Expected:\s|Received:\s|expect\(.+\)\.\w+/i, type: 'assertion-failure' },
  // Navigation last in the network-related cluster — only matches
  // when the more-specific network rule didn't already claim it.
  { pattern: /page\.goto|navigation (failed|timeout)|frame was detached/i, type: 'navigation-error' },
]

/**
 * Pure function — given an error message (already truncated or
 * untruncated, both fine), return the first matching `ErrorType` or
 * `'unknown'` if no rule matches.
 *
 * Falsy / empty messages return `'unknown'` — there's no signal to
 * categorize.
 */
export function categorizeFailure(errorMessage: string | null | undefined): ErrorType {
  if (!errorMessage) return 'unknown'
  for (const rule of FAILURE_CATEGORIZATION_RULES) {
    if (rule.pattern.test(errorMessage)) return rule.type
  }
  return 'unknown'
}
