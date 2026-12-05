/**
 * Hint efficacy — the single home for turning a hint's raw
 * `injectedCount` / `adoptedCount` / `effectiveCount` counters into
 * the derived signals the rest of the system reasons about.
 *
 * Four pure concerns, no I/O anywhere:
 *
 *   1. Efficacy weight — the Beta-smoothed `effective / adopted`
 *      rate (`efficacyWeight`). Raw `effective / adopted` is hostile
 *      to small samples; a Beta prior fixes that.
 *   2. Rated / unrated classification — a sample-size floor below
 *      which a hint has too little evidence to judge, and the
 *      effective / dead-weight split above it (`classifyHint`).
 *   3. Adoption rate — `adopted / injected`, the share of injections
 *      an agent actually acted on (`adoptionRate`).
 *   4. Retrieval re-rank multiplier — the bounded score nudge
 *      retrieval applies, behind a shadow-mode flag
 *      (`efficacyMultiplier` / `resolveEfficacyRerankEnabled`).
 *
 * Every surface that reports hint efficacy computes it through this
 * module, so the numbers agree by construction — retrieval
 * re-ranking, the BI Hint Efficacy report
 * (`application/bi/efficacyReport.ts`), and the customer-facing
 * Agent Memory panel all read from here. The classification
 * primitives (2) and the adoption rate (3) previously lived in the
 * BI report module; they were lifted here once a second consumer
 * needed them, so there is exactly one definition of each.
 *
 * Background: the counters feed the smoothed weight;
 * `efficacyWeight` feeds retrieval re-ranking and `enforceCap`
 * eviction; both sit behind the `HINT_EFFICACY_RERANK` shadow flag
 * (default OFF); the BI report reads the same numbers. With the
 * rerank flag off, the efficacy signal is computed for observation
 * but never sways a retrieval decision.
 *
 * α and β are operator-tunable env knobs (`HINT_EFFICACY_PRIOR_ALPHA`
 * / `HINT_EFFICACY_PRIOR_BETA`), resolved at call time so a dashboard
 * / SSM flip takes effect without a restart. Defaults α=3, β=3: a
 * neutral 50% prior with mild damping.
 */

// ─────────────────────────────────────────────────────────────────
// Beta prior
// ─────────────────────────────────────────────────────────────────

/** Default Beta-prior pseudo-count for "effective" outcomes. */
export const DEFAULT_EFFICACY_PRIOR_ALPHA = 3

/** Default Beta-prior pseudo-count for "ineffective" outcomes. */
export const DEFAULT_EFFICACY_PRIOR_BETA = 3

/**
 * Resolve the Beta-prior α (pseudo-count of prior "effective" outcomes)
 * at call time from `HINT_EFFICACY_PRIOR_ALPHA`.
 *
 * Falls back to the default for an unset, non-numeric, or non-positive
 * value — α must be strictly positive for the posterior mean to be
 * well-defined (α + β in the denominator must be > 0). A typo can't
 * NaN the weight.
 */
export function resolveEfficacyPriorAlpha(): number {
  const raw = process.env.HINT_EFFICACY_PRIOR_ALPHA?.trim()
  if (!raw) return DEFAULT_EFFICACY_PRIOR_ALPHA
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EFFICACY_PRIOR_ALPHA
}

/**
 * Resolve the Beta-prior β (pseudo-count of prior "ineffective"
 * outcomes) at call time from `HINT_EFFICACY_PRIOR_BETA`.
 *
 * Same fallback policy as {@link resolveEfficacyPriorAlpha}.
 */
export function resolveEfficacyPriorBeta(): number {
  const raw = process.env.HINT_EFFICACY_PRIOR_BETA?.trim()
  if (!raw) return DEFAULT_EFFICACY_PRIOR_BETA
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EFFICACY_PRIOR_BETA
}

/**
 * The neutral prior mean `alpha / (alpha + beta)` — the efficacy a
 * hint with zero evidence scores. With the default Beta(3, 3) prior
 * this is exactly 0.5. A rated hint scoring *above* this has shifted
 * the posterior toward "effective"; *below* it, toward "ineffective".
 *
 * Resolved from the same env knobs `efficacyWeight` uses so the cut
 * point and the rate it is compared against always share one prior —
 * an operator who retunes the prior cannot desync them.
 */
export function efficacyPriorMean(
  alpha: number = resolveEfficacyPriorAlpha(),
  beta: number = resolveEfficacyPriorBeta(),
): number {
  return alpha / (alpha + beta)
}

// ─────────────────────────────────────────────────────────────────
// Efficacy weight — the Beta-smoothed effective/adopted rate
// ─────────────────────────────────────────────────────────────────

/** Subset of `IHint` fields the efficacy weight is computed from. Loose
 * (both optional) so callers can pass a partial hint document without
 * ceremony — a freshly upserted hint may not have the counters set yet. */
export interface EfficacyCounts {
  /** Times the hint was adopted AND the heal verification passed. */
  effectiveCount?: number
  /** Times the hint was adopted by a heal (effective or not). */
  adoptedCount?: number
}

/**
 * Compute a hint's efficacy weight — the mean of the Beta posterior
 * `Beta(effective + α, adopted - effective + β)`:
 *
 *     (effectiveCount + α) / (adoptedCount + α + β)
 *
 * The raw `effective / adopted` rate is hostile to small samples — a
 * single 1-effective / 1-adopted hint would score a perfect 1.0, and an
 * unrated 0/0 hint would be a 0/0 NaN. Modeling efficacy as a Beta
 * posterior and taking its mean fixes both:
 *
 *   - Cold start: an unrated hint (0 adopted, 0 effective) yields the
 *     prior mean `α / (α + β)` — with the default α=β=3 that's exactly
 *     0.5, a neutral "no evidence" weight.
 *   - Smoothing: a 2-effective / 2-adopted hint scores
 *     `(2+3)/(2+3+3) = 0.625`, not the over-confident raw 1.0.
 *   - Convergence: as the sample grows the prior is swamped and the
 *     weight tends toward the raw rate — a 100/200 hint scores
 *     `103/206 ≈ 0.5`, a 180/200 hint `183/206 ≈ 0.888`.
 *
 * α / β default to the resolved env knobs when omitted, so the common
 * call site is just `efficacyWeight(hint)`. Pass them explicitly only
 * to pin the prior in a test or a what-if calculation.
 *
 * The result is always in (0, 1) for positive α, β: a real probability
 * estimate, never NaN, never exactly 0 or 1. Counter inputs are floored
 * at 0, and `adopted` is clamped to at least `effective` — the two
 * counters are written by independent best-effort `$inc`s, so a stale
 * `effective > adopted` state cannot push the weight to or above 1.
 *
 * Pure — no I/O.
 */
export function efficacyWeight(
  counts: EfficacyCounts,
  alpha: number = resolveEfficacyPriorAlpha(),
  beta: number = resolveEfficacyPriorBeta(),
): number {
  const effective = Math.max(0, counts.effectiveCount ?? 0)
  // `effective` is a subset of `adopted` by construction, but the two
  // counters are written by independent best-effort `$inc`s — a
  // `markHintEffective` can land while its `markHintAdopted` fails.
  // Clamp `adopted` up to `effective` so an inconsistent counter
  // state keeps the posterior mean strictly below 1.
  const adopted = Math.max(0, counts.adoptedCount ?? 0, effective)
  return (effective + alpha) / (adopted + alpha + beta)
}

// ─────────────────────────────────────────────────────────────────
// Rated / unrated classification
// ─────────────────────────────────────────────────────────────────

/**
 * Sample-size floor for a hint to be "rated" (the recorded decision:
 * "a rate with a sample-size floor (~n ≥ 15); no deactivation below
 * it"). A hint with fewer than this many adoptions has too little
 * evidence — its smoothed rate is still dominated by the prior — so
 * it is neither proven effective nor proven dead weight; it is
 * `unrated`.
 *
 * The floor is on `adoptedCount`, not `injectedCount`: a hint can be
 * injected a hundred times and adopted zero, which tells us nothing
 * about whether the *advice* helps (the agent never took it). Only
 * adoptions produce an effective/ineffective outcome, so adoptions
 * are the sample.
 */
export const EFFICACY_RATED_MIN_ADOPTIONS = 15

/** Where a hint sits in the 3-way efficacy classification. */
export type EfficacyBucket = 'effective' | 'deadWeight' | 'unrated'

/**
 * Classify one hint into its efficacy bucket. Pure — no I/O.
 *
 * The rule, implementing the recorded decision ("a rate with a
 * sample-size floor; no deactivation below it"):
 *
 *   - `adoptedCount < EFFICACY_RATED_MIN_ADOPTIONS` → `unrated`. Too
 *     little evidence; the smoothed rate is still dominated by the
 *     prior. This is checked FIRST — an unrated hint is never called
 *     effective or dead weight regardless of its (noisy) rate.
 *   - rated AND `efficacyWeight(hint) >= priorMean` → `effective`.
 *     The `>=` (not `>`) means a hint sitting exactly on the prior is
 *     NOT branded dead weight — "proven ineffective" should require
 *     evidence that the hint is actively *below* neutral, not merely
 *     a tie. A tie is, if anything, mild evidence of usefulness once
 *     the sample is large.
 *   - rated AND below the prior → `deadWeight`.
 *
 * `alpha` / `beta` default to the resolved env knobs; pass them
 * explicitly only to pin the prior in a test.
 */
export function classifyHint(
  counts: { adoptedCount?: number; effectiveCount?: number },
  alpha: number = resolveEfficacyPriorAlpha(),
  beta: number = resolveEfficacyPriorBeta(),
): EfficacyBucket {
  const adopted = Math.max(0, counts.adoptedCount ?? 0)
  if (adopted < EFFICACY_RATED_MIN_ADOPTIONS) return 'unrated'
  const rate = efficacyWeight(counts, alpha, beta)
  return rate >= efficacyPriorMean(alpha, beta) ? 'effective' : 'deadWeight'
}

// ─────────────────────────────────────────────────────────────────
// Adoption rate
// ─────────────────────────────────────────────────────────────────

/**
 * Adoption rate `adoptedCount / injectedCount` — the share of
 * injections the agent actually acted on. Null when the hint was
 * never injected (no denominator).
 *
 * Capped at 1: `injectedCount` and `adoptedCount` are bumped by
 * independent best-effort `$inc`s at different seams (retrieval vs.
 * the adoption auditor), so a missed `injectedCount` bump can leave
 * `adopted > injected`. A rate above 1 is meaningless — clamp it,
 * the same way `efficacyWeight` clamps its own counter drift. Pure.
 */
export function adoptionRate(counts: {
  injectedCount?: number
  adoptedCount?: number
}): number | null {
  const injected = Math.max(0, counts.injectedCount ?? 0)
  if (injected === 0) return null
  const adopted = Math.max(0, counts.adoptedCount ?? 0)
  return Math.min(1, adopted / injected)
}

// ─────────────────────────────────────────────────────────────────
// Bundled derivation
// ─────────────────────────────────────────────────────────────────

/** Which agent a hint was injected into — the axis the per-phase
 * adoption counters split on. */
export type HintPhase = 'healer' | 'generator'

/** Per-phase counter shape the adoption-rate helpers read. */
export interface HintPhaseCounts {
  injectedCountHealer?: number
  injectedCountGenerator?: number
  adoptedCountHealer?: number
  adoptedCountGenerator?: number
}

/**
 * HONEST per-phase adoption rate — `adoptedCount<Phase> /
 * injectedCount<Phase>`. Divides a phase's adoptions by that
 * SAME phase's injections, so a hint injected mostly during generation
 * but adopted only during heals isn't reported with a depressed rate.
 *
 * Null ONLY when there is NO signal at all — never injected AND never
 * adopted in this phase (also reads as "not yet measured" for a phase
 * whose adoption auditor hasn't run). A hint injected in-phase but never
 * adopted is `0`, not null.
 *
 * The denominator is `max(injected, adopted)`, not `injected`: the two
 * counters are independent best-effort `$inc`s, so an injection bump can
 * be lost while its adoption lands. Dividing by `injected` would then
 * hide a real adoption as null (injected 0) or exceed 1; `max` keeps the
 * rate in [0, 1] and never erases an adoption we actually saw.
 */
export function adoptionRateForPhase(
  counts: HintPhaseCounts,
  phase: HintPhase,
): number | null {
  const injected = Math.max(
    0,
    (phase === 'healer' ? counts.injectedCountHealer : counts.injectedCountGenerator) ?? 0,
  )
  const adopted = Math.max(
    0,
    (phase === 'healer' ? counts.adoptedCountHealer : counts.adoptedCountGenerator) ?? 0,
  )
  const denom = Math.max(injected, adopted)
  if (denom === 0) return null
  return adopted / denom
}

/** A hint's derived efficacy signals, bundled. */
export interface HintEfficacy {
  /** Beta-smoothed effective/adopted rate, in (0, 1). */
  efficacyRate: number
  /** Rated / unrated classification. */
  bucket: EfficacyBucket
  /** Combined adopted / injected, or null when never injected. Kept for
   * back-compat; prefer the per-phase rates below for display — the
   * combined rate divides heal-only adoptions by all-phase injections
   * and so under-reports. */
  adoptionRate: number | null
  /** Honest heal-phase adoption rate. null = never injected during a
   * heal. */
  healAdoptionRate: number | null
  /** Honest generator-phase adoption rate. null = never injected during
   * generation (and, until the generator adoption auditor ships,
   * always null — "not yet measured"). */
  generatorAdoptionRate: number | null
}

/**
 * Bundle a hint's three derived efficacy signals into one object.
 *
 * A convenience for callers that need all three at once — the hints
 * API enriches every hint with this so the customer-facing Agent
 * Memory panel renders the same `efficacyRate` / `bucket` the BI
 * Hint Efficacy report computes. Each field is the verbatim output
 * of the function of the matching concern above; there is no
 * separate calculation here, so any surface built on this is in
 * sync with the report by construction.
 *
 * Pure — no I/O.
 */
export function deriveHintEfficacy(counts: {
  injectedCount?: number
  adoptedCount?: number
  effectiveCount?: number
} & HintPhaseCounts): HintEfficacy {
  return {
    efficacyRate: efficacyWeight(counts),
    bucket: classifyHint(counts),
    adoptionRate: adoptionRate(counts),
    healAdoptionRate: adoptionRateForPhase(counts, 'healer'),
    generatorAdoptionRate: adoptionRateForPhase(counts, 'generator'),
  }
}

// ─────────────────────────────────────────────────────────────────
// Retrieval re-rank
// ─────────────────────────────────────────────────────────────────

/**
 * Lower bound of the efficacy multiplier (a proven-ineffective hint,
 * efficacy → 0, halves its score). See {@link efficacyMultiplier}.
 */
export const EFFICACY_MULTIPLIER_MIN = 0.5

/**
 * Upper bound of the efficacy multiplier (a proven-effective hint,
 * efficacy → 1, scales its score up by 1.5×). See {@link efficacyMultiplier}.
 */
export const EFFICACY_MULTIPLIER_MAX = 1.5

/**
 * Map a hint's efficacy weight to a bounded score multiplier in the
 * open interval (0.5, 1.5).
 *
 *     multiplier = 0.5 + efficacyWeight(counts)
 *
 * `efficacyWeight` lives in (0, 1), so the multiplier lives in
 * (0.5, 1.5). The mapping is deliberately gentle and centered on 1.0:
 *
 *   - A neutral cold-start hint (efficacy 0.5 — no track record) maps
 *     to multiplier 1.0, a no-op. New hints are NOT penalized; they
 *     rank exactly as the underlying retriever scored them.
 *   - A proven-effective hint (efficacy → 1) floats up by up to 1.5×.
 *   - A proven-ineffective hint (efficacy → 0) sinks by down to 0.5×.
 *
 * The ±0.5 swing is intentionally bounded so efficacy nudges the order
 * without overpowering the retriever's own relevance signal — a highly
 * relevant but unproven hint should not be buried beneath a marginally
 * relevant but proven one. Pure; no I/O. Reuses {@link efficacyWeight}
 * — does NOT recompute the Beta posterior.
 */
export function efficacyMultiplier(
  counts: EfficacyCounts,
  alpha: number = resolveEfficacyPriorAlpha(),
  beta: number = resolveEfficacyPriorBeta(),
): number {
  return EFFICACY_MULTIPLIER_MIN + efficacyWeight(counts, alpha, beta)
}

/**
 * Resolve the efficacy re-rank shadow-mode flag from
 * `HINT_EFFICACY_RERANK`. Truthy values: `1`, `true`, `yes`, `on`
 * (case-insensitive, whitespace-trimmed) — mirrors the BI-dashboard
 * flag's accepted truthy set. Everything else (unset, empty,
 * `false`, `0`, gibberish) resolves to `false`.
 *
 * Default OFF. When off, BOTH efficacy-driven behaviors are inert:
 * the retrieval re-rank stage is a pass-through and `enforceCap`
 * evicts by the generic `computeScore` alone, with no efficacy weight.
 * Turning the flag on is a deliberate later operator decision, taken
 * once the shadow-mode efficacy numbers are validated
 * against real runs.
 *
 * Read at call time (not cached at module load) so flipping the flag
 * via the dashboard / SSM / an env-only redeploy takes effect without
 * a rebuild — same contract as `resolveRetrievalMode` and the
 * efficacy-prior resolvers above.
 */
export function resolveEfficacyRerankEnabled(): boolean {
  const raw = process.env.HINT_EFFICACY_RERANK?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}
