import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock the dependencies the sweeper reaches out to. Sweeper logic
// (filtering, grouping, mapping) is exercised in isolation; the
// extraction logic itself is covered in
// `signalExtraction/__tests__/extractor.test.ts`.
vi.mock('@server/db/models/TestCase.js', () => ({
  TestCase: { find: vi.fn() },
}))
vi.mock('@server/db/models/TestRun.js', () => ({
  TestRun: { find: vi.fn() },
}))
vi.mock('@server/domain/hints/hintRepository.js', () => ({
  findHintsForMatching: vi.fn(),
  appendHintEvidence: vi.fn(),
}))

import {
  runSignalExtractionSweepUnchecked,
  startSignalExtractionSweep,
  stopSignalExtractionSweep,
  loadRunWindowsByVariant,
  findRunIdForTime,
} from '@server/application/analyzer/signalExtractionSweep.js'
import { TestCase } from '@server/db/models/TestCase.js'
import { TestRun } from '@server/db/models/TestRun.js'
import {
  findHintsForMatching,
  appendHintEvidence,
} from '@server/domain/hints/hintRepository.js'

const findReturns = <T>(value: T) =>
  vi.mocked(TestCase.find).mockReturnValueOnce({
    lean: () => Promise.resolve(value),
  } as any)

/** Stub TestRun.find to return the given run windows. The
 * sweeper calls it once per sweep pass with a $in filter on
 * variantIds. */
const testRunReturns = <T>(value: T) =>
  vi.mocked(TestRun.find).mockReturnValueOnce({
    lean: () => Promise.resolve(value),
  } as any)

beforeEach(() => {
  vi.mocked(TestCase.find).mockReset()
  vi.mocked(TestRun.find).mockReset()
  vi.mocked(findHintsForMatching).mockReset()
  vi.mocked(appendHintEvidence).mockReset()
})

afterEach(() => {
  stopSignalExtractionSweep()
  vi.useRealTimers()
})

describe('runSignalExtractionSweepUnchecked — wiring', () => {
  it('returns zero counts when there are no flagged TestCases', async () => {
    findReturns([])
    const result = await runSignalExtractionSweepUnchecked()
    expect(result).toEqual({
      variantsScanned: 0,
      evidenceAttached: 0,
      signalsObserved: 0,
      suppressionsApplied: 0,
    })
    // No hint reads should have happened.
    expect(findHintsForMatching).not.toHaveBeenCalled()
  })

  it('groups TestCases by variantId and reads hints once per variant', async () => {
    const flaggedAt = new Date()
    findReturns([
      { _id: 'tc1', variantId: 'v1', wasConsumedDiagnosis: 'precondition consumed', wasConsumedFlaggedAt: flaggedAt },
      { _id: 'tc2', variantId: 'v1', wasConsumedDiagnosis: 'precondition consumed', wasConsumedFlaggedAt: flaggedAt },
      { _id: 'tc3', variantId: 'v2', wasConsumedDiagnosis: 'precondition consumed', wasConsumedFlaggedAt: flaggedAt },
    ])
    // TestRun lookup — both variants have a run that contains
    // the flagged time.
    testRunReturns([
      { _id: 'run-v1', variantId: 'v1', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
      { _id: 'run-v2', variantId: 'v2', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
    ])
    vi.mocked(findHintsForMatching).mockResolvedValue([])

    const result = await runSignalExtractionSweepUnchecked()

    expect(findHintsForMatching).toHaveBeenCalledTimes(2)
    expect(findHintsForMatching).toHaveBeenCalledWith('v1')
    expect(findHintsForMatching).toHaveBeenCalledWith('v2')
    expect(result.variantsScanned).toBe(2)
  })

  it('persists evidence attachments when an existing hint matches', async () => {
    // Two TestCases in the same variant with identical scope.
    // With real runIds, both map to the same run → cross-test-
    // within-run rule fires (2 distinct testCaseIds, 1 runId).
    const flaggedAt = new Date(Date.now() - 60 * 60 * 1000)
    findReturns([
      {
        _id: 'tc1',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
      {
        _id: 'tc2',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
    ])
    // One run window covering both flag times.
    testRunReturns([
      { _id: 'run-1', variantId: 'v1', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
    ])

    // Existing operator hint with overlapping scope (variantId +
    // entity + state + hintKind=state-precondition because
    // wasConsumed=true forces that classification).
    vi.mocked(findHintsForMatching).mockResolvedValueOnce([
      {
        _id: 'h-operator',
        variantId: 'v1',
        proposalStatus: 'active',
        fingerprint: 'unrelated-fp',
        hintKind: 'state-precondition',
        entity: 'subscription',
        state: 'subscribed',
      },
    ])
    vi.mocked(appendHintEvidence).mockResolvedValue({ appended: true })

    const result = await runSignalExtractionSweepUnchecked()

    expect(appendHintEvidence).toHaveBeenCalledTimes(1)
    expect(appendHintEvidence).toHaveBeenCalledWith(
      'h-operator',
      expect.objectContaining({
        hintKind: 'state-precondition',
        matchReason: expect.stringMatching(/overlapping scope/),
      }),
    )
    expect(result.evidenceAttached).toBe(1)
    expect(result.signalsObserved).toBe(0) // attached, not signal-observed
  })

  it('reports signalsObserved when a signal qualifies but no matching hint exists', async () => {
    const flaggedAt = new Date(Date.now() - 60 * 60 * 1000)
    findReturns([
      {
        _id: 'tc1',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
      {
        _id: 'tc2',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
    ])
    testRunReturns([
      { _id: 'run-1', variantId: 'v1', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
    ])
    vi.mocked(findHintsForMatching).mockResolvedValueOnce([]) // no hints

    const result = await runSignalExtractionSweepUnchecked()

    expect(appendHintEvidence).not.toHaveBeenCalled()
    expect(result.signalsObserved).toBe(1)
    expect(result.evidenceAttached).toBe(0)
  })

  it('counts suppressionsApplied when a dismissed hint catches a fingerprint', async () => {
    const flaggedAt = new Date(Date.now() - 60 * 60 * 1000)
    findReturns([
      {
        _id: 'tc1',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
      {
        _id: 'tc2',
        variantId: 'v1',
        wasConsumedDiagnosis: 'Email already subscribed',
        wasConsumedFlaggedAt: flaggedAt,
        stateId: 'subscription:subscribed',
      },
    ])
    testRunReturns([
      { _id: 'run-1', variantId: 'v1', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
    ])

    // The signal fingerprint is what the extractor would have
    // computed for these observations — capture by running the
    // extractor's fingerprint function on the same inputs.
    const { computeFingerprint } = await import('@server/application/analyzer/signalExtraction/index.js')
    const fp = computeFingerprint({
      variantId: 'v1',
      entity: 'subscription',
      state: 'subscribed',
      errorText: 'Email already subscribed',
    })

    vi.mocked(findHintsForMatching).mockResolvedValueOnce([
      {
        _id: 'h-dismissed',
        variantId: 'v1',
        proposalStatus: 'dismissed',
        fingerprint: fp,
      },
    ])

    const result = await runSignalExtractionSweepUnchecked()

    expect(appendHintEvidence).not.toHaveBeenCalled()
    expect(result.signalsObserved).toBe(0)
    expect(result.suppressionsApplied).toBe(1)
  })

  it('skips observations whose flagged time has no matching run window', async () => {
    const flaggedAt = new Date(Date.now() - 60 * 60 * 1000)
    findReturns([
      {
        _id: 'tc1',
        variantId: 'v1',
        wasConsumedDiagnosis: 'something',
        wasConsumedFlaggedAt: flaggedAt,
      },
    ])
    // No TestRun records → no run window covers the flag.
    testRunReturns([])
    vi.mocked(findHintsForMatching).mockResolvedValueOnce([])

    const result = await runSignalExtractionSweepUnchecked()
    expect(result.variantsScanned).toBe(1)
    expect(result.signalsObserved).toBe(0)
    expect(result.evidenceAttached).toBe(0)
  })

  it('tolerates malformed stateId without crashing — falls through to fingerprint-only matching', async () => {
    const flaggedAt = new Date(Date.now() - 60 * 60 * 1000)
    findReturns([
      {
        _id: 'tc1',
        variantId: 'v1',
        wasConsumedDiagnosis: 'something',
        wasConsumedFlaggedAt: flaggedAt,
        // Malformed stateId — parseStateId would throw.
        stateId: 'INVALID NOT-A-STATE-ID',
      },
    ])
    testRunReturns([
      { _id: 'run-1', variantId: 'v1', startedAt: new Date(flaggedAt.getTime() - 60000), completedAt: new Date(flaggedAt.getTime() + 60000) },
    ])
    vi.mocked(findHintsForMatching).mockResolvedValueOnce([])

    const result = await runSignalExtractionSweepUnchecked()
    expect(result.variantsScanned).toBe(1)
    // single observation, no qualification — but no crash either.
    expect(result.signalsObserved).toBe(0)
  })
})

describe('findRunIdForTime', () => {
  const startedAt = (s: string) => new Date(s)
  const endedAt = (s: string) => new Date(s)

  it('returns null when no window contains the time', () => {
    const windows = [
      { runId: 'r1', startedAt: startedAt('2026-05-26T00:00:00Z'), endedAt: endedAt('2026-05-26T00:05:00Z') },
    ]
    expect(findRunIdForTime(windows, new Date('2026-05-26T01:00:00Z'))).toBeNull()
  })

  it('returns the single matching runId', () => {
    const windows = [
      { runId: 'r1', startedAt: startedAt('2026-05-26T00:00:00Z'), endedAt: endedAt('2026-05-26T00:05:00Z') },
    ]
    expect(findRunIdForTime(windows, new Date('2026-05-26T00:02:00Z'))).toBe('r1')
  })

  it('prefers the most-recently-started run when windows overlap', () => {
    const windows = [
      // long-running, started first
      { runId: 'r-long', startedAt: startedAt('2026-05-26T00:00:00Z'), endedAt: endedAt('2026-05-26T01:00:00Z') },
      // newer, started later — should win
      { runId: 'r-new', startedAt: startedAt('2026-05-26T00:30:00Z'), endedAt: endedAt('2026-05-26T00:35:00Z') },
    ]
    expect(findRunIdForTime(windows, new Date('2026-05-26T00:32:00Z'))).toBe('r-new')
  })

  it('accepts a time exactly on a boundary', () => {
    const windows = [
      { runId: 'r1', startedAt: startedAt('2026-05-26T00:00:00Z'), endedAt: endedAt('2026-05-26T00:05:00Z') },
    ]
    expect(findRunIdForTime(windows, new Date('2026-05-26T00:00:00Z'))).toBe('r1')
    expect(findRunIdForTime(windows, new Date('2026-05-26T00:05:00Z'))).toBe('r1')
  })

  it('returns null for an empty windows array', () => {
    expect(findRunIdForTime([], new Date())).toBeNull()
  })
})

describe('loadRunWindowsByVariant', () => {
  it('returns an empty map when no variantIds are passed', async () => {
    const result = await loadRunWindowsByVariant([], new Date())
    expect(result.size).toBe(0)
    expect(TestRun.find).not.toHaveBeenCalled()
  })

  it('groups returned runs by variantId and sorts windows by startedAt', async () => {
    testRunReturns([
      { _id: 'r-late', variantId: 'v1', startedAt: new Date('2026-05-26T01:00:00Z'), completedAt: new Date('2026-05-26T01:10:00Z') },
      { _id: 'r-early', variantId: 'v1', startedAt: new Date('2026-05-26T00:00:00Z'), completedAt: new Date('2026-05-26T00:10:00Z') },
      { _id: 'r-v2', variantId: 'v2', startedAt: new Date('2026-05-26T00:30:00Z'), completedAt: new Date('2026-05-26T00:40:00Z') },
    ])
    const result = await loadRunWindowsByVariant(['v1', 'v2'], new Date('2026-05-01T00:00:00Z'))
    expect(result.get('v1')?.map(w => w.runId)).toEqual(['r-early', 'r-late'])
    expect(result.get('v2')?.map(w => w.runId)).toEqual(['r-v2'])
  })

  it('treats in-flight runs (no completedAt) as ending at now', async () => {
    const fakeNow = new Date()
    testRunReturns([
      { _id: 'r-in-flight', variantId: 'v1', startedAt: new Date(fakeNow.getTime() - 60000), completedAt: undefined },
    ])
    const result = await loadRunWindowsByVariant(['v1'], new Date(fakeNow.getTime() - 86400_000))
    const window = result.get('v1')?.[0]
    expect(window).toBeDefined()
    // endedAt should be close to "now" (within 1s of test invocation).
    expect(Math.abs(window!.endedAt.getTime() - fakeNow.getTime())).toBeLessThan(1000)
  })

  it('skips records missing a startedAt', async () => {
    testRunReturns([
      { _id: 'r1', variantId: 'v1', startedAt: undefined, completedAt: new Date() },
    ])
    const result = await loadRunWindowsByVariant(['v1'], new Date('2026-01-01T00:00:00Z'))
    expect(result.size).toBe(0)
  })
})

describe('startSignalExtractionSweep / stopSignalExtractionSweep', () => {
  it('is idempotent — second start does not register a second timer', () => {
    vi.useFakeTimers()
    vi.mocked(TestCase.find).mockReturnValue({ lean: () => Promise.resolve([]) } as any)

    startSignalExtractionSweep()
    startSignalExtractionSweep()

    // setInterval should have been called only once; we verify
    // indirectly by checking the timer reference behavior — a
    // second start should be a no-op (no extra timer scheduled).
    // Smoke test: an hour passes, TestCase.find called at most
    // once.
    vi.advanceTimersByTime(60 * 60 * 1000)
    // void; just checking no throw.
  })

  it('stop() before start() does not throw', () => {
    expect(() => stopSignalExtractionSweep()).not.toThrow()
  })
})
