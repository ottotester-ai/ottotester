/**
 * `evictionScore` tests.
 *
 * `evictionScore` is the eviction-ordering score `enforceCap` and
 * `purgeInactiveHints` sort by. It layers the efficacy multiplier on
 * top of the confirmation/recency `computeScore`, gated by the
 * `HINT_EFFICACY_RERANK` shadow-mode flag.
 *
 * Two behaviors are load-bearing and locked here:
 *   - flag OFF (default): `evictionScore` === `computeScore` exactly —
 *     eviction order is plain `computeScore` order;
 *   - flag ON: a proven-ineffective hint sorts BELOW a merely-old one,
 *     and a proven-effective hint is protected.
 *
 * `computeScore` itself (the recency-decay math) is exercised
 * transitively; only the efficacy layering is new and tested here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { IHint } from '@server/db/models/Hint.js'
import { computeScore, evictionScore } from '@server/domain/hints/hintMatchers.js'

/** Build an IHint stub carrying just the fields the scoring functions
 * read: confirmation/failure counts, the recency timestamp, and the
 * efficacy counters. */
function makeHint(overrides: {
  confirmationCount?: number
  failureCount?: number
  lastConfirmedAt?: Date
  effectiveCount?: number
  adoptedCount?: number
}): IHint {
  return {
    confirmationCount: 1,
    failureCount: 0,
    lastConfirmedAt: new Date(),
    ...overrides,
  } as unknown as IHint
}

const FLAG = 'HINT_EFFICACY_RERANK'

describe('evictionScore', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env[FLAG]
  })

  afterEach(() => {
    if (saved === undefined) delete process.env[FLAG]
    else process.env[FLAG] = saved
  })

  describe('shadow mode — flag OFF (default)', () => {
    it('equals computeScore exactly when the flag is unset', () => {
      delete process.env[FLAG]
      // Pin `lastConfirmedAt` so the two `computeScore` reads (one
      // inside `evictionScore`, one in the assertion) see an identical
      // recency input — `computeScore`'s decay term reads `Date.now()`,
      // so a fresh `new Date()` would differ sub-millisecond between
      // the two calls and break a strict `toBe`.
      const fixedConfirmedAt = new Date('2026-01-01T00:00:00Z')
      for (const counts of [
        { confirmationCount: 10, failureCount: 0, effectiveCount: 100, adoptedCount: 100 },
        { confirmationCount: 5, failureCount: 2, effectiveCount: 0, adoptedCount: 100 },
        { confirmationCount: 1, failureCount: 0, effectiveCount: 0, adoptedCount: 0 },
      ]) {
        const hint = makeHint({ ...counts, lastConfirmedAt: fixedConfirmedAt })
        // Efficacy counters present but inert — flag-off ignores them.
        // Tolerant compare absorbs the few-µs gap between the two
        // independent `Date.now()` reads in the decay term.
        expect(evictionScore(hint)).toBeCloseTo(computeScore(hint), 6)
      }
    })

    it('equals computeScore when the flag is explicitly falsy', () => {
      process.env[FLAG] = 'false'
      const hint = makeHint({
        confirmationCount: 8,
        lastConfirmedAt: new Date('2026-01-01T00:00:00Z'),
        effectiveCount: 0,
        adoptedCount: 100, // proven-ineffective — would matter if flag were on
      })
      expect(evictionScore(hint)).toBeCloseTo(computeScore(hint), 6)
    })

    it('does NOT reorder a proven-ineffective hint vs an old-but-unproven one with the flag off', () => {
      delete process.env[FLAG]
      const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
      // `aged`: old but no heal track record. computeScore lower (decay).
      const aged = makeHint({
        confirmationCount: 10,
        lastConfirmedAt: sixtyDaysAgo,
        effectiveCount: 0,
        adoptedCount: 0,
      })
      // `ineffective`: fresh, well-confirmed, but proven-ineffective.
      const ineffective = makeHint({
        confirmationCount: 10,
        lastConfirmedAt: new Date(),
        effectiveCount: 0,
        adoptedCount: 100,
      })
      // Flag off: ordering follows raw computeScore — the fresh hint
      // (no recency decay) outscores the aged one regardless of efficacy.
      expect(evictionScore(ineffective)).toBeGreaterThan(evictionScore(aged))
    })
  })

  describe('flag ON — efficacy-aware eviction', () => {
    beforeEach(() => {
      process.env[FLAG] = 'true'
    })

    it('sinks a proven-ineffective hint below a merely-old, unproven one', () => {
      const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
      // `aged`: old, no heal track record → multiplier 1.0 (neutral).
      const aged = makeHint({
        confirmationCount: 10,
        lastConfirmedAt: sixtyDaysAgo,
        effectiveCount: 0,
        adoptedCount: 0,
      })
      // `ineffective`: fresh, well-confirmed, but proven-ineffective →
      // multiplier < 1 pushes its score down.
      const ineffective = makeHint({
        confirmationCount: 10,
        lastConfirmedAt: new Date(),
        effectiveCount: 0,
        adoptedCount: 100,
      })
      // Flag on: the proven-ineffective hint should now score LOWER,
      // so eviction (ascending score) evicts it first.
      expect(evictionScore(ineffective)).toBeLessThan(evictionScore(aged))
    })

    it('protects a proven-effective hint (multiplier > 1 raises its score)', () => {
      const base = {
        confirmationCount: 6,
        failureCount: 0,
        lastConfirmedAt: new Date(),
      }
      const unproven = makeHint({ ...base, effectiveCount: 0, adoptedCount: 0 })
      const effective = makeHint({ ...base, effectiveCount: 100, adoptedCount: 100 })
      // Same computeScore base; efficacy lifts the proven-effective one.
      expect(evictionScore(effective)).toBeGreaterThan(evictionScore(unproven))
    })

    it('leaves an unproven cold-start hint at its computeScore (multiplier 1.0)', () => {
      const hint = makeHint({
        confirmationCount: 4,
        effectiveCount: 0,
        adoptedCount: 0,
      })
      // Neutral cold-start hint → multiplier 1.0 → no change. Compared
      // at 6-digit precision: the two scores each sample the clock for
      // recency decay, so a 10-digit tolerance flaked on loaded CI for
      // a sub-nanosecond drift. 6 digits still rigorously proves "no
      // change" from the 1.0 multiplier.
      expect(evictionScore(hint)).toBeCloseTo(computeScore(hint), 6)
    })

    it('scales a positive computeScore by a factor in (0.5, 1.5)', () => {
      const hint = makeHint({
        confirmationCount: 10,
        failureCount: 0,
        lastConfirmedAt: new Date(),
        effectiveCount: 3,
        adoptedCount: 7,
      })
      const base = computeScore(hint)
      const scored = evictionScore(hint)
      expect(scored).toBeGreaterThan(base * 0.5)
      expect(scored).toBeLessThan(base * 1.5)
    })
  })
})
