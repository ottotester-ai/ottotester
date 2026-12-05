/**
 * `done` tool — analyzer variant.
 *
 * Submitted by the analyzer once it's extracted hints from a batch of
 * failures. Schema reflects the negative-hint shape the analyzer
 * produces.
 *
 * Schema shape:
 *
 *   1. `reasoning` — first field, required, 2-4 sentences, hard-capped
 *      at {@link REASONING_MAX_CHARS}. Follows the reasoning-first
 *      output rule; this tool was the first to adopt it.
 *      Persisted on the agent's `AgentExecution` row, not on the Hint.
 *   2. `hints[]` — each hint now carries structured fields
 *      (`insight`, `evidenceCitation`, `generalizabilityScope`,
 *      `antiPatternStructured`) in addition to the legacy
 *      `description` field. The legacy `description` stays on the
 *      schema for back-compat with the formatter / retriever's text
 *      index / Hint Memory UI — but it's auto-derived at persistence
 *      time from the structured fields (no LLM is expected to fill
 *      both).
 *   3. `summary` — unchanged.
 *
 * Pattern:
 *   1. Tool defined via `tool({ description, inputSchema, ... })`
 *      from `'ai'`.
 *   2. `inputSchema` is a zod schema; AI SDK infers TS types and
 *      validates incoming tool-call args against it automatically.
 *   3. No `execute` is supplied because `done` is a terminal
 *      structured-output tool — call sites pull args off
 *      `result.toolCalls[0].args` after `generateText` returns.
 */
import { tool } from 'ai'
import { z } from 'zod'

import { hintQualityGatesAsPromptText } from '@server/domain/hints/hintSpec.js'
import { reasoningField, REASONING_MAX_CHARS } from '@server/application/agents/shared/index.js'
import { HINT_EMISSION_CATEGORIES, hintCategorySchema } from './_shared/schemas.js'

/** Evidence-citation slot on the analyzer's hint emission. At
 * least one field must be set — the `.refine` below enforces the
 * "non-empty" invariant. Optional fields let the analyzer cite the
 * most-specific grounding it has; the `freeform` escape covers cases
 * where none of the typed slots fit (e.g. "the trace neighborhood
 * shows a gap at the moment of failure"). */
export const evidenceCitationSchema = z
  .object({
    failureIndex: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        '1-based index into the failure list this hint was extracted from. Omit when unsure — do not emit 0; ' +
          'the schema rejects 0 to keep "unknown" out of the auditable signal.',
      ),
    line: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('1-based line number in the test source the failure occurred at, when known.'),
    screenshotFrame: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('1-based index into the attached image batch (when a screenshot grounded the hint).'),
    traceEventIndex: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('1-based index into the rendered "actions leading up to failure" list, when the trace neighborhood grounded the hint.'),
    freeform: z
      .string()
      .max(280)
      .optional()
      .describe('Free-text citation when no typed slot fits — e.g. "page snapshot shows two matching elements." Keep it short.'),
  })
  .refine(
    (v) =>
      v.failureIndex !== undefined ||
      v.line !== undefined ||
      v.screenshotFrame !== undefined ||
      v.traceEventIndex !== undefined ||
      (v.freeform !== undefined && v.freeform.length > 0),
    {
      message:
        'evidence_citation must reference at least one of: failureIndex, line, screenshotFrame, traceEventIndex, or freeform.',
    },
  )
  .describe(
    'Where this hint came from: the failure / line / screenshot / trace step that grounds it. ' +
      'Required: at least one field must be set. Auditable groundedness signal.',
  )

export type AnalyzerEvidenceCitation = z.infer<typeof evidenceCitationSchema>

/** Generalizability scope of the hint. Used downstream by
 * retrieval (future) to scope hint surfacing — framework-wide hints
 * surface broadly; this-test hints stay narrow. Captured + persisted
 * today; retrieval doesn't filter on it yet. */
export const generalizabilityScopeSchema = z
  .enum(['this-test', 'this-page', 'this-application', 'framework-wide'])
  .describe(
    'Scope at which this hint applies. ' +
      '"this-test" — only relevant to the test it came from. ' +
      '"this-page" — applies to other tests touching the same page/route. ' +
      '"this-application" — applies across this application as a whole. ' +
      '"framework-wide" — Playwright pattern that applies to any project.',
  )

/** Hint extracted by the analyzer (structured form). Inferred
 * from the `inputSchema` but kept as a named export for downstream type
 * narrowing.
 *
 * The schema is required to carry the structured fields
 * (`insight`, `evidenceCitation`, `generalizabilityScope`) on every
 * emission. `antiPatternStructured` is conditionally required: when
 * the hint is about avoiding a pattern, it must be present. The
 * `description` field stays for back-compat but is OPTIONAL on input
 * — the analyzer fills the structured fields; the persistence layer
 * derives `description` (and the legacy `pattern` / `antipattern`
 * fields on the Hint doc) from them. */
export const analyzerHintSchema = z.object({
  category: hintCategorySchema,
  insight: z
    .string()
    .min(1)
    .describe(
      'Actionable advice — the "what to do instead" of the failure. ' +
        'Specific, concrete, and grounded in the failure evidence. ' +
        'Replace today\'s loose `description` blob with a focused single-statement insight. ' +
        'Example: "use getByRole(\'button\', { name: \'Submit\' }) instead of .submit-btn — strict-mode resolves cleanly."',
    ),
  evidenceCitation: evidenceCitationSchema,
  generalizabilityScope: generalizabilityScopeSchema,
  antiPatternStructured: z
    .string()
    .optional()
    .describe(
      'When this hint warns against a pattern (vs. only recommending one), the antipattern text. ' +
        'Conditionally required: REQUIRED when the hint is about avoiding a pattern; OPTIONAL when ' +
        'the hint only recommends one. Example: "do not use .submit-btn CSS selector — strict-mode ' +
        'resolves to three siblings."',
    ),
  element: z
    .string()
    .optional()
    .describe('For selector hints: the UI element this applies to'),
  selector: z
    .string()
    .optional()
    .describe('For selector hints: the correct selector to use'),
  sourceTest: z.string().describe('Name of the test this hint came from'),
  // Back-compat: legacy `description` field. Optional on input — new
  // emissions fill the structured fields instead and let the
  // persistence layer derive `description` from them. Kept on the
  // schema so an analyzer prompt-published edit that still emits the
  // old shape doesn't fail validation outright; we'll still validate
  // and persist what we can.
  description: z
    .string()
    .optional()
    .describe(
      'Legacy field — earlier callers filled this with free-form advice. New emissions should fill ' +
        '`insight` + (optional) `antiPatternStructured` instead; the persistence layer derives the ' +
        'rendered description from those structured fields. Leave this empty.',
    ),
  // Back-compat: legacy `antipattern` field. New emissions fill
  // `antiPatternStructured` instead.
  antipattern: z
    .string()
    .optional()
    .describe(
      'Legacy field — earlier callers filled this with the antipattern text. New emissions should ' +
        'fill `antiPatternStructured` instead. Leave this empty.',
    ),
})

export type AnalyzerHint = z.infer<typeof analyzerHintSchema>

export const analyzerDoneInputSchema = z.object({
  // Reasoning first. MUST be the first field so the LLM
  // fills it before committing to any hints. Cap is enforced by zod;
  // the prompt-language directive (composed into the system prompt by
  // `buildAnalyzerSystemPrompt`) restates it.
  reasoning: reasoningField(),
  hints: z
    .array(analyzerHintSchema)
    .describe(
      'Hints extracted from the test failures.\n\n' +
        'Each hint must meet these rules (enforced at persistence; underspecified hints are rejected):\n' +
        hintQualityGatesAsPromptText() +
        '\n\nStructured-extraction discipline:\n' +
        '- Fill `insight` with the actionable advice (the "what to do instead"). Specific and grounded.\n' +
        '- Fill `evidenceCitation` pointing at the failure / line / screenshot / trace step the hint came from. At least one field is required.\n' +
        '- Fill `generalizabilityScope` with the right scope ("this-test" / "this-page" / "this-application" / "framework-wide").\n' +
        '- Fill `antiPatternStructured` when the hint warns against a pattern (required-when-applicable).\n' +
        '- Leave the legacy `description` and `antipattern` fields empty; the persistence layer derives them.\n',
    ),
  summary: z.string().describe('Brief summary of the analysis'),
})

export type AnalyzerDoneInput = z.infer<typeof analyzerDoneInputSchema>

/** AI SDK tool object for the analyzer's terminal `done` call. */
export const analyzerDoneTool = tool({
  description: 'Submit the extracted hints from failure analysis.',
  inputSchema: analyzerDoneInputSchema,
})

/** Back-compat factory: returns the legacy OpenAI `ChatCompletionTool`
 * shape. The heal-side path (`extractHintsFromHeals`) reads
 * `analyzerDoneTool` directly via `callLlm`. No caller outside the
 * tests is left, so this function can be deleted. */
export function getAnalyzerDoneTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'done',
      description: 'Submit the extracted hints from failure analysis.',
      parameters: {
        type: 'object',
        properties: {
          reasoning: {
            type: 'string',
            maxLength: REASONING_MAX_CHARS,
            description:
              'Brief reasoning (2-4 sentences, hard cap 500 characters) explaining why your output is what it is. ' +
              'Fill this BEFORE any other field.',
          },
          hints: {
            type: 'array',
            description:
              'Hints extracted from the test failures.\n\n' +
              'Each hint must meet these rules (enforced at persistence; underspecified hints are rejected):\n' +
              hintQualityGatesAsPromptText(),
            items: {
              type: 'object',
              properties: {
                category: {
                  type: 'string',
                  enum: [...HINT_EMISSION_CATEGORIES],
                  description: 'Type of hint',
                },
                insight: {
                  type: 'string',
                  description: 'Actionable advice — specific, concrete, grounded in the failure.',
                },
                evidenceCitation: {
                  type: 'object',
                  description:
                    'Where this hint came from. At least one of failureIndex / line / screenshotFrame / traceEventIndex / freeform must be set.',
                  properties: {
                    failureIndex: { type: 'integer', minimum: 1 },
                    line: { type: 'integer', minimum: 1 },
                    screenshotFrame: { type: 'integer', minimum: 1 },
                    traceEventIndex: { type: 'integer', minimum: 1 },
                    freeform: { type: 'string', maxLength: 280 },
                  },
                },
                generalizabilityScope: {
                  type: 'string',
                  enum: ['this-test', 'this-page', 'this-application', 'framework-wide'],
                  description: 'Scope at which this hint applies.',
                },
                antiPatternStructured: {
                  type: 'string',
                  description: 'When the hint warns against a pattern, the antipattern text. Required-when-applicable.',
                },
                description: { type: 'string', description: 'Legacy free-form description — leave empty; derived from insight.' },
                antipattern: { type: 'string', description: 'Legacy antipattern — leave empty; use antiPatternStructured.' },
                element: { type: 'string', description: 'For selector hints: the UI element this applies to' },
                selector: { type: 'string', description: 'For selector hints: the correct selector to use' },
                sourceTest: { type: 'string', description: 'Name of the test this hint came from' },
              },
              required: ['category', 'insight', 'evidenceCitation', 'generalizabilityScope', 'sourceTest'],
            },
          },
          summary: { type: 'string', description: 'Brief summary of the analysis' },
        },
        required: ['reasoning', 'hints', 'summary'],
      },
    },
  }
}

/**
 * Render a structured analyzer hint into the legacy `description`
 * blob shape so older readers (formatter, retriever lexical match,
 * Hint Memory UI) keep working unchanged.
 *
 * Returns ONLY the insight text (or the legacy `description` for
 * older emissions). The antipattern is NOT inlined here even when
 * present — the extractor's `toCandidate` populates `antipattern`
 * separately, and downstream consumers (formatter's `(avoid: ...)`
 * suffix, the embed-text builder's `Antipattern:` line, the text
 * index) render the antipattern from THAT field. Inlining the
 * antipattern here too would double-weight it in the text index and
 * produce duplicated "avoid" strings in formatted output.
 *
 * Exported because the extractor calls it on every structured hint
 * before mapping to a `HintCandidate` — the persistence layer doesn't
 * know about the structured shape, so the bridge happens at the
 * extractor's `toCandidate` seam.
 */
export function deriveDescriptionFromStructured(hint: AnalyzerHint): string {
  // Prefer the new structured `insight`; fall back to the legacy
  // `description` field for old emissions / operator-edited prompts
  // that still produce the old shape. Antipattern stays out of this
  // string by design — see docblock above.
  return hint.insight?.trim() || hint.description?.trim() || ''
}
