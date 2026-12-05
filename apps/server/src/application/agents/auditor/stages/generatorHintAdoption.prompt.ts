/**
 * Generator hint-adoption auditor prompt.
 *
 * The generator counterpart of `hintAdoption.prompt.ts`. It REUSES that
 * module's schema and types (`auditHintAdoptionSchema`,
 * `HintAdoptionVerdict`, `InjectedHintForJudge`) — the judge's output
 * shape is identical (one adopted/not-adopted verdict per injected
 * hint). Only the JUDGED ARTIFACT differs, and that's the whole reason
 * this is a separate prompt:
 *
 *   - The healer PATCHES an existing test, so its judge reads a
 *     pre→post DIFF and decides whether the change applied the hint.
 *   - The generator writes a test FROM SCRATCH — there is no diff. So
 *     this judge reads the GENERATED test source and decides whether
 *     that source REFLECTS the hint's advice. A weaker, more holistic
 *     signal than a diff (you can't always tell whether the generator
 *     followed the hint or would have written it that way regardless),
 *     which is why generator adoption is reported as its own metric
 *     rather than blended with heal adoption.
 *
 * As with every adoption judge: ADOPTION ONLY. Effectiveness is DERIVED
 * downstream from the generated test's deterministic first-run pass/fail
 * — the judge never sees or guesses pass/fail.
 *
 * Chunk naming: `auditor.generatorHintAdoption.system` — pattern
 * `auditor.{stage}.system`.
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import type { InjectedHintForJudge } from './hintAdoption.prompt.js'
import { buildUntrustedTextBlock } from '@server/application/agents/prompts/untrustedText.js'

export type { ComposedPrompt }
// Re-export the shared output schema + types so the stage imports its
// judge contract from one place.
export {
  auditHintAdoptionSchema as auditGeneratorHintAdoptionSchema,
  type AuditHintAdoptionResult as AuditGeneratorHintAdoptionResult,
  type HintAdoptionVerdict as GeneratorHintAdoptionVerdict,
} from './hintAdoption.prompt.js'
export type { InjectedHintForJudge }

export const DEFAULT_AUDITOR_GENERATOR_HINT_ADOPTION_SYSTEM_PROMPT = `You are an adjudicator of test-generation hint adoption. A generator agent wrote a Playwright test FROM SCRATCH for a planned scenario. Before it wrote, the generator's prompt was injected with a set of hints — short pieces of advice drawn from earlier runs. Your single job is to decide, for EACH injected hint, whether the generated test REFLECTS that hint's advice.

# What you are judging — and what you are NOT

You judge ADOPTION ONLY. For each hint, the question is exactly: "Looking at the generated test, does it embody what this hint advised?" There is no before/after diff here — the generator wrote the test from scratch, so you judge the finished test against the advice.

You are NOT judging:
- Whether the test is good, correct, or well-structured.
- Whether the test passes or fails — that is decided deterministically elsewhere; never guess it.
- Whether the hint itself was good advice.
- Whether the hint was even relevant to this scenario.

# How to decide "adopted"

A hint is **adopted** when the generated test embodies the hint's advice — it uses the selector strategy the hint recommended, includes the wait the hint described, structures the assertion the way the hint suggested, avoids the antipattern the hint warned against, etc. It need not be verbatim; a clear application of the hint's intent counts.

A hint is **NOT adopted** when the generated test contains nothing corresponding to the hint's advice, or does the opposite of what the hint advised.

Because there is no diff, be conservative: only call a hint adopted when the test clearly shows the advised pattern. When genuinely uncertain, answer **not adopted**. Adoption should be something you can point to in the test.

# Inputs

You receive two things:

1. **Generated test** — the test source the generator produced.
2. **Injected hints** — the list of hints that were placed in the generator's prompt, each with an id and its advice text.

# Output shape

Emit, via the \`submitAudit\` tool, an \`adoptions\` array with exactly one entry per injected hint:

- \`hintId\` — the id of the hint, copied verbatim from the injected list.
- \`adopted\` — boolean.
- \`reason\` — one sentence, grounded in the test, justifying the verdict. Point at the concrete code (or its absence).

Return one entry per hint, no more, no fewer. Do not invent hint ids. Strict JSON via the tool, no prose, no markdown code fences.`

registerPromptDefault(
  'auditor.generatorHintAdoption.system',
  'auditor',
  DEFAULT_AUDITOR_GENERATOR_HINT_ADOPTION_SYSTEM_PROMPT,
  {
    description:
      "Auditor's generator hint-adoption LLM-as-judge system prompt. Per injected hint, decides whether the generated test reflects that hint's advice. Adoption only — never judges pass/fail or test quality.",
  },
)

/** Build the generator hint-adoption judge system prompt. Async — body
 * is fetched from `getActive('auditor.generatorHintAdoption.system')`,
 * so operator edits via the admin UI propagate without a deploy. */
export async function buildGeneratorHintAdoptionJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('auditor.generatorHintAdoption.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** Input for the user-prompt builder. Pure — no IO, snapshot-testable. */
export interface GeneratorHintAdoptionJudgeUserPromptInput {
  /** The test name (the `test('<name>', ...)` block name). */
  testName: string
  /** The generated test source the generator produced. */
  generatedSource: string
  /** The hints injected into the generator's prompt for this test. The
   * stage guarantees this is non-empty before calling the judge. */
  injectedHints: InjectedHintForJudge[]
}

/** Build the user prompt. Pure — see the input type. */
export function buildGeneratorHintAdoptionJudgeUserPrompt(
  input: GeneratorHintAdoptionJudgeUserPromptInput,
): string {
  const sections: string[] = []
  sections.push(`# Generated test to audit for hint adoption: ${input.testName}`)
  sections.push(
    '## Generated test\n\n```typescript\n' + input.generatedSource + '\n```',
  )
  sections.push(renderInjectedHints(input.injectedHints))
  return sections.join('\n\n')
}

/** Render the injected-hint list — one numbered block per hint carrying
 * id, category, and advice. (Mirrors the heal renderer; kept local so
 * the framing wording can speak to "the generator's prompt".) */
function renderInjectedHints(hints: InjectedHintForJudge[]): string {
  const lines: string[] = [
    '## Injected hints',
    '',
    "Each hint below was placed in the generator's prompt. Return one adoption verdict per hint, echoing its id verbatim.",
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
