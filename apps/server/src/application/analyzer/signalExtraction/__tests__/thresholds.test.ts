import { describe, it, expect } from 'vitest'
import {
  evaluateThresholds,
  partitionByWindow,
} from '@server/application/analyzer/signalExtraction/thresholds.js'
import { DEFAULT_THRESHOLDS } from '@server/application/analyzer/signalExtraction/types.js'
import type { FailureObservation } from '@server/application/analyzer/signalExtraction/types.js'

const baseObs = (overrides: Partial<FailureObservation> = {}): FailureObservation => ({
  variantId: 'v1',
  runId: 'r1',
  runFinishedAt: new Date('2026-05-26T00:00:00Z'),
  testCaseId: 'tc1',
  entity: 'subscription',
  state: 'subscribed',
  targetAction: 'subscribe',
  errorText: 'Email already subscribed',
  ...overrides,
})

describe('evaluateThresholds', () => {
  describe('rule: recurring-across-runs (≥2 distinct runs, default)', () => {
    it('one-off flake does NOT qualify (single run, single test)', () => {
      const obs = [baseObs({ runId: 'r1', testCaseId: 'tc1' })]
      expect(evaluateThresholds(obs)).toHaveLength(0)
    })

    it('same fingerprint in 2 distinct runs qualifies via recurring-across-runs', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r2', testCaseId: 'tc1' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('recurring-across-runs')
      expect(result[0]!.basisRunIds.sort()).toEqual(['r1', 'r2'])
    })

    it('same fingerprint in 3 distinct runs qualifies (all runs listed)', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r2', testCaseId: 'tc1' }),
        baseObs({ runId: 'r3', testCaseId: 'tc1' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('recurring-across-runs')
      expect(result[0]!.basisRunIds.sort()).toEqual(['r1', 'r2', 'r3'])
    })

    it('respects custom threshold (recurringRunsMin=3)', () => {
      const obs = [
        baseObs({ runId: 'r1' }),
        baseObs({ runId: 'r2' }),
      ]
      // 2 runs, but custom threshold is 3 — should NOT qualify
      // via recurring rule. Could still qualify via others
      // (frequency), let's check: 2 occurrences, default
      // frequency threshold is 3, so no. Result: no qualification.
      expect(evaluateThresholds(obs, { ...DEFAULT_THRESHOLDS, recurringRunsMin: 3 }))
        .toHaveLength(0)
    })
  })

  describe('rule: cross-test-within-run (≥2 distinct test cases in one run)', () => {
    it('two distinct tests in the same run sharing a fingerprint qualifies', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc2' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('cross-test-within-run')
      expect(result[0]!.basisTestCaseIds.sort()).toEqual(['tc1', 'tc2'])
      expect(result[0]!.basisRunIds).toEqual(['r1'])
    })

    it('same test repeated within one run does NOT qualify cross-test-within-run', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc1' }), // same test
      ]
      // distinctRuns=1 (not enough for recurring),
      // distinctTestsInRun=1 (not enough for cross-test),
      // observationCount=2 (not enough for frequency default 3).
      expect(evaluateThresholds(obs)).toHaveLength(0)
    })
  })

  describe('rule: frequency-within-window (≥3 occurrences)', () => {
    it('three observations of the same fingerprint qualify via frequency', () => {
      // Three observations, but constructed so neither
      // recurring-across-runs nor cross-test-within-run fires:
      // SAME run, SAME test, three times.
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('frequency-within-window')
      expect(result[0]!.observationCount).toBe(3)
    })

    it('two observations do NOT qualify frequency (below default threshold of 3)', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
      ]
      expect(evaluateThresholds(obs)).toHaveLength(0)
    })
  })

  describe('rule ordering — strongest wins', () => {
    it('prefers recurring-across-runs over frequency when both could fire', () => {
      // 2 runs + 3 observations total → both recurring (2 runs)
      // and frequency (3 obs) qualify. Recurring should win
      // because it's the strongest signal.
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r2', testCaseId: 'tc1' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('recurring-across-runs')
    })

    it('prefers cross-test-within-run over frequency when both could fire', () => {
      // Same run, 2 distinct tests, 3 total observations →
      // cross-test (2 tests) and frequency (3 obs) qualify.
      // Cross-test should win because it's stronger.
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1' }),
        baseObs({ runId: 'r1', testCaseId: 'tc2' }),
        baseObs({ runId: 'r1', testCaseId: 'tc2' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('cross-test-within-run')
    })
  })

  describe('multiple fingerprints in one batch', () => {
    it('emits one result per qualifying fingerprint', () => {
      const obs = [
        // Fingerprint A — qualifies via recurring (2 runs)
        baseObs({ runId: 'r1', testCaseId: 'tc1', errorText: 'already subscribed' }),
        baseObs({ runId: 'r2', testCaseId: 'tc1', errorText: 'already subscribed' }),
        // Fingerprint B — does not qualify (only 1 run, 1 test)
        baseObs({ runId: 'r1', testCaseId: 'tc99', entity: 'order', state: 'paid', errorText: 'order failed' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(1)
      expect(result[0]!.qualifiedBy).toBe('recurring-across-runs')
    })

    it('emits two results when two distinct fingerprints both qualify', () => {
      const obs = [
        baseObs({ runId: 'r1', testCaseId: 'tc1', errorText: 'already subscribed' }),
        baseObs({ runId: 'r2', testCaseId: 'tc1', errorText: 'already subscribed' }),
        baseObs({ runId: 'r1', testCaseId: 'tc99', entity: 'order', state: 'paid', errorText: 'order conflict' }),
        baseObs({ runId: 'r2', testCaseId: 'tc99', entity: 'order', state: 'paid', errorText: 'order conflict' }),
      ]
      const result = evaluateThresholds(obs)
      expect(result).toHaveLength(2)
    })
  })
})

describe('partitionByWindow', () => {
  const now = new Date('2026-05-26T00:00:00Z')

  it('keeps observations within the recurring window (14 days default)', () => {
    const obs = [
      baseObs({ runFinishedAt: new Date('2026-05-25T00:00:00Z') }), // 1 day ago
      baseObs({ runFinishedAt: new Date('2026-05-12T00:00:00Z') }), // 14 days ago — right at the edge
      baseObs({ runFinishedAt: new Date('2026-05-11T00:00:00Z') }), // 15 days ago — outside
    ]
    const result = partitionByWindow(obs, now)
    expect(result.forRecurring).toHaveLength(2)
  })

  it('keeps observations within the frequency window (30 days default)', () => {
    const obs = [
      baseObs({ runFinishedAt: new Date('2026-05-25T00:00:00Z') }), // 1 day
      baseObs({ runFinishedAt: new Date('2026-05-10T00:00:00Z') }), // 16 days
      baseObs({ runFinishedAt: new Date('2026-04-27T00:00:00Z') }), // 29 days — inside
      baseObs({ runFinishedAt: new Date('2026-04-25T00:00:00Z') }), // 31 days — outside
    ]
    const result = partitionByWindow(obs, now)
    expect(result.forFrequency).toHaveLength(3)
  })

  it('returns the same observations in both partitions when they fit both windows', () => {
    const obs = [baseObs({ runFinishedAt: new Date('2026-05-25T00:00:00Z') })]
    const result = partitionByWindow(obs, now)
    expect(result.forRecurring).toEqual(obs)
    expect(result.forFrequency).toEqual(obs)
  })

  it('returns empty arrays when all observations are outside both windows', () => {
    const obs = [baseObs({ runFinishedAt: new Date('2025-01-01T00:00:00Z') })]
    const result = partitionByWindow(obs, now)
    expect(result.forRecurring).toEqual([])
    expect(result.forFrequency).toEqual([])
  })
})
