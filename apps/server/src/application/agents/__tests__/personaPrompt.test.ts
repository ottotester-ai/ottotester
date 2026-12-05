/**
 * Guards the application-context block injection across all four
 * agents. Three contracts are load-bearing:
 *
 * 1. Fallback: when all three application-context fields are
 *    absent/empty, every system prompt matches the legacy generic
 *    opener — this is the non-breaking guarantee for variants that
 *    pre-date the feature and for scans that fail to infer any field.
 *
 * 2. Injection: when context is present, the block lands at the TOP
 *    of the prompt (so the planner's existing
 *    "User-supplied scope overrides this rubric" rule extends to
 *    application context too) and contains the populated fields.
 *
 * 3. Per-agent field selection: planner receives all three fields;
 *    generator/healer/analyzer receive applicationDomain +
 *    applicationUsageContext but NEVER applicationSummary, even when
 *    the caller passes one in. Summary tempts the non-planner agents
 *    to drift (expand cases, broaden heals, over-generalize hints)
 *    so the helper enforces the boundary at the rendering layer.
 */
import { describe, it, expect } from 'vitest'
import { buildPlannerSystemPrompt } from '@server/application/agents/prompts/planner.js'
import { buildGeneratorSystemPrompt } from '@server/application/agents/prompts/generator.js'
import { buildHealerSystemPrompt } from '@server/application/agents/prompts/healer.js'
import { buildAnalyzerSystemPrompt } from '@server/application/agents/prompts/analyzer.js'
import { renderApplicationContextBlock, hasApplicationContext } from '@server/application/agents/prompts/applicationContext.js'

const FIXTURE = {
  applicationSummary: 'A trademark search system that lets attorneys verify whether a proposed mark conflicts with existing registrations.',
  applicationDomain: 'trademark clearance search',
  applicationUsageContext:
    'Users include trademark attorneys, IP paralegals, and applicants performing clearance searches and registration verification. Treat search-result accuracy as high-stakes — defects that miss existing marks or attribute incorrect owners carry legal liability. Default to prioritizing search-result completeness and owner attribution correctness.',
}

describe('application-context block — hasApplicationContext / renderApplicationContextBlock', () => {
  it('hasApplicationContext returns false for empty inputs', () => {
    expect(hasApplicationContext({})).toBe(false)
    expect(hasApplicationContext({ applicationDomain: '', applicationUsageContext: '' })).toBe(false)
    expect(hasApplicationContext({ applicationDomain: '   ', applicationUsageContext: '' })).toBe(false)
  })

  it('hasApplicationContext returns true when any field has content', () => {
    expect(hasApplicationContext({ applicationDomain: 'x' })).toBe(true)
    expect(hasApplicationContext({ applicationUsageContext: 'y' })).toBe(true)
    expect(hasApplicationContext({ applicationSummary: 'z' })).toBe(true)
    expect(hasApplicationContext(FIXTURE)).toBe(true)
  })

  it('renderApplicationContextBlock returns empty string for absent context', () => {
    expect(renderApplicationContextBlock({}, 'planner')).toBe('')
  })

  it('planner block includes all three fields when present', () => {
    const block = renderApplicationContextBlock(FIXTURE, 'planner')
    expect(block).toContain('# Application Context')
    expect(block).toContain(FIXTURE.applicationDomain)
    expect(block).toContain(FIXTURE.applicationUsageContext)
    expect(block).toContain(FIXTURE.applicationSummary)
  })

  it.each([
    ['generator'],
    ['healer'],
    ['analyzer'],
  ] as const)('%s block omits applicationSummary even when passed in', (role) => {
    const block = renderApplicationContextBlock(FIXTURE, role)
    expect(block).toContain('# Application Context')
    expect(block).toContain(FIXTURE.applicationDomain)
    expect(block).toContain(FIXTURE.applicationUsageContext)
    // Summary is planner-only — must not leak into other agents.
    expect(block).not.toContain(FIXTURE.applicationSummary)
  })

  it.each([
    ['planner', /weight which user journeys matter most/],
    ['generator', /weight which assertions and locator choices/],
    ['healer', /weight which fix is most important/],
    ['analyzer', /weight which hints matter most/],
  ] as const)('renderApplicationContextBlock emits per-agent framing for %s', (role, pattern) => {
    const block = renderApplicationContextBlock(FIXTURE, role)
    expect(block).toMatch(pattern)
  })

  it('per-agent framing forbids prescribing specific test modes — all four agents', () => {
    // Persona must NOT prescribe test modes. The universal "Do NOT
    // prescribe specific test modes" guard MUST appear on every
    // agent's framing — earlier versions had it only on planner +
    // analyzer. This test guards against future regression.
    for (const role of ['planner', 'generator', 'healer', 'analyzer'] as const) {
      const block = renderApplicationContextBlock(FIXTURE, role)
      expect(block).toMatch(/Do NOT.*prescribe[ds]?\s+specific test modes/)
    }
  })

  it('planner framing carries the anti-overfit guard against treating summary as a test backlog', () => {
    // Summary is grounding (WHAT exists), not a test backlog. The
    // planner is the only agent that sees it, so the planner is the
    // only agent whose framing needs this guard.
    const block = renderApplicationContextBlock(FIXTURE, 'planner')
    expect(block).toMatch(/App summary describes what features exist/i)
    expect(block).toMatch(/does NOT prescribe which areas to test/i)
  })
})

// Every call site below pins
// the project name to "Chromium" so the existing context-presence /
// absence assertions stay stable. The project name is now a required
// positional on both planner and generator system-prompt builders; the
// value chosen here is arbitrary for these tests (they don't assert on it).
//
// `buildPlannerSystemPrompt` returns `ComposedPrompt`
// (body + version metadata) instead of a raw string. Unwrap `.body`
// here so the test's mixed sync/async builder shape stays uniform —
// every alias still resolves to a string. Span-stamping with the
// version metadata is exercised separately in the runtime-integration
// test; this file only asserts on content shape.
//
// `buildAnalyzerSystemPrompt` uses the same
// async + ComposedPrompt shape. Wrap it the same way the planner
// alias does so the existing assertions (`startsWith`,
// `toContain`, etc.) still see a string. The
// `buildGenerationPlanAnalysisSystemPrompt` builder also migrated
// but isn't referenced by this file's persona-context
// assertions, so no alias is added for it.
const planner = async (ctx?: Parameters<typeof buildPlannerSystemPrompt>[0]) =>
  (await buildPlannerSystemPrompt(ctx, 'Chromium')).body
const generator = async (ctx?: Parameters<typeof buildGeneratorSystemPrompt>[0]) =>
  (await buildGeneratorSystemPrompt(ctx, 'Chromium')).body
// `buildHealerSystemPrompt` is async + returns
// `ComposedPrompt`. Same unwrap pattern as `planner` above — the
// alias keeps the existing `await` call sites uniform across builders
// and lets the parameterized tests keep treating each builder's
// output as a string.
const healer = async (
  ctx?: Parameters<typeof buildHealerSystemPrompt>[0],
  agentPromptText?: Parameters<typeof buildHealerSystemPrompt>[1],
) => (await buildHealerSystemPrompt(ctx, agentPromptText)).body
const analyzer = async (ctx?: Parameters<typeof buildAnalyzerSystemPrompt>[0]) =>
  (await buildAnalyzerSystemPrompt(ctx)).body

// `Promise.resolve()` lets the same `await` pattern handle both
// async and sync builders. All four builders aliased above are
// async now.
describe('agent prompts — context absence falls back to generic opener', () => {
  it('planner without context starts with the legacy generic line', async () => {
    const out = await planner()
    // Legacy opener — must remain the first content when context is absent.
    expect(out.startsWith('You are a senior tester planning Playwright tests')).toBe(true)
    expect(out).not.toContain('# Application Context')
  })

  it('generator without context starts with the legacy generic line', async () => {
    const out = await generator()
    expect(out.startsWith('You are a Playwright Test Generator')).toBe(true)
    expect(out).not.toContain('# Application Context')
  })

  it('healer without context starts with the legacy generic line', async () => {
    const out = await healer()
    expect(out.startsWith('You are the Playwright Test Healer')).toBe(true)
    expect(out).not.toContain('# Application Context')
  })

  it('analyzer without context contains the legacy generic line (after the reasoning-first directive)', async () => {
    const out = await analyzer()
    // The analyzer body used to start with the persona opener
    // verbatim. Now the reasoning-first directive composes
    // before the body, so the persona line lands as a substring
    // rather than the very first text. The legacy contract — "no
    // application context block leaks when context absent" — is
    // unchanged and tested below.
    expect(out).toContain('You are a Playwright Test Analyzer')
    expect(out).toContain('Reasoning-first output discipline')
    // Reasoning-first directive sits BEFORE the persona body, mirroring
    // the composition `reasoningDirective + body + suppression` in
    // `buildAnalyzerSystemPrompt`.
    expect(out.indexOf('Reasoning-first output discipline')).toBeLessThan(
      out.indexOf('You are a Playwright Test Analyzer'),
    )
    expect(out).not.toContain('# Application Context')
  })

  it('empty-string context inputs match the absent-context output', async () => {
    // Empty strings are equivalent to absent — the orchestrator may
    // pass `'' || undefined`, both must yield the legacy opener.
    expect(await planner({ applicationSummary: '', applicationDomain: '', applicationUsageContext: '' }))
      .toBe(await planner())
    expect(await generator({ applicationDomain: '', applicationUsageContext: '' }))
      .toBe(await generator())
    expect(await healer({ applicationDomain: '', applicationUsageContext: '' }))
      .toBe(await healer())
    expect(await analyzer({ applicationDomain: '', applicationUsageContext: '' }))
      .toBe(await analyzer())
  })
})

describe('agent prompts — context presence injects the block at the top', () => {
  it.each([
    ['planner', planner, /You are a senior tester planning Playwright tests/],
    ['generator', generator, /You are a Playwright Test Generator/],
    ['healer', healer, /You are the Playwright Test Healer/],
    ['analyzer', analyzer, /You are a Playwright Test Analyzer/],
  ] as const)('%s renders application-context block before the generic opener', async (_label, builder, openerPattern) => {
    const out = await Promise.resolve(builder(FIXTURE))
    // Application context at the top.
    expect(out.startsWith('# Application Context')).toBe(true)
    // Generic opener still present, but now after the context.
    expect(out).toMatch(openerPattern)
    const contextIdx = out.indexOf('# Application Context')
    const openerIdx = out.search(openerPattern)
    expect(contextIdx).toBeLessThan(openerIdx)
  })

  it.each([
    ['planner', planner],
    ['generator', generator],
    ['healer', healer],
    ['analyzer', analyzer],
  ] as const)('%s prompt contains both domain label and usage-context prose', async (_label, builder) => {
    const out = await Promise.resolve(builder(FIXTURE))
    expect(out).toContain(FIXTURE.applicationDomain)
    expect(out).toContain(FIXTURE.applicationUsageContext)
  })

  it('planner system prompt includes applicationSummary', async () => {
    // Planner-only contract: summary lands in the system prompt block
    // for grounding the plan against real feature surface.
    const out = await planner(FIXTURE)
    expect(out).toContain(FIXTURE.applicationSummary)
  })

  it.each([
    ['generator', generator],
    ['healer', healer],
    ['analyzer', analyzer],
  ] as const)('%s system prompt does NOT include applicationSummary', async (_label, builder) => {
    // Boundary contract: summary is planner-only. Even when the
    // helper input carries a summary, non-planner builders must drop it.
    const out = await Promise.resolve(builder(FIXTURE))
    expect(out).not.toContain(FIXTURE.applicationSummary)
  })
})
