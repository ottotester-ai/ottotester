/**
 * Shared system-prompt block for reasoning-first output discipline.
 *
 * Every LLM-powered agent that fills a `reasoning`-bearing tool gets this
 * directive composed into its system prompt. Names the convention, restates
 * the soft cap, and locks the order ("reasoning first, conclusion after").
 *
 * The schema-level enforcement lives in {@link ./reasoningField | reasoningField}
 * — declaring `reasoning` as the first field of the tool input is what
 * actually makes the LLM fill it first. This directive is the explanatory
 * companion: the schema enforces order; the prompt explains why and what
 * counts as good reasoning. Both are needed — the schema without the
 * prompt produces lazy reasoning strings, the prompt without the schema
 * lets the LLM emit reasoning AFTER the conclusion (or skip it).
 */
import { REASONING_MAX_CHARS } from './reasoningField.js'

/**
 * Return the reasoning-first system-prompt block. Every agent's
 * `buildSystemPrompt` composes this in BEFORE the agent-specific rubric
 * — placement matters: the LLM reads top-down and the directive needs
 * to be in scope before any output-shape guidance.
 *
 * No interpolation params: every agent gets the same wording, the same
 * cap, the same framing. Per-agent variance would dilute the shared
 * abstraction and produce reasoning of inconsistent quality across the
 * agent fleet — out of scope by design.
 */
export function reasoningFirstDirective(): string {
  return `# Reasoning-first output discipline

When you fill the forced-output tool below, the FIRST field you fill is \`reasoning\`. Think before you commit — 2-4 sentences explaining WHY your output is what it is, what evidence led you there, and what alternatives you considered and rejected. Then fill the rest of the output.

Reasoning is bounded:
- Soft cap: 2-4 sentences.
- Hard cap: ${REASONING_MAX_CHARS} characters. Over-cap input is rejected by validation; you will get one retry to shorten it.

Good reasoning is brief and specific. Bad reasoning rephrases the conclusion ("I chose X because X is the right choice"). Reference the specific evidence (failure index, page-snapshot fragment, trace step) that drove your call. If the evidence is ambiguous, name the ambiguity — that's the auditable signal a reviewer needs.

This is not chain-of-thought scratch space. The reasoning field is persisted, queried, and read by reviewers. Write it like you'd write a one-paragraph diff justification, not like you'd think to yourself.`
}
