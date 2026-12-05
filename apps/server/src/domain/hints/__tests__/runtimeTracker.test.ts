/**
 * HintRuntimeTracker — small state-machine tests (ADR-0007).
 *
 * Locks the contract for the runtime tracker that lives on `AgentContext`:
 *   - `recordFailure` dedups by `fingerprint(error)`; subsequent same-
 *     fingerprint failures (even from different phases) are dropped.
 *   - `drainPending` returns everything queued and clears the queue;
 *     subsequent drains return empty until new failures are recorded.
 *   - The fingerprint set is NOT cleared on drain — once-seen failures
 *     stay deduped for the rest of the run, even after drainage.
 */
import { describe, it, expect } from 'vitest'
import { HintRuntimeTracker, type FailureItem } from '@server/domain/hints/runtimeTracker.js'

function fail(error: string, overrides: Partial<FailureItem> = {}): FailureItem {
  return { phase: 'generation', error, ...overrides }
}

describe('HintRuntimeTracker', () => {
  it('queues a single failure', () => {
    const tracker = new HintRuntimeTracker()
    const ok = tracker.recordFailure(fail('Timeout 30000ms exceeded waiting for selector'))
    expect(ok).toBe(true)
    expect(tracker.pendingCount).toBe(1)
    expect(tracker.seenCount).toBe(1)
  })

  it('dedups same-fingerprint failures', () => {
    const tracker = new HintRuntimeTracker()
    expect(tracker.recordFailure(fail('Timeout 30000ms exceeded waiting for selector'))).toBe(true)
    // Same error, slightly different timeout — fingerprint normalizes
    // Nms so this is the same fingerprint and gets dropped.
    expect(tracker.recordFailure(fail('Timeout 5000ms exceeded waiting for selector'))).toBe(false)
    // Exact duplicate — also dropped.
    expect(tracker.recordFailure(fail('Timeout 30000ms exceeded waiting for selector'))).toBe(false)
    expect(tracker.pendingCount).toBe(1)
    expect(tracker.seenCount).toBe(1)
  })

  it('dedups across different phases when fingerprint matches', () => {
    const tracker = new HintRuntimeTracker()
    expect(tracker.recordFailure(fail('Element not found', { phase: 'generation' }))).toBe(true)
    expect(tracker.recordFailure(fail('Element not found', { phase: 'execution' }))).toBe(false)
    expect(tracker.recordFailure(fail('Element not found', { phase: 'healing' }))).toBe(false)
    expect(tracker.pendingCount).toBe(1)
  })

  it('keeps distinct-fingerprint failures separate', () => {
    const tracker = new HintRuntimeTracker()
    tracker.recordFailure(fail('Element selector ambiguous'))
    tracker.recordFailure(fail('Page navigation timeout'))
    tracker.recordFailure(fail('Network request failed'))
    expect(tracker.pendingCount).toBe(3)
    expect(tracker.seenCount).toBe(3)
  })

  it('drainPending returns everything queued and clears the queue', () => {
    const tracker = new HintRuntimeTracker()
    tracker.recordFailure(fail('error one', { testName: 'test-1' }))
    tracker.recordFailure(fail('error two', { testName: 'test-2' }))
    tracker.recordFailure(fail('error three', { testName: 'test-3' }))

    const drained = tracker.drainPending()
    expect(drained).toHaveLength(3)
    expect(drained.map(f => f.testName)).toEqual(['test-1', 'test-2', 'test-3'])

    expect(tracker.pendingCount).toBe(0)
    // Second drain returns empty.
    expect(tracker.drainPending()).toEqual([])
  })

  it('preserves the seen set across drain — drained failures stay deduped', () => {
    const tracker = new HintRuntimeTracker()
    tracker.recordFailure(fail('persistent error'))
    expect(tracker.drainPending()).toHaveLength(1)
    expect(tracker.pendingCount).toBe(0)

    // Same fingerprint after drain — must NOT re-enter the queue, the
    // tracker has already surfaced this failure once.
    expect(tracker.recordFailure(fail('persistent error'))).toBe(false)
    expect(tracker.pendingCount).toBe(0)
    expect(tracker.seenCount).toBe(1)
  })

  it('preserves FailureItem fields end-to-end through drain', () => {
    const tracker = new HintRuntimeTracker()
    tracker.recordFailure({
      phase: 'execution',
      error: 'something specific went wrong',
      context: 'await page.click("...")',
      testName: 'my-test',
      file: 'tests/my-test.spec.ts',
    })
    const drained = tracker.drainPending()
    expect(drained).toHaveLength(1)
    expect(drained[0]).toEqual({
      phase: 'execution',
      error: 'something specific went wrong',
      context: 'await page.click("...")',
      testName: 'my-test',
      file: 'tests/my-test.spec.ts',
    })
  })
})
