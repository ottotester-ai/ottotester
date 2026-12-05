/**
 * Types for the hints extraction system.
 */

export type Phase = 'generation' | 'execution' | 'healing'

/** The PATTERN CATALOG's own vocabulary, which is not the stored one.
 *
 * It carries `api` and used to carry the only `syntax`, neither of
 * which the Hint model has ever accepted, and `PATTERN_CATEGORY_MAP`
 * in `extractor.ts` translates between the two. Both types were called
 * `HintCategory`, which read as one type with two definitions and made
 * the translation look like a redundancy rather than the conversion it
 * is. Renamed so the seam is visible. */
export type PatternRuleCategory =
  | 'syntax'
  | 'selector'
  | 'timing'
  | 'api'
  | 'assertion'
  | 'navigation'
  | 'interaction'
  | 'structure'

/** How a catalog-era hint was produced. Unrelated to the Hint model's
 * `HintSource`, which records what taught a stored lesson; this one
 * only distinguishes a regex hit from an LLM emission. Renamed for the
 * same reason as above. */
export type PatternRuleOrigin = 'pattern' | 'llm'

/**
 * A hint extracted from a failure.
 */
export interface Hint {
  text: string
  category: PatternRuleCategory
  source: PatternRuleOrigin
  errorFingerprint: string
  hitCount: number
  createdAt: Date
  phase?: Phase
  antipattern?: string
  element?: string
  selector?: string
}

/**
 * Information about a failure to be analyzed.
 */
export interface FailureInfo {
  phase: Phase
  error: string
  context?: string
  testName?: string
  file?: string
}

/**
 * Stored hints per phase.
 */
export interface StoredHints {
  generation: Hint[]
  execution: Hint[]
  healing: Hint[]
}
