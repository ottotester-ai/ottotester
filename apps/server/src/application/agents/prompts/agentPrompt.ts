/**
 * Agent Prompt threading — surfaces the user-authored Agent Prompt
 * (per-template prompt primer, persisted as `Variant.aiInstructions`,
 * relabeled \"Agent Prompt\" in the UI) into the healer + analyzer
 * system prompts so those agents can keep their heal/hint choices
 * consistent with stated user intent.
 *
 * Concrete failure case this addresses: the G2X login fixture
 * had an Agent Prompt saying \"Do not use social media login options,
 * regular username/password using saved credentials\", yet the
 * heal-side analyzer extracted a hint instructing future generators
 * to assert the LinkedIn OAuth button visibility as the
 * post-submit success criterion. The analyzer had no view of the
 * user's prompt; it could only reason from the diff between failing
 * and healed code. This module closes that loop.
 */

/** The wrapper line — exact 10-word framing settled when this was
 * designed. Names source (Agent Prompt), names author (template
 * author), labels weight (binding constraints) so the LLM doesn't
 * treat it as decoration. */
const WRAPPER_LINE =
  '**Agent Prompt from the template author — treat as binding constraints:**'

/** Suppression directives, agent-kind aware. Analyzer phases talk
 * about \"emitting hints\"; the healer talks about \"applying fixes\".
 * Same intent, different surface. */
const ANALYZER_DIRECTIVE =
  '**Constraint check.** Before emitting any hint, verify it does not contradict ' +
  'the Agent Prompt above. If a candidate hint would conflict, suppress it and ' +
  'briefly note the conflict reason in your reasoning.'

const HEALER_DIRECTIVE =
  '**Constraint check.** Before applying a fix, verify it does not contradict ' +
  'the Agent Prompt above. If the fix you would otherwise make would conflict ' +
  'with the user\'s stated intent, prefer `done(fixed: false)` with a `reason` ' +
  'explaining the conflict over a fix that violates the user request.'

export type AgentPromptKind = 'analyzer' | 'healer'

/** True iff the value carries usable text (non-empty after trimming). */
export function hasAgentPrompt(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/** Render the user's Agent Prompt as a markdown blockquote, preceded
 * by the locked wrapper line. Multi-line input is preserved with each
 * line prefixed `> ` so the model sees a coherent block (and so a
 * stray sentence in the middle can't accidentally read as a sibling
 * to the wrapper). */
export function renderAgentPromptBlock(value: string): string {
  const quoted = value
    .trim()
    .split(/\r?\n/)
    // Treat whitespace-only lines as blank too. A literal `>    ` line
    // can read as an indented code block inside the quote and subtly
    // change how the model parses the prompt — a bare `>` is the safe
    // form for any logically-empty line.
    .map(line => (line.trim().length === 0 ? '>' : `> ${line}`))
    .join('\n')
  return `${WRAPPER_LINE}\n\n${quoted}`
}

/** Suppression directive for the analyzer — used by both the failure-
 * and heal-side analyzer phases. Append AFTER the existing
 * \"What Makes a Good Hint\" rubric (or its current equivalent). */
export function analyzerSuppressionDirective(): string {
  return ANALYZER_DIRECTIVE
}

/** Suppression directive for the healer — appended after the existing
 * \"Key principles\" / pre-done checklist section. */
export function healerSuppressionDirective(): string {
  return HEALER_DIRECTIVE
}

/** Convenience: the full block (wrapper + quoted prompt + directive)
 * for callers that prefer a single insert point. The analyzer prompts
 * insert wrapper + quoted block at the top and the directive at the
 * end of the rubric, so they don't use this; healer.ts inlines it
 * differently. Exposed for tests + future consumers. */
export function renderAgentPromptWithDirective(
  value: string,
  kind: AgentPromptKind,
): string {
  const directive = kind === 'analyzer' ? ANALYZER_DIRECTIVE : HEALER_DIRECTIVE
  return `${renderAgentPromptBlock(value)}\n\n${directive}`
}
