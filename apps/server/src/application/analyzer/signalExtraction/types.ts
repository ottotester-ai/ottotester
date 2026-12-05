/**
 * Types for the 5F analyzer Stage-1 signal extraction.
 *
 * Stage 1 is DETERMINISTIC — no LLM, fully unit-testable. It
 * reads run failures, healer `wasConsumed` markers, and existing
 * hint state; it emits `StateSignal[]` for Stage 2 (LLM
 * synthesis, lands with 5F.2) to refine into proposed hints.
 */

import type { HintKind } from '@server/db/models/Hint.js'
import type { TestIntent } from '@server/db/models/TestPlan.js'

/** One failure observation. Stage 1's input rows are aggregated
 * from healer `wasConsumed` markers and from raw run-failure
 * records (TestRun + TestExecution). Each observation carries
 * just enough context to compute a fingerprint and apply
 * thresholds. */
export interface FailureObservation {
  variantId: string
  runId: string
  /** When the run finished. Used by the threshold rules' time
   * windows (last 14 days / 30 days). */
  runFinishedAt: Date
  testCaseId: string
  /** Test name — for display in evidence attachments / signal
   * diagnostics. */
  testName?: string
  /** Healer-classified or planner-declared intent. Negative-intent
   * failures are filtered out by Stage 1. */
  intent?: TestIntent
  /** The error string from the failed step. Stage 1 normalizes
   * this before hashing into the fingerprint, so "already exists"
   * / "already subscribed" / "duplicate key" all collapse into
   * the same fingerprint root. */
  errorText: string
  /** Optional — the entity the failure is about (e.g. 'order',
   * 'subscription'). When known, narrows the fingerprint scope.
   * Today this comes from the wasConsumed marker's diagnosis;
   * the LLM-extracted entity from Stage 2 fills it in for
   * non-wasConsumed paths. */
  entity?: string
  /** Optional — the state being entered (e.g. 'paid',
   * 'subscribed'). Same provenance as `entity`. */
  state?: string
  /** Optional — the action the test was attempting when the
   * failure surfaced (e.g. 'submit-signup', 'apply-promo'). */
  targetAction?: string
  /** Set when the healer's fast-path fired for this failure
   * (Slice 5D). Used as Stage 1's strongest signal — wasConsumed
   * markers are highest-confidence input. */
  wasConsumed?: boolean
}

/** A failure pattern that has passed the threshold rules and is
 * eligible for hint synthesis (Stage 2). Stage 1 attaches enough
 * structure that Stage 2 can write a useful prompt without
 * re-reading raw data. */
export interface StateSignal {
  /** Stable hash of `(variantId, entity, state, failureType,
   * normalizedError, targetAction)`. The deduplication key. */
  fingerprint: string
  /** The variant whose hints this signal would land on. Scope is
   * always per-variant (never cross-variant) in v1. */
  variantId: string
  /** Conservative initial classification — Stage 2 may refine. */
  hintKind: HintKind
  /** Entity component of the fingerprint (when known). */
  entity?: string
  /** State component (when known). */
  state?: string
  /** Action component (when known). */
  targetAction?: string
  /** Normalized error form — the same `errorText` shape that fed
   * the fingerprint hash. Surfaced for Stage 2's prompt so it
   * sees the canonicalized phrasing, not the raw error. */
  normalizedError: string
  /** Run ids that contributed evidence to this signal. Stored on
   * the resulting Hint as `basisRunIds` after Stage 2 + operator
   * approval. */
  basisRunIds: string[]
  /** Test case ids the signal observed. Used for the
   * ">= 2 distinct test cases in one run" threshold rule. */
  basisTestCaseIds: string[]
  /** Which threshold rule promoted this fingerprint from
   * "observed" to "qualifying signal" — captured for operator
   * trust + downstream debugging. */
  qualifiedBy: ThresholdRule
  /** Total observations the extractor saw for this fingerprint
   * within the threshold window. */
  observationCount: number
}

/** Which threshold rule promoted a fingerprint to a signal. The
 * rules are OR'd — any one being true is enough. */
export type ThresholdRule =
  /** Same fingerprint appeared in ≥2 distinct runs within the
   * last 14 days. The strongest cross-run pattern signal. */
  | 'recurring-across-runs'
  /** ≥2 distinct test cases in ONE run hit the same
   * (entity, state, hintKind) tuple. The cross-test-in-one-run
   * pattern signal. */
  | 'cross-test-within-run'
  /** ≥3 observations of the same fingerprint within the last
   * 30 days, regardless of how they're distributed across runs
   * or test cases. The wider-window rule — catches patterns that
   * recur infrequently enough to evade the 14-day recurring rule
   * but accumulate over the month.
   *
   * Note: an earlier draft of this rule was framed as
   * "(entity, targetAction) regardless of fingerprint" to catch
   * wording-drift near-misses. The fingerprint composition
   * already normalizes most cosmetic wording drift (UUIDs,
   * timestamps, large numbers, URL paths are stripped), so the
   * looser grouping turned out to add complexity without
   * appreciable recall. The fingerprint-based rule shipped
   * instead; if Stage 2 surfaces real wording-drift misses,
   * we'll reopen the question with concrete examples. */
  | 'frequency-within-window'

/** The result Stage 1 reports to its caller. Distinguishes new
 * signals (Stage 2 will synthesize hints for these) from evidence
 * attached to existing hints (no parallel proposal). */
export interface ExtractionResult {
  /** Newly qualifying signals — Stage 2 will synthesize a
   * `proposalStatus: 'proposed'` hint for each. */
  signals: StateSignal[]
  /** Existing hints that had analyzer evidence attached on this
   * extraction pass. The IDs let the caller (and the periodic
   * sweeper's log) report progress without re-querying. */
  attachedToExistingHintIds: string[]
  /** Fingerprints that were observed but suppressed because a
   * dismissed hint shares the fingerprint. Logged for
   * observability so operators can see what their dismissals
   * are catching. */
  suppressedFingerprints: string[]
  /** Fingerprints that were observed but did NOT pass any
   * threshold rule yet. Logged for observability — the operator
   * can see "X candidate patterns are below the recurrence
   * threshold; will surface as signals if they repeat." */
  belowThresholdFingerprints: string[]
}

/** Operator-tunable thresholds for the Stage-1 rules. Resolved
 * via the standard `doc > env > built-in` cascade. */
export interface ThresholdsConfig {
  /** Minimum distinct runs in the lookback window that must share
   * a fingerprint for `recurring-across-runs` to fire. Default 2. */
  recurringRunsMin: number
  /** Lookback window in days for `recurring-across-runs`. Default 14. */
  recurringRunsWindowDays: number
  /** Minimum distinct test cases in ONE run hitting the same
   * (entity, state, hintKind) tuple for `cross-test-within-run`
   * to fire. Default 2. */
  crossTestsMin: number
  /** Minimum total occurrences of (entity, targetAction) in the
   * lookback window for `frequency-within-window` to fire.
   * Default 3. */
  frequencyMin: number
  /** Lookback window in days for `frequency-within-window`. Default 30. */
  frequencyWindowDays: number
}

export const DEFAULT_THRESHOLDS: ThresholdsConfig = {
  recurringRunsMin: 2,
  recurringRunsWindowDays: 14,
  crossTestsMin: 2,
  frequencyMin: 3,
  frequencyWindowDays: 30,
}
