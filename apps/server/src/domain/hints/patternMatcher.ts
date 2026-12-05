/**
 * Pattern matcher for common errors.
 *
 * This layer catches 80%+ of errors instantly with zero LLM cost.
 * Start with a small set of patterns and expand as we see more error types.
 */

import type { Hint, PatternRuleCategory } from './types.js'
import { fingerprint } from './deduplicator.js'

interface PatternRule {
  pattern: RegExp
  hint: string
  category: PatternRuleCategory
}

/**
 * Pattern rules for common errors.
 * Start small, expand as we observe more patterns.
 */
/** The advice for `browser_run_code_unsafe` errors. Named because a
 * start-up update writes them over the older wording saved hints still
 * hold (`db/migrations/rewriteRunCodeHints.ts`). */
export const RUN_CODE_STATEMENTS_HINT =
  'browser_run_code_unsafe takes a function of the page, not bare statements. Write the code as async (page) => { const x = 1; return x }'
export const RUN_CODE_EXPECT_HINT =
  "browser_run_code_unsafe has no expect(). Return a value instead and check it, e.g. async (page) => (await page.getByRole('alert').count()) > 0"

const RULES: PatternRule[] = [
  // Errors from browser_run_code_unsafe, which takes its code as a
  // function of the page, `async (page) => { ... }`. These are the exact
  // errors the real tool returns; the realRun test beside the hint checks
  // each one and that the advice's own example works.
  {
    // Statements given bare, not inside the function: `const x = 1`
    // gives "Unexpected token 'const'".
    pattern: /Unexpected token '(const|let|var)'/,
    hint: RUN_CODE_STATEMENTS_HINT,
    category: 'syntax',
  },
  {
    pattern: /Unexpected identifier 'expect'|expect is not defined/,
    hint: RUN_CODE_EXPECT_HINT,
    category: 'syntax',
  },

  // Selector issues
  {
    pattern: /locator.*strict mode.*resolved to \d+ elements/i,
    hint: 'Multiple elements matched. Use more specific selector, or .first()/.nth(n) to pick one.',
    category: 'selector',
  },
  {
    pattern: /locator.*resolved to \d+ elements/i,
    hint: 'Multiple elements matched strict mode locator. Add more specificity or use .first().',
    category: 'selector',
  },

  // Timing issues
  {
    pattern: /timeout.*waiting for selector/i,
    // Never recommend bumping the timeout — a timeout means the
    // test waited for the WRONG thing, and a bigger timeout just makes a
    // broken wait fail slower. Steer to waiting for the right condition.
    hint: 'Element not found in time. Verify the selector matches a real element, then wait for the right condition — assert visibility with expect(locator).toBeVisible() or rely on built-in auto-waiting. Do not increase the timeout.',
    category: 'timing',
  },
  {
    pattern: /waiting for locator.*to be visible/i,
    hint: 'Element not visible in time. Check if element is hidden, in viewport, or needs scroll.',
    category: 'timing',
  },
  {
    pattern: /Timeout \d+ms exceeded/i,
    // See above — wait for a specific condition, don't bump the timeout.
    hint: 'Operation timed out. Wait for a specific condition — a web-first assertion like expect(locator).toBeVisible(), or waitForResponse/waitForURL for the real event — instead of increasing the timeout or adding a fixed wait.',
    category: 'timing',
  },

  // Network/API issues
  {
    pattern: /net::ERR_CONNECTION_REFUSED/,
    hint: 'Server not reachable. Verify app is running and URL is correct.',
    category: 'api',
  },
  {
    pattern: /net::ERR_NAME_NOT_RESOLVED/,
    hint: 'DNS resolution failed. Check the URL hostname is correct.',
    category: 'api',
  },

  // Navigation issues
  {
    pattern: /Navigation failed because page was closed/i,
    hint: 'Page closed during navigation. Ensure no page.close() is called prematurely.',
    category: 'navigation',
  },
  {
    pattern: /page\.goto.*Navigation to .* is interrupted/i,
    hint: 'Navigation was interrupted. Avoid multiple concurrent navigations.',
    category: 'navigation',
  },
]

/**
 * Try to match an error against known patterns.
 * Returns a hint if matched, null otherwise.
 */
export function matchPattern(error: string): Omit<Hint, 'hitCount' | 'createdAt'> | null {
  for (const rule of RULES) {
    if (rule.pattern.test(error)) {
      return {
        text: rule.hint,
        category: rule.category,
        source: 'pattern',
        errorFingerprint: fingerprint(error),
      }
    }
  }
  return null
}

/**
 * Check if an error matches any known pattern.
 */
export function hasPatternMatch(error: string): boolean {
  return RULES.some(rule => rule.pattern.test(error))
}

/**
 * Get all pattern rules (for debugging/testing).
 */
export function getPatternRules(): readonly PatternRule[] {
  return RULES
}
