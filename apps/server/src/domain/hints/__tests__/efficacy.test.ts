/**
 * Tests for the hint-efficacy module — the pure primitives in
 * `domain/hints/efficacy.ts`:
 *   - `efficacyWeight` — the Beta-smoothed [0,1] rate: cold start
 *     (0/0 → prior mean, not NaN), smoothing (a tiny 2/2 is not 1.0),
 *     convergence (a well-sampled hint tends toward its raw rate);
 *   - the α / β prior resolvers and `efficacyPriorMean`;
 *   - `classifyHint` — the sample-size floor and the prior cut point;
 *   - `adoptionRate` — adopted / injected;
 *   - `efficacyMultiplier` / `resolveEfficacyRerankEnabled` — the
 *     retrieval re-rank surface.
 *
 * The α / β defaults (3 / 3) are load-bearing — a wrong default would
 * silently change the prior for every hint that consumes this.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  efficacyWeight,
  efficacyPriorMean,
  classifyHint,
  adoptionRate,
  adoptionRateForPhase,
  deriveHintEfficacy,
  efficacyMultiplier,
  resolveEfficacyPriorAlpha,
  resolveEfficacyPriorBeta,
  resolveEfficacyRerankEnabled,
  DEFAULT_EFFICACY_PRIOR_ALPHA,
  DEFAULT_EFFICACY_PRIOR_BETA,
  EFFICACY_MULTIPLIER_MIN,
  EFFICACY_MULTIPLIER_MAX,
  EFFICACY_RATED_MIN_ADOPTIONS,
} from '@server/domain/hints/efficacy.js'

const ENV_KEYS = ['HINT_EFFICACY_PRIOR_ALPHA', 'HINT_EFFICACY_PRIOR_BETA'] as const

describe('efficacyWeight', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) saved[k] = process.env[k]
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('cold start: an unrated 0/0 hint yields the prior mean 0.5 at the default 3/3 prior', () => {
    // (0 + 3) / (0 + 3 + 3) = 0.5
    expect(efficacyWeight({ effectiveCount: 0, adoptedCount: 0 })).toBe(0.5)
  })

  it('cold start: treats missing counters the same as 0/0', () => {
    expect(efficacyWeight({})).toBe(0.5)
  })

  it('smoothing: a 2-effective / 2-adopted hint scores ~0.625, not the over-confident raw 1.0', () => {
    // (2 + 3) / (2 + 3 + 3) = 5/8 = 0.625
    expect(efficacyWeight({ effectiveCount: 2, adoptedCount: 2 })).toBeCloseTo(0.625, 10)
  })

  it('smoothing: a 0-effective / 2-adopted hint scores ~0.375, not the over-confident raw 0.0', () => {
    // (0 + 3) / (2 + 3 + 3) = 3/8 = 0.375
    expect(efficacyWeight({ effectiveCount: 0, adoptedCount: 2 })).toBeCloseTo(0.375, 10)
  })

  it('convergence: a well-sampled 90%-rate hint tends toward its raw rate', () => {
    // (180 + 3) / (200 + 3 + 3) = 183/206 ≈ 0.8883 — close to the raw 0.9
    const weight = efficacyWeight({ effectiveCount: 180, adoptedCount: 200 })
    expect(weight).toBeGreaterThan(0.85)
    expect(weight).toBeLessThan(0.9)
  })

  it('convergence: a well-sampled 50%-rate hint tends toward 0.5', () => {
    // (100 + 3) / (200 + 3 + 3) = 103/206 ≈ 0.5
    expect(efficacyWeight({ effectiveCount: 100, adoptedCount: 200 })).toBeCloseTo(0.5, 2)
  })

  it('a larger sample pulls the weight closer to the raw rate than a smaller one', () => {
    // Same 100% raw rate; the bigger sample is less damped by the prior.
    const small = efficacyWeight({ effectiveCount: 4, adoptedCount: 4 })
    const large = efficacyWeight({ effectiveCount: 40, adoptedCount: 40 })
    expect(large).toBeGreaterThan(small)
    expect(large).toBeLessThan(1)
  })

  it('always returns a real probability in (0, 1) for positive priors', () => {
    for (const counts of [
      { effectiveCount: 0, adoptedCount: 0 },
      { effectiveCount: 0, adoptedCount: 100 },
      { effectiveCount: 100, adoptedCount: 100 },
      { effectiveCount: 1, adoptedCount: 1 },
      // inconsistent state — effective exceeds adopted
      { effectiveCount: 8, adoptedCount: 4 },
    ]) {
      const w = efficacyWeight(counts)
      expect(w).toBeGreaterThan(0)
      expect(w).toBeLessThan(1)
      expect(Number.isFinite(w)).toBe(true)
    }
  })

  it('floors stale negative counters at 0 so the weight stays in range', () => {
    // A negative counter should never occur, but if it did the weight
    // must not escape (0, 1). Floored: behaves like 0/0 → 0.5.
    expect(efficacyWeight({ effectiveCount: -5, adoptedCount: -5 })).toBe(0.5)
  })

  it('clamps adopted up to effective when the counters are inconsistent', () => {
    // effectiveCount > adoptedCount can occur — the two counters are
    // written by independent best-effort $inc writes, so a
    // markHintEffective can land while its markHintAdopted fails.
    // `adopted` is clamped up to `effective`: 8/4 behaves like 8/8 →
    // (8 + 3) / (8 + 3 + 3) = 11/14, which stays strictly below 1.
    const w = efficacyWeight({ effectiveCount: 8, adoptedCount: 4 })
    expect(w).toBeCloseTo(11 / 14, 10)
    expect(w).toBeLessThan(1)
  })

  it('honors explicit α / β overrides over the resolved env defaults', () => {
    // Jeffreys-style prior α=β=0.5 → (2 + 0.5) / (2 + 0.5 + 0.5) = 5/6
    expect(efficacyWeight({ effectiveCount: 2, adoptedCount: 2 }, 0.5, 0.5)).toBeCloseTo(5 / 6, 10)
  })

  it('a stronger prior damps a tiny sample harder', () => {
    // Same 1/1 sample; α=β=10 keeps the weight nearer 0.5 than α=β=3 does.
    const mildPrior = efficacyWeight({ effectiveCount: 1, adoptedCount: 1 }, 3, 3)
    const strongPrior = efficacyWeight({ effectiveCount: 1, adoptedCount: 1 }, 10, 10)
    expect(strongPrior).toBeLessThan(mildPrior)
    expect(strongPrior).toBeGreaterThan(0.5)
  })
})

describe('resolveEfficacyPriorAlpha / resolveEfficacyPriorBeta', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) saved[k] = process.env[k]
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('defaults to α=3 / β=3 when the env vars are unset', () => {
    delete process.env.HINT_EFFICACY_PRIOR_ALPHA
    delete process.env.HINT_EFFICACY_PRIOR_BETA
    expect(resolveEfficacyPriorAlpha()).toBe(3)
    expect(resolveEfficacyPriorBeta()).toBe(3)
    // and the exported constants agree
    expect(DEFAULT_EFFICACY_PRIOR_ALPHA).toBe(3)
    expect(DEFAULT_EFFICACY_PRIOR_BETA).toBe(3)
  })

  it('reads explicit numeric overrides', () => {
    process.env.HINT_EFFICACY_PRIOR_ALPHA = '8'
    process.env.HINT_EFFICACY_PRIOR_BETA = '2'
    expect(resolveEfficacyPriorAlpha()).toBe(8)
    expect(resolveEfficacyPriorBeta()).toBe(2)
  })

  it('accepts fractional values and trims whitespace', () => {
    process.env.HINT_EFFICACY_PRIOR_ALPHA = '  0.5 '
    process.env.HINT_EFFICACY_PRIOR_BETA = ' 1.5  '
    expect(resolveEfficacyPriorAlpha()).toBe(0.5)
    expect(resolveEfficacyPriorBeta()).toBe(1.5)
  })

  it('falls back to the default for non-numeric, zero, or negative values', () => {
    for (const bad of ['gibberish', '0', '-1', '']) {
      process.env.HINT_EFFICACY_PRIOR_ALPHA = bad
      process.env.HINT_EFFICACY_PRIOR_BETA = bad
      expect(resolveEfficacyPriorAlpha()).toBe(DEFAULT_EFFICACY_PRIOR_ALPHA)
      expect(resolveEfficacyPriorBeta()).toBe(DEFAULT_EFFICACY_PRIOR_BETA)
    }
  })

  it('efficacyWeight resolves α / β from env at call time when omitted', () => {
    process.env.HINT_EFFICACY_PRIOR_ALPHA = '1'
    process.env.HINT_EFFICACY_PRIOR_BETA = '1'
    // 0/0 with a 1/1 prior → 1 / 2 = 0.5 (still 0.5, but via env, not default)
    expect(efficacyWeight({ effectiveCount: 0, adoptedCount: 0 })).toBe(0.5)
    // 3-effective / 3-adopted with a 1/1 prior → 4/5 = 0.8 (default 3/3 would give 6/9 ≈ 0.667)
    expect(efficacyWeight({ effectiveCount: 3, adoptedCount: 3 })).toBeCloseTo(0.8, 10)
  })
})

describe('efficacyMultiplier', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) saved[k] = process.env[k]
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('maps a neutral cold-start hint (efficacy 0.5) to multiplier 1.0 — a no-op', () => {
    // 0/0 → efficacyWeight 0.5 → multiplier 0.5 + 0.5 = 1.0.
    expect(efficacyMultiplier({ effectiveCount: 0, adoptedCount: 0 })).toBe(1.0)
    expect(efficacyMultiplier({})).toBe(1.0)
  })

  it('floats a proven-effective hint above 1.0', () => {
    // 180/200 → efficacyWeight ≈ 0.888 → multiplier ≈ 1.388.
    const m = efficacyMultiplier({ effectiveCount: 180, adoptedCount: 200 })
    expect(m).toBeGreaterThan(1.0)
    expect(m).toBeLessThan(EFFICACY_MULTIPLIER_MAX)
  })

  it('sinks a proven-ineffective hint below 1.0', () => {
    // 0/200 → efficacyWeight ≈ 0.0145 → multiplier ≈ 0.514.
    const m = efficacyMultiplier({ effectiveCount: 0, adoptedCount: 200 })
    expect(m).toBeLessThan(1.0)
    expect(m).toBeGreaterThan(EFFICACY_MULTIPLIER_MIN)
  })

  it('stays strictly within the (0.5, 1.5) bounds for every counter state', () => {
    for (const counts of [
      { effectiveCount: 0, adoptedCount: 0 },
      { effectiveCount: 0, adoptedCount: 1000 },
      { effectiveCount: 1000, adoptedCount: 1000 },
      { effectiveCount: 1, adoptedCount: 1 },
      // inconsistent counter state — effective exceeds adopted
      { effectiveCount: 8, adoptedCount: 4 },
      // stale negative counters
      { effectiveCount: -5, adoptedCount: -5 },
    ]) {
      const m = efficacyMultiplier(counts)
      expect(m).toBeGreaterThan(EFFICACY_MULTIPLIER_MIN)
      expect(m).toBeLessThan(EFFICACY_MULTIPLIER_MAX)
      expect(Number.isFinite(m)).toBe(true)
    }
  })

  it('equals 0.5 + efficacyWeight exactly (no independent recomputation)', () => {
    const counts = { effectiveCount: 7, adoptedCount: 12 }
    expect(efficacyMultiplier(counts)).toBe(0.5 + efficacyWeight(counts))
  })

  it('exports the bound constants 0.5 and 1.5', () => {
    expect(EFFICACY_MULTIPLIER_MIN).toBe(0.5)
    expect(EFFICACY_MULTIPLIER_MAX).toBe(1.5)
  })

  it('honors explicit α / β overrides', () => {
    // 2/2 with a Jeffreys 0.5/0.5 prior → efficacyWeight 5/6 → multiplier 0.5 + 5/6.
    expect(efficacyMultiplier({ effectiveCount: 2, adoptedCount: 2 }, 0.5, 0.5)).toBeCloseTo(
      0.5 + 5 / 6,
      10,
    )
  })
})

describe('resolveEfficacyRerankEnabled', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env.HINT_EFFICACY_RERANK
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.HINT_EFFICACY_RERANK
    else process.env.HINT_EFFICACY_RERANK = saved
  })

  it('defaults to OFF when the env var is unset', () => {
    delete process.env.HINT_EFFICACY_RERANK
    expect(resolveEfficacyRerankEnabled()).toBe(false)
  })

  it('is OFF for an empty string', () => {
    process.env.HINT_EFFICACY_RERANK = ''
    expect(resolveEfficacyRerankEnabled()).toBe(false)
  })

  it('accepts 1 / true / yes / on (case-insensitive, trimmed) as ON', () => {
    for (const truthy of ['1', 'true', 'TRUE', 'yes', 'YES', 'on', 'ON', '  true  ']) {
      process.env.HINT_EFFICACY_RERANK = truthy
      expect(resolveEfficacyRerankEnabled()).toBe(true)
    }
  })

  it('is OFF for false / 0 / gibberish', () => {
    for (const falsy of ['false', '0', 'no', 'off', 'gibberish']) {
      process.env.HINT_EFFICACY_RERANK = falsy
      expect(resolveEfficacyRerankEnabled()).toBe(false)
    }
  })
})

describe('efficacyPriorMean', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('is alpha / (alpha + beta) — 0.5 for the default Beta(3, 3)', () => {
    expect(efficacyPriorMean()).toBe(0.5)
    expect(efficacyPriorMean(1, 3)).toBe(0.25)
  })
})

describe('classifyHint — sample-size floor + prior cut point', () => {
  let saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    saved = {}
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('is unrated below the adoption floor regardless of rate', () => {
    // 14 adoptions, all effective — a perfect raw rate, but under the
    // n>=15 floor it must still be unrated.
    expect(
      classifyHint({ adoptedCount: EFFICACY_RATED_MIN_ADOPTIONS - 1, effectiveCount: 14 }),
    ).toBe('unrated')
    // Zero evidence is unrated.
    expect(classifyHint({ adoptedCount: 0, effectiveCount: 0 })).toBe('unrated')
  })

  it('is effective when rated and the smoothed rate is at/above the prior', () => {
    // 20 adopted / 18 effective → weight (18+3)/(20+6) ≈ 0.808 > 0.5.
    expect(classifyHint({ adoptedCount: 20, effectiveCount: 18 })).toBe('effective')
  })

  it('is deadWeight when rated and the smoothed rate is below the prior', () => {
    // 20 adopted / 2 effective → weight (2+3)/(20+6) ≈ 0.192 < 0.5.
    expect(classifyHint({ adoptedCount: 20, effectiveCount: 2 })).toBe('deadWeight')
  })

  it('treats an exact tie on the prior as effective, not dead weight', () => {
    // 20 adopted / 10 effective → weight (10+3)/(20+6) = 0.5 — exactly
    // the prior. `>=` means it does NOT get branded dead weight.
    expect(classifyHint({ adoptedCount: 20, effectiveCount: 10 })).toBe('effective')
  })

  it('honors an env-tuned prior for the cut point', () => {
    process.env.HINT_EFFICACY_PRIOR_ALPHA = '1'
    process.env.HINT_EFFICACY_PRIOR_BETA = '9' // prior mean 0.1
    // 20 adopted / 4 effective → weight (4+1)/(20+10) ≈ 0.167 > 0.1.
    // Under the default 0.5 prior this would be dead weight; under the
    // shifted prior it is effective.
    expect(classifyHint({ adoptedCount: 20, effectiveCount: 4 })).toBe('effective')
  })
})

describe('adoptionRate', () => {
  it('is adopted / injected', () => {
    expect(adoptionRate({ injectedCount: 40, adoptedCount: 10 })).toBe(0.25)
  })

  it('is null when the hint was never injected', () => {
    expect(adoptionRate({ injectedCount: 0, adoptedCount: 0 })).toBeNull()
  })

  it('caps at 1 when adopted drifts above injected', () => {
    // injectedCount and adoptedCount are independent best-effort $inc
    // writes; a missed injection bump can leave adopted > injected.
    expect(adoptionRate({ injectedCount: 4, adoptedCount: 10 })).toBe(1)
  })
})

describe('deriveHintEfficacy', () => {
  it('bundles the smoothed rate, the bucket, and the adoption rate', () => {
    const counts = { injectedCount: 50, adoptedCount: 20, effectiveCount: 18 }
    const derived = deriveHintEfficacy(counts)
    // Each field is the verbatim output of its underlying function —
    // no separate calculation, so the bundle stays in sync.
    expect(derived.efficacyRate).toBe(efficacyWeight(counts))
    expect(derived.bucket).toBe(classifyHint(counts))
    expect(derived.adoptionRate).toBe(adoptionRate(counts))
    // sanity — a rated, effective hint.
    expect(derived.bucket).toBe('effective')
    expect(derived.adoptionRate).toBe(0.4)
  })

  it('handles a hint with no counters — cold-start neutral, unrated, null rate', () => {
    const derived = deriveHintEfficacy({})
    expect(derived.efficacyRate).toBe(0.5)
    expect(derived.bucket).toBe('unrated')
    expect(derived.adoptionRate).toBeNull()
    // Per-phase rates are also null when never injected in-phase.
    expect(derived.healAdoptionRate).toBeNull()
    expect(derived.generatorAdoptionRate).toBeNull()
  })
})

// ── adoptionRateForPhase ──────────────────────────────────────────

describe('adoptionRateForPhase — honest per-phase adoption', () => {
  it('divides a phase by its OWN injections, ignoring the other phase', () => {
    // Injected 38× during generation, 4× during heals; adopted twice in
    // heals. The HEAL rate is 2/4 = 0.5, NOT 2/42 (the old depressed
    // combined number).
    const counts = {
      injectedCountHealer: 4,
      adoptedCountHealer: 2,
      injectedCountGenerator: 38,
      adoptedCountGenerator: 0,
    }
    expect(adoptionRateForPhase(counts, 'healer')).toBe(0.5)
    // Generator: injected 38, adopted 0 → measured zero, not null.
    expect(adoptionRateForPhase(counts, 'generator')).toBe(0)
  })

  it('null ONLY when no signal at all (never injected AND never adopted)', () => {
    expect(adoptionRateForPhase({ injectedCountHealer: 0, adoptedCountHealer: 0 }, 'healer')).toBeNull()
    expect(adoptionRateForPhase({}, 'generator')).toBeNull()
    // Injected but never adopted is 0%, NOT null.
    expect(adoptionRateForPhase({ injectedCountHealer: 5, adoptedCountHealer: 0 }, 'healer')).toBe(0)
  })

  it('drift-safe — an adoption recorded without its injection bump is NOT hidden as null', () => {
    // injected $inc lost, adopted landed → max(0, 2) = 2 → 2/2 = 1, not null.
    expect(adoptionRateForPhase({ injectedCountHealer: 0, adoptedCountHealer: 2 }, 'healer')).toBe(1)
  })

  it('caps at 1 when counter drift pushes adopted past injected', () => {
    expect(
      adoptionRateForPhase({ injectedCountHealer: 2, adoptedCountHealer: 3 }, 'healer'),
    ).toBe(1)
  })
})
