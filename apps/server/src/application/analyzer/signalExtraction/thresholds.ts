/**
 * Threshold rules for the 5F signal extractor.
 *
 * Pure functions — given a set of `FailureObservation`s, return
 * the fingerprints that pass at least one rule, along with which
 * rule fired. The extractor's main loop uses this to decide
 * which observations promote to `StateSignal`s versus which
 * stay in the "below threshold" bucket.
 *
 * The rules are deliberately conservative — false positives in
 * Stage 1 mean noisy Stage-2 LLM calls and noisy operator
 * triage. A failing fingerprint that doesn't qualify yet stays
 * latent; it'll trip when the pattern repeats. False negatives
 * (a real pattern that takes one extra run to surface) are
 * cheaper than false positives.
 */

import type {
  FailureObservation,
  ThresholdRule,
  ThresholdsConfig,
} from './types.js'
import { DEFAULT_THRESHOLDS } from './types.js'
import { computeFingerprint } from './fingerprint.js'

/** Resolve the threshold config for a variant. Today this just
 * returns the built-in defaults; the AppSettings cascade
 * (`doc > env > built-in`) lands with 5F.2 when the LLM Stage 2
 * starts consuming the same config and operators need a knob
 * to tune false-positive rates per-variant. For Stage 1 the
 * defaults are sufficient. */
export function resolveThresholds(_variantId: string): ThresholdsConfig {
  return DEFAULT_THRESHOLDS
}

/** Per-fingerprint qualification result. */
export interface FingerprintQualification {
  fingerprint: string
  qualifiedBy: ThresholdRule
  basisRunIds: string[]
  basisTestCaseIds: string[]
  observationCount: number
}

/** Run the three threshold rules against a set of failure
 * observations. Returns one entry per fingerprint that qualified
 * (across ALL rules — a fingerprint stays in the result list at
 * most once, tagged with whichever rule promoted it first).
 *
 * Observations should already be filtered to NON-negative-intent
 * tests by the caller — this function does not re-check intent.
 *
 * The function is a pure projection over its input — no I/O, no
 * Date.now() reads. The caller is responsible for filtering
 * observations to the right time window before passing them in.
 * That keeps the function unit-testable without time
 * mocking. */
export function evaluateThresholds(
  observations: FailureObservation[],
  thresholds: ThresholdsConfig = DEFAULT_THRESHOLDS,
): FingerprintQualification[] {
  // Group observations by fingerprint so the three rules can
  // operate over the grouped buckets. Compute fingerprints once.
  const byFingerprint = new Map<string, FailureObservation[]>()
  for (const obs of observations) {
    const fp = computeFingerprint({
      variantId: obs.variantId,
      entity: obs.entity,
      state: obs.state,
      targetAction: obs.targetAction,
      errorText: obs.errorText,
    })
    const existing = byFingerprint.get(fp)
    if (existing) {
      existing.push(obs)
    } else {
      byFingerprint.set(fp, [obs])
    }
  }

  const results: FingerprintQualification[] = []

  for (const [fingerprint, group] of byFingerprint) {
    const ruleAndBasis = qualifyGroup(group, thresholds)
    if (ruleAndBasis) {
      results.push({
        fingerprint,
        qualifiedBy: ruleAndBasis.qualifiedBy,
        basisRunIds: ruleAndBasis.basisRunIds,
        basisTestCaseIds: ruleAndBasis.basisTestCaseIds,
        observationCount: group.length,
      })
    }
  }

  return results
}

/** Apply the three rules to one fingerprint's observation
 * group. Returns the first rule that fires, or null if none
 * do. Rule ordering reflects strongest-signal-first: a
 * recurring-across-runs match implies a more durable pattern
 * than a frequency-within-window match. */
function qualifyGroup(
  group: FailureObservation[],
  thresholds: ThresholdsConfig,
): { qualifiedBy: ThresholdRule; basisRunIds: string[]; basisTestCaseIds: string[] } | null {
  // Rule 1: recurring-across-runs — same fingerprint, ≥N distinct
  // runs. Caller has already filtered to the recurring-window.
  const distinctRuns = new Set(group.map(g => g.runId))
  const distinctTestCases = new Set(group.map(g => g.testCaseId))
  if (distinctRuns.size >= thresholds.recurringRunsMin) {
    return {
      qualifiedBy: 'recurring-across-runs',
      basisRunIds: [...distinctRuns],
      basisTestCaseIds: [...distinctTestCases],
    }
  }

  // Rule 2: cross-test-within-run — ≥N distinct test cases in
  // ONE run. We can detect this even when distinctRuns.size === 1.
  const perRunTestCounts = new Map<string, Set<string>>()
  for (const obs of group) {
    let bucket = perRunTestCounts.get(obs.runId)
    if (!bucket) {
      bucket = new Set()
      perRunTestCounts.set(obs.runId, bucket)
    }
    bucket.add(obs.testCaseId)
  }
  for (const [runId, tests] of perRunTestCounts) {
    if (tests.size >= thresholds.crossTestsMin) {
      return {
        qualifiedBy: 'cross-test-within-run',
        basisRunIds: [runId],
        basisTestCaseIds: [...tests],
      }
    }
  }

  // Rule 3: frequency-within-window — total observations ≥N
  // within the lookback window. Caller already filtered to the
  // frequency-window. Note: this can fire on a single run with
  // many observations of the same fingerprint, which is fine —
  // ≥N (entity, targetAction) hits is a real signal regardless
  // of distribution.
  if (group.length >= thresholds.frequencyMin) {
    return {
      qualifiedBy: 'frequency-within-window',
      basisRunIds: [...distinctRuns],
      basisTestCaseIds: [...distinctTestCases],
    }
  }

  return null
}

/** Filter observations to the lookback window relevant for a
 * given rule. Pure function — `now` is parameterized so tests
 * can pass deterministic times.
 *
 * Returns two arrays: `forRecurring` (within
 * recurringRunsWindowDays) and `forFrequency` (within
 * frequencyWindowDays). The two windows differ by default
 * (14 vs 30 days) so the caller can run the right rule against
 * the right subset. */
export function partitionByWindow(
  observations: FailureObservation[],
  now: Date,
  thresholds: ThresholdsConfig = DEFAULT_THRESHOLDS,
): { forRecurring: FailureObservation[]; forFrequency: FailureObservation[] } {
  const nowMs = now.getTime()
  const recurringCutoff = nowMs - thresholds.recurringRunsWindowDays * 24 * 60 * 60 * 1000
  const frequencyCutoff = nowMs - thresholds.frequencyWindowDays * 24 * 60 * 60 * 1000
  const forRecurring: FailureObservation[] = []
  const forFrequency: FailureObservation[] = []
  for (const obs of observations) {
    const t = obs.runFinishedAt.getTime()
    if (t >= recurringCutoff) forRecurring.push(obs)
    if (t >= frequencyCutoff) forFrequency.push(obs)
  }
  return { forRecurring, forFrequency }
}
