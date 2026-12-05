/**
 * Hint-adoption auditor prompts.
 *
 * Mirrors the healer-stage prompt module's shape so the auditor
 * scaffolding stays uniform: a zod schema for the judge's structured
 * output, a code-bundled `DEFAULT_*` system-prompt constant registered
 * as the fallback via `registerPromptDefault`, and pure build
 * functions. The body is fetched at runtime from
 * `promptRepo.getActive('auditor.hintAdoption.system')` — operators
 * edit it via the admin UI without a deploy.
 *
 * What this judge does — and what it deliberately does NOT.
 *
 * The hint-adoption judge answers exactly one question per injected
 * hint: *was this hint's advice applied in the pre→post heal diff?* It
 * judges ADOPTION — a binary about the change the healer actually made
 * — not whether the heal was good and not whether the test passed.
 * Effectiveness (`effectiveCount`) and failure (`failureCount`) are
 * DERIVED downstream from the deterministic verification result the
 * healer auditor already has; the judge is never asked "did it pass."
 * Keeping the LLM's job to adoption-only is what makes the efficacy
 * loop debuggable: the one subjective call is isolated, everything
 * else is arithmetic.
 *
 * Grain: per healed test. One judge call sees the pre-heal source, the
 * post-heal source, and the full list of hints injected into the
 * healer's prompt for that heal; it returns one verdict per hint.
 *
 * Chunk naming: `auditor.hintAdoption.system` — pattern
 * `auditor.{stage}.system`, consistent with `auditor.healer.system`
 * etc.
 */
import { z } from 'zod'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildUntrustedTextBlock } from '@server/application/agents/prompts/untrustedText.js'

// Re-export ComposedPrompt for the stage runner that imports the build
// function from here. The canonical home is `promptComposer.ts`.
export type { ComposedPrompt }

// ── zod schema (judge's structured output) ────────────────────────

/** One per-hint adoption verdict. `hintId` echoes the id from the
 * injected set so the stage can join verdicts back to hints without
 * positional fragility; `adopted` is the binary call; `reason` is a
 * one-sentence justification grounded in the diff. */
const hintAdoptionVerdictSchema = z.object({
  /** Echoes the injected hint's id verbatim — the join key back to
   * the `Hint` row. The stage drops any verdict whose id is not in
   * the injected set (defensive against a hallucinated id). */
  hintId: z.string(),
  /** True iff the pre→post diff applies what this hint advised. */
  adopted: z.boolean(),
  /** One-sentence justification, grounded in the diff. Persisted
   * nowhere in slice 2 — it rides the trace + judge output for
   * debuggability; the Analytics surface (slice 6) may surface it. */
  reason: z.string(),
})

export const auditHintAdoptionSchema = z.object({
  /** One verdict per injected hint. The judge is instructed to return
   * exactly one entry per hint it was given; the stage tolerates
   * missing / extra / duplicate ids defensively. */
  adoptions: z.array(hintAdoptionVerdictSchema),
})

export type AuditHintAdoptionResult = z.infer<typeof auditHintAdoptionSchema>
export type HintAdoptionVerdict = z.infer<typeof hintAdoptionVerdictSchema>

// ── System prompt (registered as code-bundled fallback) ───────────

/** Verbatim copy of the hint-adoption judge's system prompt as it
 * ships. Registered as the code-bundled fallback for
 * `auditor.hintAdoption.system` — if Mongo is unreachable or the
 * prompt has not been seeded, `getActive(...)` returns this body.
 *
 * Zero interpolation tokens — the rubric is purely static.
 *
 * Rollout note (same as the other stages): edits to this constant
 * only propagate to deployments where the prompt has NOT been
 * published via the admin UI. To roll a body change to a live
 * deployment, an operator must publish a new version. */
export const DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT = `You are an adjudicator of test-heal hint adoption. A healer agent took a failing Playwright test and edited it to make it pass. Before it ran, the healer's prompt was injected with a set of hints — short pieces of advice drawn from earlier runs. Your single job is to decide, for EACH injected hint, whether the healer actually APPLIED that hint's advice in the change it made.

# What you are judging — and what you are NOT

You judge ADOPTION ONLY. For each hint, the question is exactly: "Looking at the diff between the pre-heal test and the healed test, did the healer apply what this hint advised?"

You are NOT judging:
- Whether the heal was good, correct, or surgical.
- Whether the healed test passes or fails — that is decided deterministically elsewhere; never guess it.
- Whether the hint itself was good advice.
- Whether the hint was even relevant to this failure.

A hint can be adopted in a heal that later fails, and a hint can go un-adopted in a heal that passes. Keep your verdict strictly about the observed change.

# How to decide "adopted"

A hint is **adopted** when the pre→post diff contains a change that applies the hint's advice — the healer used the selector strategy the hint recommended, added the wait the hint described, restructured the assertion the way the hint suggested, avoided the antipattern the hint warned against, etc. The change need not be verbatim; a clear application of the hint's intent counts.

A hint is **NOT adopted** when:
- The diff contains no change corresponding to the hint's advice, OR
- The relevant code was already in the hint-recommended form before the heal (the healer did not need to act — the hint advice was pre-satisfied; this is "not adopted" because the healer applied nothing), OR
- The healer changed the same area but in a way that contradicts or ignores the hint.

When genuinely uncertain whether a change applies a hint, answer **not adopted**. Adoption should be a change you can point to.

# Inputs

You receive three things:

1. **Pre-heal test** — the test source as it entered the healer (the failing version).
2. **Healed test** — the healer's final output.
3. **Injected hints** — the list of hints that were placed in the healer's prompt, each with an id and its advice text.

# Output shape

Emit, via the \`submitAudit\` tool, an \`adoptions\` array with exactly one entry per injected hint:

- \`hintId\` — the id of the hint, copied verbatim from the injected list.
- \`adopted\` — boolean.
- \`reason\` — one sentence, grounded in the diff, justifying the verdict. Point at the concrete change (or its absence).

Return one entry per hint, no more, no fewer. Do not invent hint ids. Strict JSON via the tool, no prose, no markdown code fences.`

registerPromptDefault(
  'auditor.hintAdoption.system',
  'auditor',
  DEFAULT_AUDITOR_HINT_ADOPTION_SYSTEM_PROMPT,
  {
    description:
      "Auditor's hint-adoption LLM-as-judge system prompt. Per injected hint, decides whether the healer applied that hint's advice in the pre→post diff. Adoption only — never judges pass/fail or heal quality.",
  },
)

// ── Build functions ───────────────────────────────────────────────

/** Build the hint-adoption judge system prompt. Async because the
 * body is fetched from `promptRepo.getActive('auditor.hintAdoption.system')`
 * — operator edits via the admin UI propagate without a deploy.
 * Returns a `ComposedPrompt` carrying the fetched body plus name +
 * version metadata the runner stamps on the agent span. */
export async function buildHintAdoptionJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.hintAdoption.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** One injected hint as rendered into the judge's user prompt. */
export interface InjectedHintForJudge {
  /** The hint's `_id` — the join key the judge echoes back. */
  hintId: string
  /** The hint's advice text — `pattern` is the primary field; the
   * stage falls back through the other descriptive fields so an empty
   * `pattern` does not produce a contentless hint. */
  advice: string
  /** Optional category label, surfaced so the judge can read the
   * hint's domain (selector / timing / assertion …). */
  category?: string
}

/** Input shape for the user-prompt builder. Pure function — no env
 * reads, no IO, no time. Snapshot-testable. */
export interface HintAdoptionJudgeUserPromptInput {
  /** The test name (the `test('<name>', ...)` block name). */
  testName: string
  /** Pre-heal test source — the test as it entered the healer. */
  originalSource: string
  /** The healer's final output for this test. */
  healedSource: string
  /** The hints injected into the healer's prompt for this heal. The
   * stage guarantees this is non-empty before calling the judge. */
  injectedHints: InjectedHintForJudge[]
}

/** Build the user prompt. Pure — see `HintAdoptionJudgeUserPromptInput`. */
export function buildHintAdoptionJudgeUserPrompt(input: HintAdoptionJudgeUserPromptInput): string {
  const sections: string[] = []
  sections.push(`# Heal to audit for hint adoption: ${input.testName}`)

  sections.push(
    '## Pre-heal test (the failing version)\n\n```typescript\n' +
      input.originalSource +
      '\n```',
  )

  sections.push(
    "## Healed test (the healer's final output)\n\n```typescript\n" +
      input.healedSource +
      '\n```',
  )

  sections.push(renderInjectedHints(input.injectedHints))

  return sections.join('\n\n')
}

/** Render the injected-hint list. Each hint is a numbered block
 * carrying its id, category, and advice so the judge can both read
 * the advice and echo the id back verbatim. */
function renderInjectedHints(hints: InjectedHintForJudge[]): string {
  const lines: string[] = [
    '## Injected hints',
    '',
    'Each hint below was placed in the healer\'s prompt. Return one adoption verdict per hint, echoing its id verbatim.',
    '',
  ]
  hints.forEach((h, i) => {
    lines.push(`### Hint ${i + 1}`)
    lines.push(`- id: ${h.hintId}`)
    if (h.category) lines.push(`- category: ${h.category}`)
    lines.push(`- advice: ${h.advice}`)
    lines.push('')
  })
  return lines.join('\n').trimEnd()
}
