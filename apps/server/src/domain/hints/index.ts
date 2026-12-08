/**
 * Hints extraction system.
 *
 * Two stable seams:
 *   1. `HintExtractor` — stateless module. Generalizes terminal test-
 *      script artifacts (failures, heals) into `HintCandidate[]` via
 *      pattern matching + LLM analysis. Always-on filtering inside
 *      `extractFromFailures`; heal-side has no pattern catalog and
 *      goes straight to LLM.
 *   2. `HintRuntimeTracker` — small stateful class on `AgentContext`.
 *      Owns the dedup set + pending-failures queue. Phases call
 *      `recordFailure(...)`; orchestrator drains at end of pipeline.
 *
 * Persistence always goes through `upsertHints` — every write path
 * shares the policy layer (grace runs, cap, supersession). See
 * `hintUpsert.ts` for the contract; ADR-0007 for the scope boundary
 * between extraction, critic, and auditor.
 */

import * as hintRepo from './hintRepository.js'
import type { Hint, StoredHints } from './types.js'

export { extractFromFailures, extractFromHeals, extractFromGenerationPlans, groupBySourceTest, ExtractorNoAnswerError, type ExtractionContext, type ExtractedCandidate, type ExtractionKind } from './extractor.js'
export { HintRuntimeTracker, type FailureItem } from './runtimeTracker.js'
export { HintStore } from './hintStore.js'
export { matchPattern, hasPatternMatch, getPatternRules } from './patternMatcher.js'
export { fingerprint, Deduplicator } from './deduplicator.js'
export type { Hint, Phase, PatternRuleCategory, PatternRuleOrigin, FailureInfo, StoredHints } from './types.js'
export {
  upsertHints,
  MAX_HINTS_PER_VARIANT,
  DEFAULT_MAX_HINTS_PER_VARIANT,
  resolveMaxHintsPerVariant,
  GRACE_RUN_COUNT,
  type UpsertHintsInput,
  type UpsertResult,
} from './hintUpsert.js'
export {
  DEFAULT_ANALYZER_MAX_HINTS_PER_TEST,
  resolveAnalyzerMaxHintsPerTest,
  trimCandidatesByTest,
} from './analyzerExtractionCap.js'
export type { HintCandidate } from './hintMatchers.js'
export { HINT_QUALITY_GATES, validateHint, hintQualityGatesAsPromptText } from './hintSpec.js'
export type { HintRule, HintValidationResult } from './hintSpec.js'
export {
  efficacyWeight,
  efficacyMultiplier,
  resolveEfficacyPriorAlpha,
  resolveEfficacyPriorBeta,
  resolveEfficacyRerankEnabled,
  DEFAULT_EFFICACY_PRIOR_ALPHA,
  DEFAULT_EFFICACY_PRIOR_BETA,
  EFFICACY_MULTIPLIER_MIN,
  EFFICACY_MULTIPLIER_MAX,
  type EfficacyCounts,
} from './efficacy.js'

/**
 * Load hints from the database for a variant.
 *
 * Returns a `Partial<StoredHints>` keyed by phase. Today only
 * `generation` and `healing` buckets are populated — the standalone
 * `Hint` collection's `source` field maps to those two phases; the
 * never-used `execution` bucket stays empty for shape compatibility.
 *
 * Lives here (was on the deleted `HintsManager`) because the only
 * remaining caller is the generator's prompt-injection path, which
 * imports from `domain/hints/index.js`. Pure function — no class
 * state, no per-run scoping.
 */
export async function loadHintsFromDb(variantId: string): Promise<Partial<StoredHints>> {
  const hints = await hintRepo.findActiveForVariant(variantId)
  if (hints.length === 0) {
    return {}
  }

  const result: StoredHints = {
    generation: [],
    execution: [],
    healing: [],
  }

  for (const hint of hints) {
    const internalHint: Hint = {
      text: hint.pattern || '',
      category: (hint.category as Hint['category']) || 'structure',
      source: 'llm',
      errorFingerprint: hint._id,
      hitCount: hint.confirmationCount || 1,
      createdAt: hint.createdAt || new Date(),
      antipattern: hint.antipattern,
      element: hint.element,
      selector: hint.selector,
    }

    if (hint.source === 'healer') {
      result.healing.push(internalHint)
    } else {
      result.generation.push(internalHint)
    }
  }

  return result
}
