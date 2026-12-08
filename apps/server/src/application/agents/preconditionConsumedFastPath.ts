/**
 * Healer fast-path classifier for precondition-consumed failures.
 *
 * The healer's normal LLM classification can mistakenly diagnose
 * "test ran fine yesterday, fails today" as value-drift or selector-
 * staleness when the actual cause is "the test's precondition was
 * consumed by a prior run" — newsletter subscription only works
 * once per email, signup rejects duplicate usernames, promo codes
 * burn after redemption.
 *
 * This module is a HIGH-PRECISION-LOW-RECALL classifier that runs
 * BEFORE the healer's LLM. When it fires, the healer skips the LLM
 * entirely, marks the failing TestCase with `wasConsumed: true`,
 * and writes an operator-readable diagnosis. The next planner run
 * reads `wasConsumed` as detection layer #4 (the "run history"
 * layer) and re-plans the test with a state fixture instead of
 * inline setup.
 *
 * When the fast-path does NOT fire, control passes to the normal
 * LLM healer with zero behavior change — the fast-path is a
 * sieve, not a replacement.
 *
 * ## Two-signal AND contract
 *
 * Both signals must fire for `precondition-consumed` to be the
 * classification:
 *
 *   - Signal A: a status code consistent with a uniqueness-conflict
 *     rejection (HTTP 409, 422, or 400 paired with a duplicate
 *     hint) appears in the error context. Implemented as a string
 *     match against the failure's `error` field, since Playwright
 *     error messages typically surface the network response status.
 *     A richer probe of the network-response detail would land in
 *     a future slice.
 *
 *   - Signal B: a textual pattern consistent with duplicate-key /
 *     already-exists / taken / unique-constraint rejection appears
 *     in the error context (visible page text, API response body,
 *     or Playwright error message — all flow through `error`).
 *
 * Two-signal AND keeps the precision high: any 409 reachable by
 * the trace (Signal A alone) could be a stale background request;
 * any "already exists" string alone could be unrelated assertion
 * text. Both together is the tight signal we want.
 *
 * ## Negative-intent exemption
 *
 * If the failing test has `intent: 'negative'`, the fast-path
 * DOES NOT fire — regardless of signal strength. Negative tests
 * intentionally exercise rejection paths; a 409 on a duplicate-
 * rejection test IS the test passing. The LLM classifier has the
 * context to distinguish "expected rejection that fired wrongly"
 * from "expected rejection that didn't fire at all".
 */

import type { TestIntent } from '@server/db/models/TestPlan.js'

/** Outcome of the fast-path classifier. */
/** The decline reason of a heal attempt whose test used up its setup:
 * this fast-path's catch, or the healer AI's `preconditionConsumed`
 * answer. The heal loop reports these apart from tests the healer
 * couldn't fix. */
export const PRECONDITION_CONSUMED_DECLINE = 'precondition-consumed'

/** A decline's reason when a used-up setup couldn't be marked: an
 * ordinary decline, so it is reported and drawn on like any other. */
export const USED_UP_SETUP_UNMARKED =
  "The test's setup was used up by an earlier run, but the test couldn't be marked, so its next plan won't know to make its data new."

export type PreconditionConsumedClassification =
  | {
      /** Both signals fired AND the test is not intent='negative'.
       * Caller should skip the LLM healer for this failure. */
      classification: 'precondition-consumed'
      /** Explanation showing both signals + the matched patterns, kept on
       * the heal attempt. The TestCase's marker gets the healer's fixed
       * sentence instead (`USED_UP_SETUP_DIAGNOSIS`). */
      diagnosis: string
      /** The matched substrings, for forensic inspection. */
      signalAMatch: string
      signalBMatch: string
    }
  | {
      /** Either signal absent, OR test is intent='negative'. Caller
       * proceeds with the normal LLM healer. */
      classification: 'fall-through'
      /** Reason this case bypasses the fast-path. Surfaced in the
       * run log so operators / debugging can see why a candidate
       * case didn't qualify. */
      reason: string
    }

/** Input to the fast-path classifier. */
export interface PreconditionConsumedFailureInput {
  /** Full Playwright error text from the failed step. The fast-path
   * matches its signal patterns against this string. */
  error: string
  /** The failing test's planner-assigned intent, when known.
   * Negative-intent failures are exempt regardless of signal
   * strength (see module docstring). Absent → fast-path may fire
   * (the test's intent is unknown; conservative default is to
   * trust the signals). */
  intent?: TestIntent
}

// ── Signal patterns ────────────────────────────────────────────

/** Signal A — status codes consistent with uniqueness-conflict
 * rejection. Matched against the error string. Case-insensitive,
 * word-boundary-anchored to avoid false positives like
 * `port=4090` or `code-409-something`. */
const STATUS_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b409\b/, label: 'HTTP 409 Conflict' },
  { pattern: /\b422\b/, label: 'HTTP 422 Unprocessable' },
  // 400 alone is too broad — admitting it relies on the global
  // Signal-A-AND-Signal-B gate enforced below by `classifyPrecondition-
  // Consumed`, which only returns 'precondition-consumed' when
  // BOTH a status pattern AND a duplicate pattern fire. So a stray
  // 400 in the error text never trips the fast-path on its own;
  // it needs Signal B to corroborate.
  { pattern: /\b400\b/, label: 'HTTP 400 (paired with duplicate hint)' },
  { pattern: /\bConflict\b/i, label: 'response: Conflict' },
  { pattern: /\bUnprocessable Entity\b/i, label: 'response: Unprocessable Entity' },
]

/** Signal B — text patterns consistent with a uniqueness-conflict
 * rejection visible somewhere in the error context. Word
 * boundaries where the pattern would otherwise produce false
 * positives. */
const DUPLICATE_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\balready\s+exists?\b/i, label: '"already exists"' },
  { pattern: /\balready\s+subscribed\b/i, label: '"already subscribed"' },
  { pattern: /\balready\s+registered\b/i, label: '"already registered"' },
  { pattern: /\balready\s+(taken|in\s+use)\b/i, label: '"already taken / in use"' },
  // "username/email/etc taken" — bounded by 1-3 words between
  // a noun-like word and "taken" to avoid matching "taken from".
  { pattern: /\b(username|email|name|code|handle|alias|address)\s+(?:is\s+)?(?:already\s+)?taken\b/i, label: '"<field> taken"' },
  { pattern: /\bduplicate\s+(key|entry|email|username|record)\b/i, label: '"duplicate key/entry"' },
  { pattern: /\bunique\s+constraint\b/i, label: '"unique constraint"' },
  // Postgres "duplicate key value violates unique constraint"
  { pattern: /violates?\s+unique\s+constraint/i, label: '"violates unique constraint"' },
  // MongoDB E11000
  { pattern: /\bE11000\b/, label: '"E11000 duplicate key"' },
  // Generic — "<thing> with X already exists" / "X is already in use"
  { pattern: /\bcannot\s+be\s+(re-?used|repeated)\b/i, label: '"cannot be reused"' },
  { pattern: /\bone[- ]time\s+(code|use|token)\b.*\b(used|consumed|invalid|expired)\b/i, label: '"one-time X already used"' },
]

/** Classify a failure against the two-signal fast-path. Pure
 * function — no I/O, no logging. Caller decides what to do with
 * the result. */
export function classifyPreconditionConsumed(
  input: PreconditionConsumedFailureInput,
): PreconditionConsumedClassification {
  // Negative-intent exemption: bail before signal evaluation so
  // the reason carries the right framing for the run log.
  if (input.intent === 'negative') {
    return {
      classification: 'fall-through',
      reason:
        "test intent is 'negative' — uniqueness-conflict failures may be the expected behavior the test verifies; deferring to LLM classification which has the surrounding context",
    }
  }

  const error = input.error
  if (!error || typeof error !== 'string' || error.length === 0) {
    return {
      classification: 'fall-through',
      reason: 'no error text to match against',
    }
  }

  // Signal A — status pattern
  let signalAMatch: { pattern: RegExp; label: string } | null = null
  for (const candidate of STATUS_PATTERNS) {
    if (candidate.pattern.test(error)) {
      signalAMatch = candidate
      break
    }
  }
  if (!signalAMatch) {
    return {
      classification: 'fall-through',
      reason: 'Signal A (status pattern) did not fire — no 409/422/Conflict/Unprocessable in error',
    }
  }

  // Signal B — duplicate-pattern
  let signalBMatch: { pattern: RegExp; label: string } | null = null
  for (const candidate of DUPLICATE_PATTERNS) {
    if (candidate.pattern.test(error)) {
      signalBMatch = candidate
      break
    }
  }
  if (!signalBMatch) {
    return {
      classification: 'fall-through',
      reason: 'Signal B (duplicate-pattern) did not fire — no duplicate/already-exists/unique-constraint phrasing in error',
    }
  }

  // Both signals fired AND intent isn't 'negative'. High-precision
  // classification: precondition was consumed.
  return {
    classification: 'precondition-consumed',
    diagnosis:
      `Healer classified this failure as a CONSUMED PRECONDITION — the spec is likely correct, but a prior run mutated state in a way that cannot be repeated.\n\n` +
      `  • Signal A (uniqueness-conflict status): ${signalAMatch.label}\n` +
      `  • Signal B (duplicate-pattern text): ${signalBMatch.label}\n\n` +
      `Recommended remediation: re-plan this test with a state fixture so the precondition is re-established before each run. The planner will read the wasConsumed marker on the next plan and pick up the change automatically.`,
    signalAMatch: signalAMatch.label,
    signalBMatch: signalBMatch.label,
  }
}
