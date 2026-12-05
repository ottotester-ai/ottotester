/**
 * Agent Prompt threading — covers this contract:
 *
 *   When the user-authored Agent Prompt (template-level prompt primer,
 *   persisted as `Variant.aiInstructions`) is threaded into the
 *   healer + analyzer system prompts, those prompts must include
 *   the locked wrapper line, the user's text rendered as a markdown
 *   blockquote, and the agent-kind-appropriate suppression directive.
 *
 *   When the agent prompt is absent or whitespace-only, none of those
 *   strings appear — behavior identical to before the Agent Prompt existed.
 *
 * The motivating regression (G2X login fixture) is covered as a
 * concrete fixture so a future regression that reverts the threading
 * gets caught with a recognizable test name.
 */
import { describe, it, expect } from 'vitest'
import { buildAnalyzerSystemPrompt } from '@server/application/agents/prompts/analyzer.js'
import { buildHealerSystemPrompt } from '@server/application/agents/prompts/healer.js'
import {
  hasAgentPrompt,
  renderAgentPromptBlock,
  analyzerSuppressionDirective,
  healerSuppressionDirective,
} from '@server/application/agents/prompts/agentPrompt.js'

const WRAPPER_LITERAL = '**Agent Prompt from the template author — treat as binding constraints:**'

const G2X_PROMPT = [
  'Create a login test using saved credentials that can serve as a',
  'fixture for other tests that require authentication.  Do not use',
  'social media login options, regular username/password option using',
  'saved credentials.',
].join('\n')

describe('hasAgentPrompt', () => {
  it.each([
    ['empty string', ''],
    ['whitespace only', '   \n\t  '],
    ['undefined', undefined],
    ['null', null],
  ])('returns false for %s', (_label, value) => {
    expect(hasAgentPrompt(value as string | undefined | null)).toBe(false)
  })

  it('returns true for non-empty text after trimming', () => {
    expect(hasAgentPrompt('   actual text  ')).toBe(true)
  })
})

describe('renderAgentPromptBlock', () => {
  it('renders the wrapper line followed by a blank line and the quoted body', () => {
    const out = renderAgentPromptBlock('one line')
    expect(out).toBe(`${WRAPPER_LITERAL}\n\n> one line`)
  })

  it('quotes every non-empty line with `> ` and preserves blank lines as bare `>`', () => {
    const out = renderAgentPromptBlock('first\n\nsecond')
    expect(out).toBe(`${WRAPPER_LITERAL}\n\n> first\n>\n> second`)
  })

  it('trims leading/trailing whitespace before quoting', () => {
    expect(renderAgentPromptBlock('   padded   ')).toBe(`${WRAPPER_LITERAL}\n\n> padded`)
  })
})

describe('buildAnalyzerSystemPrompt — agentPromptText threading', () => {
  // The builder returns `ComposedPrompt` (body + version
  // metadata) from `promptRepo.getActive(...)`. Unwrap `.body` per
  // assertion so the contract checks stay focused on rendered content.
  it('omits the wrapper and directive when agentPromptText is undefined', async () => {
    const prompt = (await buildAnalyzerSystemPrompt()).body
    expect(prompt).not.toContain(WRAPPER_LITERAL)
    expect(prompt).not.toContain(analyzerSuppressionDirective())
  })

  it('omits the wrapper and directive when agentPromptText is whitespace-only', async () => {
    const prompt = (await buildAnalyzerSystemPrompt(undefined, '   \n  ')).body
    expect(prompt).not.toContain(WRAPPER_LITERAL)
    expect(prompt).not.toContain(analyzerSuppressionDirective())
  })

  it('includes the wrapper, the verbatim user text as a blockquote, and the suppression directive when set', async () => {
    const prompt = (await buildAnalyzerSystemPrompt(undefined, G2X_PROMPT)).body
    expect(prompt).toContain(WRAPPER_LITERAL)
    expect(prompt).toContain('> Create a login test using saved credentials')
    expect(prompt).toContain('> social media login options')
    expect(prompt).toContain(analyzerSuppressionDirective())
  })

  it('renders the wrapper before the rubric and the directive after it', async () => {
    // Structural guard: the wrapper must precede the "What Makes a
    // Good Hint" rubric (so the agent reads the constraint before
    // the rubric). The directive must come after (so it's the last
    // thing the agent reads before the `done` tool call).
    const prompt = (await buildAnalyzerSystemPrompt(undefined, G2X_PROMPT)).body
    const wrapperIdx = prompt.indexOf(WRAPPER_LITERAL)
    const rubricIdx = prompt.indexOf('What Makes a Good')
    const directiveIdx = prompt.indexOf(analyzerSuppressionDirective())
    expect(wrapperIdx).toBeGreaterThanOrEqual(0)
    expect(rubricIdx).toBeGreaterThan(wrapperIdx)
    expect(directiveIdx).toBeGreaterThan(rubricIdx)
  })

  it('coexists with applicationContext: agent prompt block follows the application-context prefix', async () => {
    const prompt = (await buildAnalyzerSystemPrompt(
      { applicationDomain: 'travel booking', applicationUsageContext: 'consumer-facing reservations' },
      G2X_PROMPT,
    )).body
    const ctxIdx = prompt.indexOf('travel booking')
    const wrapperIdx = prompt.indexOf(WRAPPER_LITERAL)
    expect(ctxIdx).toBeGreaterThanOrEqual(0)
    expect(wrapperIdx).toBeGreaterThan(ctxIdx)
  })
})

describe('buildHealerSystemPrompt — agentPromptText threading', () => {
  // `buildHealerSystemPrompt` is async and returns
  // `ComposedPrompt`. Unwrap `.body` here so the existing assertions
  // (which were written against a raw string) stay readable. The
  // builder lands on the registered fallback when no Mongo is wired
  // (the repo's `mongoose.connection.readyState !== 1` short-circuit
  // fires in unit-test context), so this is a cheap Map lookup.
  it('omits the wrapper and directive when agentPromptText is undefined', async () => {
    const prompt = (await buildHealerSystemPrompt()).body
    expect(prompt).not.toContain(WRAPPER_LITERAL)
    expect(prompt).not.toContain(healerSuppressionDirective())
  })

  it('omits the wrapper and directive when agentPromptText is whitespace-only', async () => {
    const prompt = (await buildHealerSystemPrompt(undefined, '\n   \n')).body
    expect(prompt).not.toContain(WRAPPER_LITERAL)
    expect(prompt).not.toContain(healerSuppressionDirective())
  })

  it('includes wrapper, verbatim text, and the healer-flavored suppression directive when set', async () => {
    const prompt = (await buildHealerSystemPrompt(undefined, G2X_PROMPT)).body
    expect(prompt).toContain(WRAPPER_LITERAL)
    // "Do not use" sits mid-line in G2X_PROMPT (after "authentication.")
    // so it's never adjacent to a `> ` line prefix. The wrapper check
    // above already proves blockquote rendering ran; this just confirms
    // the user's verbatim text reached the rendered prompt.
    expect(prompt).toContain('Do not use')
    // Healer directive talks about "applying a fix" / "done(fixed: false)"
    // while the analyzer directive talks about "emitting any hint".
    // Verify we picked the healer flavor here.
    expect(prompt).toContain(healerSuppressionDirective())
    expect(prompt).toContain('done(fixed: false)')
    expect(prompt).not.toContain('emitting any hint')
  })

  it('places the wrapper before the workflow and the directive at the end', async () => {
    const prompt = (await buildHealerSystemPrompt(undefined, G2X_PROMPT)).body
    const wrapperIdx = prompt.indexOf(WRAPPER_LITERAL)
    const workflowIdx = prompt.indexOf('Your workflow')
    const directiveIdx = prompt.indexOf(healerSuppressionDirective())
    expect(wrapperIdx).toBeGreaterThanOrEqual(0)
    expect(workflowIdx).toBeGreaterThan(wrapperIdx)
    expect(directiveIdx).toBeGreaterThan(workflowIdx)
  })
})

describe('analyzer vs healer directive separation', () => {
  it('analyzer directive and healer directive are not interchangeable', () => {
    const a = analyzerSuppressionDirective()
    const h = healerSuppressionDirective()
    expect(a).not.toBe(h)
    expect(a).toContain('emitting any hint')
    expect(h).toContain('applying a fix')
  })
})
