/**
 * Shared `reasoning` field for agent forced-output tools.
 *
 * Every LLM-powered agent that emits via a forced tool gets a required
 * FIRST field named `reasoning`. Soft cap of 2-4 sentences in prose;
 * hard cap of {@link REASONING_MAX_CHARS} characters enforced by zod
 * validation. Filling reasoning first — before any committed output —
 * lets the LLM justify before deciding, improves answer quality, creates
 * an audit trail, and makes debugging tractable.
 *
 * This module is the single source of truth for:
 *   - the cap value,
 *   - the zod schema fragment every agent spreads into its tool input,
 *   - the prompt-language helper {@link reasoningFirstDirective} (sibling
 *     module) that every agent composes into its system prompt.
 *
 * Per-agent rollout: the analyzer beachhead is the first consumer;
 * planner, generator, healer, and scanner follow in independent PRs (the
 * auditor is exempt — it already carries per-dimension `rationale`).
 */
import { z } from 'zod'

/** Hard cap on the `reasoning` string, in characters. Zod validation
 * rejects over-cap input outright; the prompt-language directive (see
 * {@link reasoningFirstDirective}) restates the cap as the soft "2-4
 * sentences" target. Brief reasoning beats verbose — the goal is "think
 * before speaking," not "essay before speaking." 500 chars
 * comfortably holds 2-4 sentences at average prose density. */
export const REASONING_MAX_CHARS = 500

/** Description text embedded into the zod schema for the `reasoning`
 * field. Locked at module scope so every agent emits the same
 * description verbatim — LLMs read field descriptions when filling
 * forced-tool input, and inconsistent wording would let one agent's
 * behavior drift from another's. */
export const REASONING_FIELD_DESCRIPTION =
  'Brief reasoning (2-4 sentences, hard cap 500 characters) describing why your output is what it is. ' +
  'Fill this field BEFORE filling any other output — chain-of-thought first, conclusion after.'

/**
 * Return the zod schema fragment for the `reasoning` field. Spread this
 * into every agent's forced-tool `inputSchema` as the FIRST field. Field
 * order matters — LLMs respect declared order and fill `reasoning`
 * first when it leads the schema.
 *
 * Returns a fresh schema object on each call so callers can compose
 * without aliasing — zod schemas are immutable in practice but the
 * pattern (build, don't share) matches how the AI SDK's `tool()` helper
 * expects to receive its input schema.
 *
 * Usage:
 * ```ts
 * const myDoneInputSchema = z.object({
 *   reasoning: reasoningField(),
 *   // ...other fields
 * })
 * ```
 */
export function reasoningField(): z.ZodString {
  return z
    .string()
    .min(1, 'reasoning is required')
    .max(REASONING_MAX_CHARS, `reasoning must be at most ${REASONING_MAX_CHARS} characters`)
    .describe(REASONING_FIELD_DESCRIPTION)
}
