import type {
  IHint,
  HintCategory,
  HintEvidenceCitation,
  HintGeneralizabilityScope,
} from '@server/db/models/Hint.js'
import { efficacyMultiplier, resolveEfficacyRerankEnabled } from './efficacy.js'

/**
 * Pure matching + scoring helpers for the persisted Hint collection.
 *
 * This module has no I/O and no dependencies on the repository — it's
 * imported by `hintUpsert.ts` (runtime policy) and by the cleanup admin
 * script, so both paths use identical rules. Keep everything here
 * deterministic and side-effect free.
 *
 * Unified match rules replaced the two separate upsert functions that
 * used to live in `mcpWorkflowRunner.ts`.
 */

export interface HintCandidate {
  category: HintCategory
  element?: string
  selector?: string
  pattern?: string
  antipattern?: string

  // ── Structured extraction ────────────────────────────────────────
  // Captured by the analyzer's tightened extraction discipline and
  // persisted nullably on `Hint`. All optional — pattern-matched
  // candidates and older LLM emissions carry none of these and the
  // persistence layer copies through fine. The legacy `pattern` field
  // is still derived from `insight` + `antiPatternStructured` at the
  // extractor's `toCandidate` seam so the text index + formatter keep
  // working unchanged.
  insight?: string
  evidenceCitation?: HintEvidenceCitation
  generalizabilityScope?: HintGeneralizabilityScope
  antiPatternStructured?: string
}

/**
 * Normalize a string for comparison: lowercase, trim, collapse internal
 * whitespace, strip common punctuation. Deliberately dumb — no stemming,
 * no synonyms, no LLM similarity. Catches paraphrases like "Filter Panel"
 * vs "filter panel" but not "filter sidebar" vs "filter panel" (accepted).
 */
export function normalize(s: string | undefined): string {
  if (!s) return ''
  return s
    .toLowerCase()
    .replace(/[.,;:!?"'`()[\]{}<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Compute a canonical match key for a candidate or stored hint.
 *
 * Rules (cross-source — never includes `source`):
 *   selector + element:   `selector:elem:${normalize(element)}`
 *   selector + selector:  `selector:sel:${selector}` (exact, not normalized)
 *   other categories:     `${category}:pat:${normalize(pattern).slice(0,50)}`
 *
 * Two hints/candidates with the same key are considered "the same
 * insight" for dedup purposes. A candidate with no usable match input
 * returns an empty-key sentinel (`<cat>:none:`) which never matches
 * anything stored, so such candidates always insert as new.
 */
export function matchKey(input: {
  category: HintCategory
  element?: string
  selector?: string
  pattern?: string
}): string {
  const cat = input.category
  if (cat === 'selector') {
    if (input.element) return `selector:elem:${normalize(input.element)}`
    if (input.selector) return `selector:sel:${input.selector}`
    return 'selector:none:'
  }
  const patKey = normalize(input.pattern).slice(0, 50)
  if (!patKey) return `${cat}:none:`
  return `${cat}:pat:${patKey}`
}

/**
 * Find the first existing hint whose matchKey equals the candidate's.
 * Linear scan — fine for O(tens) of hints, which is our cap regime.
 */
export function findMatch(
  existing: IHint[],
  candidate: HintCandidate
): IHint | undefined {
  const key = matchKey(candidate)
  // Empty-key sentinels (`...:none:`) never match anything stored.
  if (key.endsWith(':none:')) return undefined
  for (const hint of existing) {
    if (matchKey(hint) === key) return hint
  }
  // Fallback for selector hints: same selector string = same insight,
  // even if the LLM described the element differently across iterations.
  if (candidate.category === 'selector' && candidate.selector) {
    for (const hint of existing) {
      if (hint.category === 'selector' && hint.selector === candidate.selector) return hint
    }
  }
  return undefined
}

/**
 * A match is a contradiction when it keys by element but the new
 * candidate's selector disagrees with the stored one. Same element,
 * different selector = the advice has changed and we want the newest
 * one, not both. Non-element matches (by selector exact, or by pattern)
 * are never contradictions — they're true duplicates and get reinforced.
 */
export function isContradiction(
  existing: IHint,
  candidate: HintCandidate
): boolean {
  if (candidate.category !== 'selector') return false
  if (!candidate.element || !existing.element) return false
  if (normalize(existing.element) !== normalize(candidate.element)) return false
  if (!candidate.selector || !existing.selector) return false
  return existing.selector !== candidate.selector
}

/**
 * Score a stored hint for eviction-ordering purposes. Higher is better.
 *
 * Factors:
 *  - confirmationCount: how proven the hint is (positive)
 *  - failureCount: how often tests using this hint failed (negative)
 *  - recency: days since lastConfirmedAt — stale hints decay
 *
 * A hint confirmed 15 times but last seen 60 days ago should score
 * lower than one confirmed 10 times yesterday. The decay is gentle
 * (0.05 per day) so a well-confirmed hint takes months to fall
 * below a fresh one-confirmation newcomer.
 *
 * This is the underlying confirmation/recency signal. Eviction
 * (`enforceCap` / `purgeInactiveHints`) sorts by `evictionScore`
 * (below), which returns this value directly when the efficacy flag
 * is off and layers the efficacy multiplier on top when it is on.
 * Nothing reads the score components directly — both paths go
 * through here.
 */
export function computeScore(hint: IHint): number {
  const net = (hint.confirmationCount || 0) - (hint.failureCount || 0)
  const daysSinceConfirmed = hint.lastConfirmedAt
    ? (Date.now() - new Date(hint.lastConfirmedAt).getTime()) / (1000 * 60 * 60 * 24)
    : 90 // no confirmation date = treat as very stale
  const recencyPenalty = daysSinceConfirmed * 0.05
  return net - recencyPenalty
}

/**
 * Eviction-ordering score for a stored hint. This is what `enforceCap`
 * and `purgeInactiveHints` sort by — `computeScore` remains the
 * underlying confirmation/recency signal; this layers the efficacy
 * multiplier on top.
 *
 *   - Flag `HINT_EFFICACY_RERANK` OFF (the default): returns
 *     `computeScore(hint)` unchanged. Eviction order is byte-for-byte
 *     identical to plain `computeScore` ordering — the load-bearing
 *     shadow-mode guarantee.
 *   - Flag ON: returns `computeScore(hint) × efficacyMultiplier(hint)`.
 *     The multiplier lives in (0.5, 1.5) and is 1.0 for an unproven
 *     cold-start hint, so a hint with no heal track record evicts
 *     exactly as before; a proven-INEFFECTIVE hint gets its score
 *     pushed down (multiplier < 1) and is evicted before a merely-old
 *     but not-proven-ineffective one; a proven-EFFECTIVE hint is
 *     protected (multiplier > 1).
 *
 * Multiplying — rather than adding — keeps the sign of `computeScore`:
 * a negative score (failure-dominated hint) stays negative, and the
 * efficacy multiplier scales its magnitude. A negative score scaled by
 * a sub-1 multiplier moves UP (less negative); that is acceptable —
 * `computeScore` already counts `failureCount`, and a hint that is both
 * failure-heavy and proven-ineffective is still ordered below a
 * failure-heavy but unproven one, because the unproven one keeps its
 * full-magnitude negative score (multiplier 1.0). The relative order
 * within the doomed-anyway tail is not load-bearing for the cap.
 *
 * Pure; no I/O. Reuses `efficacyMultiplier` — does not recompute the
 * Beta posterior.
 */
export function evictionScore(hint: IHint): number {
  if (!resolveEfficacyRerankEnabled()) return computeScore(hint)
  return computeScore(hint) * efficacyMultiplier(hint)
}
