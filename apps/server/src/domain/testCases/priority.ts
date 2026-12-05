/**
 * Test priority inference — the single home for the `P0`–`P3` mapping.
 *
 * Extracted from `dispatcher.ts` (the PlanShredder) when candidate tests
 * became a second consumer: the candidate proposer + repository assign
 * priority the same way the dispatcher does for TestCases. Keeping the mapping
 * in one pure module means the two never drift and nothing is copy-pasted.
 *
 * Heuristic baseline only — name + intent. `TestIntent` and `CandidateTestIntent`
 * are the identical three values, so candidates reuse this as-is. Richer
 * signals a candidate doc may carry (risk / compliance language, role,
 * "must/critical") are deliberately out of scope here; later work can refine.
 */
import type { TestIntent, TestCasePriority } from '@server/db/models/TestPlan.js'

export type { TestIntent, TestCasePriority }

/**
 * Infer a test/candidate priority from its name and intent.
 *
 * `intent` is optional: a candidate may not carry one, and an absent intent
 * falls through to the lowest band, `P3`. The three known kinds map cleanly:
 * `happy-path` → `P0`/`P1`, `negative` → `P1`, `edge-case` → `P2`.
 */
export function inferPriority(
  name: string,
  intent: TestIntent | 'validation' | 'error-handling' | undefined,
): TestCasePriority {
  const nameLower = name.toLowerCase()

  // Legacy stored intents fold into the negative band. Values are
  // not back-filled, and callers on stored data — the candidate priority
  // backfill — re-run this over rows that may still hold `validation` /
  // `error-handling`; without this they would slip to the P3 default
  // instead of pricing as negative (`P1`).
  if (intent === 'validation' || intent === 'error-handling') {
    return 'P1'
  }

  // P0: Core happy-path scenarios
  if (intent === 'happy-path') {
    if (
      nameLower.includes('login') ||
      nameLower.includes('signup') ||
      nameLower.includes('register') ||
      nameLower.includes('checkout') ||
      nameLower.includes('submit') ||
      nameLower.includes('basic') ||
      nameLower.includes('main')
    ) {
      return 'P0'
    }
    return 'P1'
  }

  // P1: Important negative tests (validation + error-handling folded in)
  if (intent === 'negative') {
    return 'P1'
  }

  // P2: Edge cases
  if (intent === 'edge-case') {
    return 'P2'
  }

  // P3: absent/unknown intent.
  return 'P3'
}
