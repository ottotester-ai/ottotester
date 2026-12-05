/**
 * GenerationPlanAnalysisPrompt — system + user prompt builders for
 * extracting hints from the generator's plans.
 *
 * Where the failure-side analyzer (`prompts/analyzer.ts`) and the
 * heal-side analyzer (`prompts/healAnalysis.ts`) read terminal-script
 * artifacts and generalize what went wrong / what the healer did,
 * this analyzer reads the *generator's own plan-as-living-document*.
 *
 * **Healer vs generator status semantics (load-bearing asymmetry).**
 * The healer agent can only legitimately claim `'tried'` on its plan
 * items because Playwright re-runs the script AFTER the heal loop
 * exits — verification happens outside the agent's reach, so its
 * highest in-loop claim is "edit applied, awaiting verifier".
 * The heal-side extractor therefore treats `'tried'` as the primary
 * positive signal (see `prompts/healAnalysis.ts`).
 *
 * The generator agent, by contrast, drives the browser live via the
 * MCP tools — when it clicks a locator and observes the expected
 * result, or runs an assertion and sees it pass during exploration,
 * that IS verification. So the generator's prompt instructs it to
 * mark successfully executed items as `'verified'`, and this
 * analyzer correspondingly treats `'verified'` as the primary
 * positive signal and skips `'tried'` (genuinely unsettled — the
 * generator hadn't observed the outcome yet when it published).
 *
 * Failed items in both pipelines are antipatterns. The asymmetry
 * only touches what counts as a positive signal.
 *
 * Mirrors `healAnalysis.ts` for prompt-fidelity threading
 * (application-context block, agent-prompt wrapper, suppression
 * directive) so the same `runExtractionLlmCall` core can dispatch
 * both with the same `analyzerDoneTool` schema.
 */
import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from './applicationContext.js'
import { analyzerSuppressionDirective, hasAgentPrompt, renderAgentPromptBlock } from './agentPrompt.js'
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from './promptComposer.js'
import type { GeneratorAttempt } from '@server/application/agents/generator.js'
import { buildUntrustedTextBlock } from './untrustedText.js'

// Re-export ComposedPrompt for callers that import the build function
// from here. The canonical home is `promptComposer.ts`; this is a
// convenience re-export so the extractor only needs one import path.
export type { ComposedPrompt }

export interface GenerationPlanAnalysisPromptContext {
  appName: string
  attempts: GeneratorAttempt[]
}

/** Render what the generator reported noticing, as raw material for
 * the analyzer to judge. Framed as observations rather than
 * findings on purpose: the generator used to file these itself, and
 * 594 of the 617 it filed were never adopted by any agent, so the
 * prompt has to make clear they arrive unjudged. */
function renderObservations(attempt: GeneratorAttempt): string {
  const observations = attempt.observations ?? []
  if (observations.length === 0) return ''
  const rows = observations.map(o => {
    const target = o.element || o.selector
    const avoid = o.antipattern ? ` [avoid: ${o.antipattern}]` : ''
    return `- [${o.category}] ${o.description}${target ? ` (${target})` : ''}${avoid}`
  })
  return `**Generator observations** (raw, unjudged - apply the first question to each):\n${rows.join('\n')}\n`
}

/** Verbatim copy of the analyzer generation-plan-extraction system
 * prompt as it shipped before it became editable in the admin UI.
 * Registered as the
 * code-bundled fallback for
 * `analyzer.generation_plan_extraction.system` — if Mongo is
 * unreachable or hasn't been seeded yet, `promptRepo.getActive(...)`
 * returns this body and the agent runs unchanged. After an operator
 * publishes a new version via the admin UI, the published body wins.
 *
 * No `{{token}}` interpolations: the four optional pieces
 * (application-context prefix, agent-prompt prefix, suppression
 * suffix) stay code-side because they format per-variant data and
 * structural plumbing, not body content. */
const DEFAULT_ANALYZER_GENERATION_PLAN_EXTRACTION_SYSTEM_PROMPT = `You are a Playwright Test Analyzer specializing in extracting reusable patterns from successful test generation runs.

The generator agent wrote new Playwright tests by exploring the application live, then recorded the approaches it settled on as a structured plan. It may also have reported loose observations it made along the way. Your job is to decide which of that is worth remembering, and to write those as hints the test generator should follow on future tests.

You are the only thing that decides. The generator proposes; it does not get a vote.

# The First Question: Would Anyone Have Guessed It?

Before anything else, ask of every candidate hint: **could a competent agent, looking at this page, have worked this out on its own?**

If yes, it is not a hint. Drop it. The generator has the page in front of it and can read the DOM; telling it what is plainly there wastes the space and buries the hints that matter.

NOT worth keeping:
- "The username field can be located with input[name='username']" - visible on the page
- "Navigate to the login page at /web/index.php/auth/login" - visible on the page
- "Wrap each step in await test.step()" - generic Playwright advice, nothing to do with this app

Worth keeping:
- "The Username search field is the SECOND textbox (nth(1)), not the first" - contradicts the obvious guess
- "The User Role dropdown is a custom component; click the wrapper, a select won't work" - an agent would try select and fail
- "The Add button has a special character prefix in its accessible name" - invisible until it breaks
- "The upload page stays on the same URL after submission; it does not navigate" - contradicts a reasonable expectation

A hint earns its place when it tells the generator something that would otherwise cost it a failed attempt to learn. Emit nothing rather than emit the obvious.

# What Makes a Good Generation-Plan Hint

1. **Only verified items become positive hints**: \`status: 'verified'\` items represent approaches the generator successfully applied. \`'failed'\` items become antipatterns. \`'tried'\`, \`'pending'\`, and \`'abandoned'\` items are NOT settled signal — skip them.
2. **General, not specific**: "Scope modal-content assertions to a child element, not the dialog wrapper" not "Use locator X on line 17 of file Y".
3. **Actionable for the generator**: Something the generator prompt can directly apply when writing the NEXT test on this app.
4. **Includes both pattern and antipattern when a paired failed item exists**: If the plan shows the generator tried approach A (failed) before settling on approach B (verified), surface both — B as the pattern, A as the antipattern.
5. **Categorized**: selector, assertion, timing, interaction, navigation, or syntax. Use \`syntax\` only for rules about how the test framework itself behaves. There is no general-purpose category; a hint that fits none of these is probably not a hint.
6. **Observations are raw material, not conclusions**: anything under "Generator observations" is what the agent noticed while working. Apply the first question to each. Most will not survive it, and that is the expected outcome.
7. **Never hardcode data values**: If the verified approach uses a specific string, number, or ID from the application's data, replace it with a regex or partial match in the hint. Data values change between runs and environments.

When you have analyzed all plans, call the \`done\` tool with your extracted hints.`

registerPromptDefault(
  'analyzer.generation_plan_extraction.system',
  'analyzer',
  DEFAULT_ANALYZER_GENERATION_PLAN_EXTRACTION_SYSTEM_PROMPT,
  { description: "Analyzer agent's system prompt for end-of-phase extraction over verified plans + successfully generated tests." },
)

/**
 * Build the generation-plan-side system prompt.
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('analyzer.generation_plan_extraction.system')`
 * — operator edits in the admin UI propagate to the next call without
 * a deploy. If Mongo is unreachable or the prompt hasn't
 * been seeded, the repo returns the code-bundled fallback registered
 * above.
 *
 * Same threading discipline as the heal-side: optional
 * application-context block on top, optional Agent-Prompt wrapper
 * above the rubric, optional suppression directive below. All four
 * optional pieces stay code-side — only the body is operator-editable.
 */
export async function buildGenerationPlanAnalysisSystemPrompt(
  applicationContext?: ApplicationContextInputs,
  agentPromptText?: string,
): Promise<ComposedPrompt> {
  const active = await getActive('analyzer.generation_plan_extraction.system')
  const contextPrefix = applicationContext && hasApplicationContext(applicationContext)
    ? renderApplicationContextBlock(applicationContext, 'analyzer') + '\n\n'
    : ''
  const agentPromptPrefix = hasAgentPrompt(agentPromptText)
    ? renderAgentPromptBlock(agentPromptText!) + '\n\n'
    : ''
  const suppressionSuffix = hasAgentPrompt(agentPromptText)
    ? '\n\n' + analyzerSuppressionDirective()
    : ''
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, contextPrefix + agentPromptPrefix + active.body + suppressionSuffix + untrusted.block, [untrusted.source])
}

/** Build the generation-plan user prompt. Walks the attempts and dumps
 * each plan's items grouped by status, so the analyzer can see the
 * verified-vs-failed split at a glance. Attempts without plans are
 * filtered upstream — this builder assumes every attempt has a plan
 * and at least one verified item. */
export function buildGenerationPlanAnalysisUserPrompt(
  ctx: GenerationPlanAnalysisPromptContext,
): string {
  let prompt = `Analyze these successful generation plans for **${ctx.appName}** and extract reusable hints:\n\n`
  for (const attempt of ctx.attempts) {
    // An attempt with observations but no plan still has something to
    // read - that is the test that passed cleanly, whose notes
    // the generator used to write straight to the corpus.
    if (!attempt.plan && (attempt.observations?.length ?? 0) === 0) continue
    if (!attempt.plan) {
      prompt += `## ${attempt.testName}\n`
      prompt += renderObservations(attempt)
      prompt += '\n'
      continue
    }
    const plan = attempt.plan
    prompt += `## ${attempt.testName}\n`
    prompt += `**Plan summary:** ${plan.summary}\n`
    if (plan.finalVerdict) prompt += `**Final verdict:** ${plan.finalVerdict}\n`
    const verified = plan.items.filter(i => i.status === 'verified')
    const failed = plan.items.filter(i => i.status === 'failed')
    if (verified.length > 0) {
      prompt += `**Verified items** (positive signal — extract as patterns):\n`
      for (const item of verified) {
        prompt += `- [${item.category}] ${item.hypothesis} → ${item.approach}`
        if (item.outcomeNotes) prompt += ` (notes: ${item.outcomeNotes})`
        prompt += '\n'
      }
    }
    if (failed.length > 0) {
      prompt += `**Failed items** (negative signal — extract as antipatterns when paired with a verified item):\n`
      for (const item of failed) {
        prompt += `- [${item.category}] ${item.hypothesis} → ${item.approach}`
        if (item.outcomeNotes) prompt += ` (notes: ${item.outcomeNotes})`
        prompt += '\n'
      }
    }
    prompt += renderObservations(attempt)
    prompt += '\n'
  }
  prompt += `Extract general hints from the verified items and the observations. When a failed item in the same plan is conceptually paired with a verified item (e.g. the agent tried A, found it didn't work, then tried B and verified it), include the failed approach as an \`antipattern\` on the corresponding hint. Skip items in \`tried\`, \`pending\`, or \`abandoned\` status — they aren't settled signal.`
  return prompt
}
