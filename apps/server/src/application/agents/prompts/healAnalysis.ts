/**
 * HealAnalysisPrompt — system + user prompt builders for the heal-side
 * hint extraction path.
 *
 * Mirrors `prompts/analyzer.ts` (the failure-side) in shape: an
 * application-context block and the optional Agent-Prompt wrapper
 * prepend the rubric; the analyzer-flavored suppression directive
 * appends after it. The body asks "what general rule does this
 * fix represent?" instead of "what went wrong?".
 *
 * Lifted out of the inline string that used to live in
 * `analyzer.ts::extractHintsFromHeals` — the same prompt fidelity
 * (application context + agent prompt) the failure-side analyzer
 * uses now applies to the heal-side, kept in one builder so a future
 * tweak to the wording lands in both call sites.
 */
import { hasApplicationContext, renderApplicationContextBlock, type ApplicationContextInputs } from './applicationContext.js'
import { analyzerSuppressionDirective, hasAgentPrompt, renderAgentPromptBlock } from './agentPrompt.js'
import type { HealAttempt } from '@server/application/agents/healer.js'
import { buildUntrustedTextBlock } from './untrustedText.js'
import type { ComposedPrompt } from './promptComposer.js'
import { quoteOutsideText } from './untrustedText.js'

/** The heal-side rubric's name in traces. It lives in code, not the
 * prompt store, so it is never edited on the prompt screens. */
export const HEAL_ANALYSIS_PROMPT_NAME = 'analyzer.heal_extraction.system'

export interface HealAnalysisPromptContext {
  appName: string
  heals: HealAttempt[]
}

/**
 * Build the heal-side system prompt. Same threading discipline as
 * `buildAnalyzerSystemPrompt`: optional application-context block on
 * top, optional Agent-Prompt wrapper above the rubric, optional
 * suppression directive below it. When neither application-context
 * fields nor an agent prompt is present, the rubric stands alone and
 * the prompt matches the legacy heal-side string verbatim.
 */
export async function buildHealAnalysisSystemPrompt(
  applicationContext?: ApplicationContextInputs,
  agentPromptText?: string,
): Promise<ComposedPrompt> {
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
  const body = contextPrefix + agentPromptPrefix + `You are a Playwright Test Analyzer specializing in extracting reusable patterns from successful test fixes.

The healer agent fixed failing tests by modifying Playwright scripts. Your job is to generalize each fix into a hint the test GENERATOR should follow to avoid producing the same mistake in future tests.

# What Makes a Good Healer Hint

1. **General, not specific**: "Use child-element assertions inside dialog containers" not "Change line 17 of search-test.spec.ts"
2. **Actionable for the generator**: Something the generator prompt can directly apply when writing NEW tests
3. **Includes both pattern and antipattern**: What TO do (the fix) and what NOT to do (the original mistake)
4. **Categorized**: selector, assertion, timing, interaction, navigation, or structure
5. **Never hardcode data values**: If the fix uses a specific string, number, or ID from the application's data, replace it with a regex or partial match in the hint. Data values change between runs and environments — hardcoded values produce brittle hints that break on the next run.

When you have analyzed all heals, call the \`done\` tool with your extracted hints.` + suppressionSuffix + untrusted.block
  // The rubric is written here, not stored, so it has no version of its
  // own; the shared block it mixes in does.
  return { name: HEAL_ANALYSIS_PROMPT_NAME, version: 0, versionId: null, body, additionalSources: [untrusted.source] }
}

/** Build the heal-side user prompt. Walks the verified heals and
 * inlines pre/post code with a generous truncation (800 chars) so the
 * model can see what the healer actually did. When the heal carries a
 * `plan` (the healer published one via `update_plan`), the plan items
 * are rendered above the code diff — that gives the analyzer the
 * structured diagnosis the healer settled on, which is far easier to
 * generalize from than a raw text diff. Heals without a plan still
 * go through (the same code-diff-only path the legacy extractor used)
 * so the rollout is fail-open. */
export function buildHealAnalysisUserPrompt(ctx: HealAnalysisPromptContext): string {
  let prompt = `Analyze these successful healer fixes for **${ctx.appName}** and extract reusable hints:\n\n`
  for (const heal of ctx.heals) {
    prompt += `## ${heal.testName}\n`
    prompt += `**Original error:**\n${quoteOutsideText('error from the run', heal.originalError)}\n`
    prompt += `**What the healer changed:** ${heal.changesDescription || 'No description'}\n`
    if (heal.plan && heal.plan.items.length > 0) {
      prompt += `**Healer's plan** (summary: ${heal.plan.summary}${heal.plan.finalVerdict ? `; verdict: ${heal.plan.finalVerdict}` : ''}):\n`
      for (const item of heal.plan.items) {
        prompt += `- [${item.status}/${item.category}] ${item.hypothesis} → ${item.approach}`
        if (item.outcomeNotes) prompt += ` (notes: ${item.outcomeNotes})`
        prompt += '\n'
      }
      prompt += '\n'
    }
    prompt += `**Before:**\n\`\`\`typescript\n${truncate(heal.preHealCode, 800)}\n\`\`\`\n`
    prompt += `**After:**\n\`\`\`typescript\n${truncate(heal.postHealCode!, 800)}\n\`\`\`\n\n`
  }
  prompt += `Extract general hints from these fixes. Focus on patterns the generator should follow to avoid producing the same class of mistake. When a plan is present, items with status \`'verified'\` are the verifier-ratified fixes (the healer applied them AND the post-loop Playwright run passed) — those are your primary positive signal; items with status \`'failed'\` represent approaches that didn't survive verification, and items with status \`'abandoned'\` represent approaches the healer chose not to pursue — surface both of those as antipatterns.`
  return prompt
}

function truncate(str: string, max: number): string {
  if (str.length <= max) return str
  return str.substring(0, max) + '\n// ... truncated'
}
