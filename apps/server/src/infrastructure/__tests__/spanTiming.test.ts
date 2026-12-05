/**
 * The two rules every duration in the per-agent rollup obeys.
 *
 * Both are easy to get subtly wrong, and both were wrong at least once
 * in the change that introduced them — the floor was missing, and a
 * first pass shipped a second copy of these functions in the embed
 * module, which is precisely how two modules end up disagreeing about
 * what a duration means.
 */
import { describe, it, expect } from 'vitest'
import { monotonicNowMs, elapsedSinceMark } from '@server/infrastructure/spanTiming.js'

describe('elapsedSinceMark', () => {
  it('says nothing when there was no mark', () => {
    // Distinct from measuring a very fast call. `undefined` is the
    // caller admitting it never measured.
    expect(elapsedSinceMark(undefined)).toBeUndefined()
  })

  it('never reports a measured duration as zero', () => {
    // `0` is the rollup's word for "nobody measured this" and renders as
    // a dash. Work that really happened must not describe itself that
    // way just because it was fast.
    expect(elapsedSinceMark(monotonicNowMs())).toBeGreaterThanOrEqual(1)
  })

  it('measures the elapsed time, not just the floor', () => {
    // Guards the opposite failure: a floor that swallowed the real
    // measurement would pass the test above while reporting 1ms for
    // everything.
    expect(elapsedSinceMark(monotonicNowMs() - 5_000)).toBeGreaterThanOrEqual(5_000)
  })

  it('cannot go negative if a mark arrives from the future', () => {
    expect(elapsedSinceMark(monotonicNowMs() + 10_000)).toBeGreaterThanOrEqual(1)
  })
})

describe('monotonicNowMs', () => {
  it('never moves backwards', () => {
    // The reason this is not `Date.now()`: an NTP correction during a
    // ten-minute generator phase would otherwise land in the reported
    // duration, and a backwards step would make it negative.
    const marks = Array.from({ length: 50 }, () => monotonicNowMs())
    for (let i = 1; i < marks.length; i++) {
      expect(marks[i]!).toBeGreaterThanOrEqual(marks[i - 1]!)
    }
  })

  it('is not a wall-clock timestamp, and must never be stored as one', () => {
    // The origin is arbitrary. Pinned so nobody starts persisting it or
    // comparing it against a date.
    expect(monotonicNowMs()).toBeLessThan(Date.now())
  })
})
