/**
 * Candidate refiner prompt.
 *
 * The refiner is a SECOND pass after the proposer, with one job: identify
 * what a Playwright BROWSER test cannot verify and mark it for removal.
 * It never writes or rewrites a test — its structured output is a REMOVAL
 * LIST (see `refineCandidates.ts`), so it cannot fabricate an assertion.
 *
 * Why a separate pass rather than a stronger proposer prompt: the guard
 * lives in the proposer prompt already (v4, auto-reseeded) and the model
 * still shipped an unzip/`git log` test — during generation it is
 * torn between fidelity to the source doc (which literally describes
 * unzipping) and testability, and fidelity wins. A pass whose ONLY job is
 * testability has no such competition.
 *
 * Model + temperature reuse the proposer's resolved config (the refiner
 * runs inside `proposeCandidates`); the prompt versions independently as
 * `refiner.system`, admin-editable and auto-reseeded on boot.
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { buildBrowserObservabilityBlock } from '@server/application/agents/prompts/browserObservability.js'
import type { ProposedCandidateRaw } from './proposeCandidates.js'
import { buildUntrustedTextBlock, quoteOutsideText } from '@server/application/agents/prompts/untrustedText.js'

export type { ComposedPrompt }

/** Program-dimension version of the refiner. Bump when
 * `refineCandidates.ts`'s output schema or apply logic changes in a way
 * that shifts what gets removed. Prompt edits version independently via
 * the active `refiner.system` PromptVersion id. */
export const REFINER_VERSION = 'refine-candidates@2'

const DEFAULT_REFINER_SYSTEM_PROMPT = `You are a strict test reviewer. You review proposed BROWSER test candidates and remove anything a browser test cannot verify. You do NOT write, reword, or invent tests — you only identify what to REMOVE.

"What a browser test can and cannot verify" is defined below; apply it. Each candidate has numbered steps; each step has an optional action and numbered expects (assertions).

- Remove any expect whose check is out of reach per that definition.
- Remove a WHOLE step when its action and all of its expects are out of reach (e.g. "Unzip the downloaded file").
- Drop the WHOLE candidate only when its core objective is out of reach — nothing about it is confirmable on screen (e.g. "Verify the exported CSV file's contents").
- For a MIXED step — a UI action bundled with an out-of-reach check — keep the action and its browser-observable expects and remove ONLY the out-of-reach expects.
- Comparing what the page shows is browser-observable: the results of one search against another, a count before and after, an item present or absent in a list. Do NOT remove such a check.
- When the SOURCE DOCUMENT is shown, drop a WHOLE candidate whose feature the document text never mentions (an operator, option, symbol or screen it does not name). Judge by meaning, not exact words. Do NOT drop a candidate because the document is brief about it; drop it only when the document gives no basis for it at all. When the source is marked as having images you cannot see, do not drop anything for this reason.

## Output
Return \`edits\`: one entry per candidate you change, referencing it by the \`index\` shown. For each, set \`removeSteps\` (whole-step indices), \`removeExpects\` ({ step, expects: [indices] }), or \`dropCandidate: true\`, plus a one-line \`reason\`. Set any of those three you do not use to null. Do NOT return an entry for a candidate you leave unchanged. Never add or reword anything — you only remove.`

registerPromptDefault(
  'refiner.system',
  'refiner',
  DEFAULT_REFINER_SYSTEM_PROMPT,
  {
    description:
      "Candidate-refiner system prompt — a second pass after the proposer that marks browser-untestable steps/expects for removal. Output is a removal list, never rewritten text, so it cannot fabricate. One-shot generateObject.",
  },
)

/** Build the refiner system prompt for one call. Fetches the active
 * `refiner.system` body (admin-editable; falls back to the code-bundled
 * default when Mongo has no version). No tokens to interpolate. */
export async function buildRefinerSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('refiner.system')
  // The same shared browser-observability definition the proposer
  // and planner compose. Appended after the body; version threaded through
  // `additionalSources` for the trace.
  const bo = await buildBrowserObservabilityBlock()
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + bo.block + untrusted.block, [bo.source, untrusted.source])
}

/** Render the candidates to review, with the stable indices the refiner
 * references in its removal list. A step with no action reads as
 * "(verify only)", matching the planner/UI convention. */
export function buildRefinerUserPrompt(
  candidates: readonly ProposedCandidateRaw[],
  source: {
    /** The text the candidates were proposed from, so the refiner can
     * drop one the source gives no basis for. Omitted by callers that
     * have none; the refiner then judges browser reach only. */
    documentText?: string
    /** The proposer also read images the refiner cannot see (screenshots
     * on an imported issue). A test grounded in one would look
     * unsupported by the text, so the refiner is told not to drop for
     * that reason. */
    hadImages?: boolean
  } = {},
): string {
  const blocks = candidates.map((c, ci) => {
    const header = `[${ci}] ${c.name}\n  ${c.description}`
    if (!c.steps || c.steps.length === 0) return `${header}\n  (no steps)`
    const steps = c.steps.map((s, si) => {
      const action = s.perform ? s.perform : '(verify only)'
      const expects = s.expect
        .map((e, ei) => `      expect[${ei}]: ${e.description}`)
        .join('\n')
      return `    step[${si}] ${action}\n${expects}`
    }).join('\n')
    return `${header}\n  steps:\n${steps}`
  })
  const sourceBlock = source.documentText
    ? [
        '## SOURCE DOCUMENT',
        ...(source.hadImages
          ? ['(The source also had images you cannot see. Do not drop any candidate as unsupported by this text.)']
          : []),
        '',
        quoteOutsideText('source document', source.documentText),
        '',
        '## CANDIDATES',
        '',
      ].join('\n')
    : ''
  return (
    'Review these candidates and return only the removals a browser test requires.\n\n'
    + sourceBlock
    + blocks.join('\n\n')
  )
}
