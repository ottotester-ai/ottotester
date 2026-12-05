/**
 * Stage-1 signal extractor for the 5F analyzer feedback loop.
 *
 * Pure orchestrator: take failure observations + existing hint
 * state for a variant, return new signals + evidence
 * attachments. No I/O — the caller (the periodic sweeper, the
 * post-run hook) is responsible for reading observations and
 * existing hints from the database and persisting the result.
 *
 * Splitting the orchestration this way keeps the load-bearing
 * logic unit-testable without database mocks; the tests in
 * `__tests__/extractor.test.ts` pass plain arrays and assert
 * plain return values.
 *
 * ## Pipeline
 *
 *   1. Filter observations to non-negative-intent only.
 *   2. Partition by lookback window (recurring vs frequency).
 *   3. Evaluate threshold rules; produce qualifying fingerprints.
 *   4. For each qualifying fingerprint:
 *      a. If a DISMISSED hint matches by fingerprint → suppress.
 *      b. If an ACTIVE hint matches by fingerprint OR by
 *         overlapping (variantId, entity, state, hintKind) scope
 *         → emit `EvidenceAttachmentProposal` for that hint.
 *      c. Otherwise → emit `StateSignal`.
 *   5. Return both lists + the suppressed/below-threshold
 *      fingerprints for observability.
 *
 * ## What's deferred (5F.2)
 *
 *   - Stage 2's LLM synthesis refines the tentative `hintKind`
 *     classification this extractor assigns.
 *   - Stage 2 also writes the `proposalStatus: 'proposed'` Hint
 *     row from the StateSignal. Stage 1 doesn't write anything
 *     to Mongo — it's a pure function.
 */

import type {
  FailureObservation,
  ExtractionResult,
  StateSignal,
} from './types.js'
import type { HintKind, IHint } from '@server/db/models/Hint.js'
import { DEFAULT_THRESHOLDS } from './types.js'
import { computeFingerprint, classifyFailureType, normalizeError } from './fingerprint.js'
import { evaluateThresholds, partitionByWindow, resolveThresholds } from './thresholds.js'

/** A view of an existing Hint that's relevant to extraction.
 * Stripped to just the fields the matching logic needs. The
 * caller's repository layer projects from full IHint to this
 * shape before passing in. */
export interface HintForMatching {
  _id: string
  variantId: string
  proposalStatus?: IHint['proposalStatus']
  fingerprint?: string
  hintKind?: HintKind
  /** From the structured-extraction work — used for
   * overlapping-scope match when fingerprints aren't present
   * on legacy hints. */
  entity?: string
  state?: string
}

/** Output when the extractor wants the caller to attach evidence
 * to an existing hint instead of proposing a new one. */
export interface EvidenceAttachmentProposal {
  hintId: string
  fingerprint: string
  hintKind: HintKind
  basisRunIds: string[]
  matchReason: 'exact-fingerprint' | 'overlapping-scope'
}

export interface ExtractInput {
  variantId: string
  /** All failure observations the caller wants the extractor
   * to consider. Caller is responsible for filtering to
   * observations for this variant. */
  observations: FailureObservation[]
  /** Existing hints on this variant relevant to matching —
   * `proposalStatus` ∈ {'active', 'dismissed'} are the only
   * ones that affect Stage-1 dedup. The caller's repository
   * passes both kinds in; the extractor sorts them. */
  existingHints: HintForMatching[]
  /** Current time, for window partitioning. Parameterized so
   * tests pass deterministic times. */
  now: Date
}

/** Stage 1 entry point. */
export function extractSignals(input: ExtractInput): ExtractionResult & {
  attachments: EvidenceAttachmentProposal[]
} {
  const thresholds = resolveThresholds(input.variantId)
  const dismissed: HintForMatching[] = []
  const active: HintForMatching[] = []
  for (const hint of input.existingHints) {
    if (hint.proposalStatus === 'dismissed') dismissed.push(hint)
    // 'active' OR undefined (legacy hints default to active per
    // schema default) both qualify as "active for matching".
    if (hint.proposalStatus === 'active' || hint.proposalStatus === undefined) active.push(hint)
  }

  // 1. Filter out negative-intent observations. They intentionally
  //    exercise rejection paths; their "failures" are the test
  //    passing.
  const filtered = input.observations.filter(o => o.intent !== 'negative')

  // 2. Partition by window. For Stage 1's threshold evaluation we
  //    run the rules against the larger window (frequency, 30
  //    days default) since `evaluateThresholds` doesn't itself
  //    re-filter — it just applies the rules to whatever is
  //    handed in.
  const { forRecurring, forFrequency } = partitionByWindow(filtered, input.now, thresholds)

  // Each rule sees a different window. Run them separately and
  // merge the qualifying fingerprints — keep the strongest rule
  // win per fingerprint.
  const recurringResults = evaluateThresholds(forRecurring, thresholds)
  const frequencyResults = evaluateThresholds(forFrequency, thresholds)

  // Merge: for each fingerprint, prefer the stronger rule
  // (recurring > cross-test > frequency). Window discipline:
  //   - recurring-across-runs + cross-test-within-run can only
  //     come from `recurringResults` (14-day window default).
  //     If a fingerprint had its qualifying runs span >14 days,
  //     it should NOT pretend to be "recurring-across-runs"
  //     just because the 30-day window catches them — the
  //     design's intent is that recurring means "recent".
  //   - frequency-within-window can ONLY come from
  //     `frequencyResults` filtered to the frequency rule —
  //     so we drop the recurring/cross-test wins that
  //     evaluateThresholds incidentally produced from the
  //     wider dataset.
  const merged = new Map<string, (typeof recurringResults)[number]>()
  for (const r of recurringResults) {
    const existing = merged.get(r.fingerprint)
    if (!existing || ruleStrength(r.qualifiedBy) > ruleStrength(existing.qualifiedBy)) {
      merged.set(r.fingerprint, r)
    }
  }
  for (const r of frequencyResults) {
    if (r.qualifiedBy !== 'frequency-within-window') continue
    const existing = merged.get(r.fingerprint)
    if (!existing || ruleStrength(r.qualifiedBy) > ruleStrength(existing.qualifiedBy)) {
      merged.set(r.fingerprint, r)
    }
  }

  // Single pass over the in-window observations to (a) collect
  // distinct fingerprints we saw and (b) keep one representative
  // observation per fingerprint for the signal payload. Avoids
  // the previous O(Q*N) hash recomputation where the qualifying
  // loop did `filtered.find(...)` per fingerprint with a nested
  // computeFingerprint on every candidate.
  //
  // All observations of the same fingerprint share the same
  // (entity, state, targetAction) by construction (the
  // fingerprint hashes those), so any one is representative for
  // the signal's metadata.
  const fingerprintToSample = new Map<string, FailureObservation>()
  for (const obs of forFrequency) {
    const fp = computeFingerprint({
      variantId: obs.variantId,
      entity: obs.entity,
      state: obs.state,
      targetAction: obs.targetAction,
      errorText: obs.errorText,
    })
    if (!fingerprintToSample.has(fp)) {
      fingerprintToSample.set(fp, obs)
    }
  }

  // "Below threshold" fingerprints — observed in the window but
  // didn't qualify. Surfaced for the sweeper's log so operators
  // can see what's brewing.
  const belowThresholdFingerprints: string[] = []
  for (const fp of fingerprintToSample.keys()) {
    if (!merged.has(fp)) belowThresholdFingerprints.push(fp)
  }

  // 4. For each qualifying fingerprint:
  //    a. Dismissed match → suppress.
  //    b. Active hint match → evidence attachment.
  //    c. Otherwise → new StateSignal.
  const signals: StateSignal[] = []
  const attachments: EvidenceAttachmentProposal[] = []
  const attachedToExistingHintIds: string[] = []
  const suppressedFingerprints: string[] = []

  for (const qualification of merged.values()) {
    const sampleObs = fingerprintToSample.get(qualification.fingerprint)
    if (!sampleObs) continue // shouldn't happen

    const tentativeHintKind = classifyTentativeHintKind(sampleObs)

    // 4a. Dismissed by fingerprint?
    if (dismissed.some(h => h.fingerprint === qualification.fingerprint)) {
      suppressedFingerprints.push(qualification.fingerprint)
      continue
    }

    // 4b. Active operator hint match?
    const activeMatch = findActiveMatch(active, {
      fingerprint: qualification.fingerprint,
      variantId: input.variantId,
      entity: sampleObs.entity,
      state: sampleObs.state,
      hintKind: tentativeHintKind,
    })
    if (activeMatch) {
      attachments.push({
        hintId: activeMatch.hint._id,
        fingerprint: qualification.fingerprint,
        hintKind: tentativeHintKind,
        basisRunIds: qualification.basisRunIds,
        matchReason: activeMatch.reason,
      })
      attachedToExistingHintIds.push(activeMatch.hint._id)
      continue
    }

    // 4c. New signal.
    signals.push({
      fingerprint: qualification.fingerprint,
      variantId: input.variantId,
      hintKind: tentativeHintKind,
      entity: sampleObs.entity,
      state: sampleObs.state,
      targetAction: sampleObs.targetAction,
      normalizedError: normalizeError(sampleObs.errorText),
      basisRunIds: qualification.basisRunIds,
      basisTestCaseIds: qualification.basisTestCaseIds,
      qualifiedBy: qualification.qualifiedBy,
      observationCount: qualification.observationCount,
    })
  }

  return {
    signals,
    attachments,
    attachedToExistingHintIds,
    suppressedFingerprints,
    belowThresholdFingerprints,
  }
}

/** Numeric strength for the three rules, used when merging
 * results from the two window partitions. */
function ruleStrength(rule: 'recurring-across-runs' | 'cross-test-within-run' | 'frequency-within-window'): number {
  if (rule === 'recurring-across-runs') return 3
  if (rule === 'cross-test-within-run') return 2
  return 1
}

/** Tentative `hintKind` classification — conservative; Stage 2's
 * LLM refines.
 *
 *   - wasConsumed marker present → 'state-precondition'
 *     (healer fast-path already classified this as needing a
 *     fixture).
 *   - failure-type ∈ {duplicate-key, unique-conflict} →
 *     'fresh-data-needed' (the value is single-use).
 *   - everything else → 'app-bug-suspected' (Stage 2 can
 *     re-classify into pool-exhaustion, etc., once we feed
 *     pool dataLineage to the extractor in 5E.2). */
function classifyTentativeHintKind(obs: FailureObservation): HintKind {
  if (obs.wasConsumed) return 'state-precondition'
  const ft = classifyFailureType(obs.errorText)
  if (ft === 'duplicate-key' || ft === 'unique-conflict') return 'fresh-data-needed'
  return 'app-bug-suspected'
}

/** Two-path matching: exact-fingerprint first (the strict
 * dedup), then overlapping-scope by (variantId, entity, state,
 * hintKind). Returns the winning hint + which path matched. */
function findActiveMatch(
  active: HintForMatching[],
  signal: {
    fingerprint: string
    variantId: string
    entity?: string
    state?: string
    hintKind: HintKind
  },
): { hint: HintForMatching; reason: 'exact-fingerprint' | 'overlapping-scope' } | null {
  // Exact-fingerprint path — strongest match.
  const exact = active.find(h => h.fingerprint === signal.fingerprint)
  if (exact) return { hint: exact, reason: 'exact-fingerprint' }

  // Overlapping-scope path — same (variantId, entity, state,
  // hintKind) tuple even if fingerprint differs. Catches "same
  // finding under different framing": a Stage-2 LLM might have
  // labeled an analyzer-synthesized hint with one wording,
  // while the operator-pinned hint uses different prose for
  // the same scope. Both need the same evidence.
  //
  // ALL four components must match for the overlap to be safe.
  // Skip when any of them is absent — too loose to be useful
  // and a category mistake (an "entity:undefined" matches
  // everything, which is the opposite of what we want).
  if (!signal.entity || !signal.state) return null

  const overlap = active.find(
    h =>
      h.variantId === signal.variantId &&
      h.entity === signal.entity &&
      h.state === signal.state &&
      h.hintKind === signal.hintKind,
  )
  if (overlap) return { hint: overlap, reason: 'overlapping-scope' }

  return null
}
