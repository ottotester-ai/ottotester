import { describe, it, expect } from 'vitest'
import {
  extractSignals,
  type HintForMatching,
} from '@server/application/analyzer/signalExtraction/extractor.js'
import { computeFingerprint } from '@server/application/analyzer/signalExtraction/fingerprint.js'
import type { FailureObservation } from '@server/application/analyzer/signalExtraction/types.js'

const NOW = new Date('2026-05-26T00:00:00Z')

const obs = (overrides: Partial<FailureObservation> = {}): FailureObservation => ({
  variantId: 'v1',
  runId: 'r1',
  runFinishedAt: NOW,
  testCaseId: 'tc1',
  entity: 'subscription',
  state: 'subscribed',
  targetAction: 'subscribe',
  errorText: 'Email already subscribed',
  ...overrides,
})

const fp = (o: FailureObservation) =>
  computeFingerprint({
    variantId: o.variantId,
    entity: o.entity,
    state: o.state,
    targetAction: o.targetAction,
    errorText: o.errorText,
  })

describe('extractSignals — happy paths', () => {
  it('returns a signal when ≥2 distinct runs share a fingerprint and no existing hint covers it', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals).toHaveLength(1)
    expect(result.signals[0]!.fingerprint).toBe(fp(o1))
    expect(result.signals[0]!.qualifiedBy).toBe('recurring-across-runs')
    expect(result.signals[0]!.hintKind).toBe('fresh-data-needed') // unique-conflict bucket
    expect(result.attachments).toHaveLength(0)
    expect(result.suppressedFingerprints).toHaveLength(0)
  })

  it('classifies wasConsumed observations as state-precondition (overrides failure-type heuristic)', () => {
    const o1 = obs({ runId: 'r1', wasConsumed: true, errorText: 'Email already subscribed' })
    const o2 = obs({ runId: 'r2', wasConsumed: true, errorText: 'Email already subscribed' })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals[0]!.hintKind).toBe('state-precondition')
  })

  it('classifies non-conflict failure as app-bug-suspected', () => {
    const o1 = obs({ runId: 'r1', errorText: 'Timeout waiting for selector .foo' })
    const o2 = obs({ runId: 'r2', errorText: 'Timeout waiting for selector .foo' })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals[0]!.hintKind).toBe('app-bug-suspected')
  })
})

describe('extractSignals — negative-intent filtering', () => {
  it('skips negative-intent observations entirely', () => {
    const o1 = obs({ runId: 'r1', intent: 'negative' })
    const o2 = obs({ runId: 'r2', intent: 'negative' })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
    expect(result.belowThresholdFingerprints).toHaveLength(0)
  })

  it('partial negative — only positives count toward threshold', () => {
    // Two runs but one is negative-intent — should NOT qualify
    // recurring (only one positive observation remains).
    const o1 = obs({ runId: 'r1', intent: 'happy-path' })
    const o2 = obs({ runId: 'r2', intent: 'negative' })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
  })
})

describe('extractSignals — dismissed-hint suppression', () => {
  it('suppresses a qualifying signal when a dismissed hint shares its fingerprint', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })
    const targetFp = fp(o1)

    const dismissed: HintForMatching = {
      _id: 'h-dismissed',
      variantId: 'v1',
      proposalStatus: 'dismissed',
      fingerprint: targetFp,
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [dismissed],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
    expect(result.suppressedFingerprints).toEqual([targetFp])
    expect(result.attachments).toHaveLength(0)
  })

  it('does NOT suppress a different fingerprint when an unrelated hint is dismissed', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })

    const unrelated: HintForMatching = {
      _id: 'h-other',
      variantId: 'v1',
      proposalStatus: 'dismissed',
      fingerprint: 'unrelated-fp-xxxx',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [unrelated],
      now: NOW,
    })

    expect(result.signals).toHaveLength(1)
  })
})

describe('extractSignals — operator hint precedence (evidence attachment vs new proposal)', () => {
  it('attaches evidence to an existing active hint matched by exact fingerprint', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })
    const targetFp = fp(o1)

    const operatorHint: HintForMatching = {
      _id: 'h-operator',
      variantId: 'v1',
      proposalStatus: 'active',
      fingerprint: targetFp,
      hintKind: 'fresh-data-needed',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [operatorHint],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]!.hintId).toBe('h-operator')
    expect(result.attachments[0]!.matchReason).toBe('exact-fingerprint')
    expect(result.attachedToExistingHintIds).toEqual(['h-operator'])
  })

  it('attaches evidence to an active hint matched by overlapping scope (different fingerprint, same entity/state/hintKind)', () => {
    const o1 = obs({ runId: 'r1', errorText: 'already exists' })
    const o2 = obs({ runId: 'r2', errorText: 'already exists' })

    // Operator hint has DIFFERENT fingerprint but same scope.
    // Stage 1 should treat this as the same finding under
    // different framing.
    const operatorHint: HintForMatching = {
      _id: 'h-operator',
      variantId: 'v1',
      proposalStatus: 'active',
      fingerprint: 'unrelated-fp-aaaa',
      hintKind: 'fresh-data-needed',
      entity: 'subscription',
      state: 'subscribed',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [operatorHint],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]!.matchReason).toBe('overlapping-scope')
  })

  it('does NOT attach to an active hint when entity or state is missing from the signal (overlap requires both)', () => {
    const o1 = obs({ runId: 'r1', entity: undefined, errorText: 'already exists' })
    const o2 = obs({ runId: 'r2', entity: undefined, errorText: 'already exists' })

    const operatorHint: HintForMatching = {
      _id: 'h-operator',
      variantId: 'v1',
      proposalStatus: 'active',
      // Different fingerprint — only overlap match could trigger.
      fingerprint: 'unrelated-fp-aaaa',
      hintKind: 'fresh-data-needed',
      entity: 'subscription',
      state: 'subscribed',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [operatorHint],
      now: NOW,
    })

    expect(result.attachments).toHaveLength(0)
    expect(result.signals).toHaveLength(1)
  })

  it('exact-fingerprint match wins over overlapping-scope match', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })
    const targetFp = fp(o1)

    const exactMatch: HintForMatching = {
      _id: 'h-exact',
      variantId: 'v1',
      proposalStatus: 'active',
      fingerprint: targetFp,
      hintKind: 'fresh-data-needed',
    }
    const overlapMatch: HintForMatching = {
      _id: 'h-overlap',
      variantId: 'v1',
      proposalStatus: 'active',
      fingerprint: 'different-fp',
      hintKind: 'fresh-data-needed',
      entity: 'subscription',
      state: 'subscribed',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [exactMatch, overlapMatch],
      now: NOW,
    })

    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]!.hintId).toBe('h-exact')
    expect(result.attachments[0]!.matchReason).toBe('exact-fingerprint')
  })

  it('treats hints without proposalStatus as active (legacy back-compat)', () => {
    const o1 = obs({ runId: 'r1' })
    const o2 = obs({ runId: 'r2' })
    const targetFp = fp(o1)

    const legacyHint: HintForMatching = {
      _id: 'h-legacy',
      variantId: 'v1',
      // proposalStatus omitted — schema default is 'active'
      fingerprint: targetFp,
      hintKind: 'fresh-data-needed',
    }

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [legacyHint],
      now: NOW,
    })

    expect(result.attachments).toHaveLength(1)
    expect(result.attachments[0]!.hintId).toBe('h-legacy')
  })
})

describe('extractSignals — window discipline', () => {
  it('two runs >14 days apart do NOT qualify as recurring (would still qualify as frequency if there are enough total observations)', () => {
    // r1 ran 20 days ago, r2 ran today — outside the 14-day
    // recurring window. With only 2 observations total, frequency
    // (≥3) also doesn't qualify.
    const o1 = obs({ runId: 'r1', runFinishedAt: new Date('2026-05-05T00:00:00Z') })
    const o2 = obs({ runId: 'r2', runFinishedAt: NOW })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    // Only o2 is within the 14-day recurring window. So recurring
    // sees just one observation. Frequency window (30 days)
    // sees both — but only 2 observations, below the default
    // threshold of 3. → no signal.
    expect(result.signals).toHaveLength(0)
  })

  it('observations older than 30 days are excluded entirely', () => {
    const o1 = obs({ runId: 'r1', runFinishedAt: new Date('2026-04-01T00:00:00Z') }) // 55 days ago
    const o2 = obs({ runId: 'r2', runFinishedAt: new Date('2026-04-02T00:00:00Z') })

    const result = extractSignals({
      variantId: 'v1',
      observations: [o1, o2],
      existingHints: [],
      now: NOW,
    })

    expect(result.signals).toHaveLength(0)
    expect(result.belowThresholdFingerprints).toHaveLength(0) // out of window → not even "observed"
  })
})

describe('extractSignals — observability', () => {
  it('reports below-threshold fingerprints when a pattern is forming but not yet qualifying', () => {
    const o1 = obs({ runId: 'r1' }) // single observation
    const result = extractSignals({
      variantId: 'v1',
      observations: [o1],
      existingHints: [],
      now: NOW,
    })
    expect(result.belowThresholdFingerprints).toEqual([fp(o1)])
  })

  it('returns empty arrays when there are no observations', () => {
    const result = extractSignals({
      variantId: 'v1',
      observations: [],
      existingHints: [],
      now: NOW,
    })
    expect(result.signals).toEqual([])
    expect(result.attachments).toEqual([])
    expect(result.suppressedFingerprints).toEqual([])
    expect(result.belowThresholdFingerprints).toEqual([])
  })
})
