/**
 * Shared zod fragments for the `done.*` tools.
 *
 * Several `done` tool schemas overlap (the analyzer and generator both
 * emit hint-shaped objects keyed off the same category enum). Factor
 * the truly-duplicated fragments here so a future enum addition (e.g.
 * a new hint category) is a one-line edit instead of four hunts.
 *
 * Scope is intentionally narrow: only fragments that are *literally
 * identical* across multiple tools. Field descriptions that vary
 * caller-to-caller stay inline at the call site to preserve the
 * existing prompt text exactly.
 */
import { z } from 'zod'

/** Categories the PLANNER uses for plan items.
 *
 * Kept whole on purpose. `plan.ts` and `updatePlan.ts` build
 * the planner's item schema from this tuple, where `structure` means a
 * real thing — a step about how the page is laid out. Lessons stopped
 * using that value; plan items did not. Narrowing this would have
 * quietly changed the planner's vocabulary while trying to change the
 * analyzer's.
 *
 * Exported as a const tuple so it can be reused both in `z.enum(...)`
 * (AI SDK shape) and in the back-compat OpenAI tool's `enum: [...]`
 * JSON-schema array. */
export const HINT_CATEGORIES = [
  'selector',
  'timing',
  'navigation',
  'interaction',
  'assertion',
  'structure',
] as const

/** Categories an agent may EMIT as a lesson.
 *
 * `structure` is gone because it had no definition and became the
 * bucket for anything that did not fit the others, filling with
 * generic Playwright advice that teaches nothing about the app under
 * test. `syntax` is here because the pattern catalog's most reliable
 * rules were being remapped onto `structure` and were indistinguishable
 * from that advice.
 *
 * Deliberately NOT the same tuple as `HINT_CATEGORIES` above. Rows
 * already stored under `structure` stay readable; see `HintCategory`
 * in the Hint model for the full stored vocabulary. */
export const HINT_EMISSION_CATEGORIES = [
  'selector',
  'timing',
  'navigation',
  'interaction',
  'assertion',
  'syntax',
] as const

/** Zod enum for the category an agent may emit. Used by the analyzer
 * hint and generator observation schemas. */
export const hintCategorySchema = z.enum(HINT_EMISSION_CATEGORIES)

export type HintCategory = z.infer<typeof hintCategorySchema>
