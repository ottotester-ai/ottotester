/**
 * Unit tests for the shared `setupPageInvocation` helper.
 *
 * The helper centralizes the `<agent>_setup_page({ project: "<name>" })`
 * rendering that every browser-driving agent prompt embeds. The same
 * project-name argument was historically hardcoded in each prompt. It
 * was fixed for the planner first, and the same hole stayed open on the
 * generator for a while. Routing both through this helper means a future
 * fourth caller can't re-introduce the bug.
 */
import { describe, it, expect } from 'vitest'
import { GENERATOR_PLAN_PLACEHOLDER, setupPageInvocation } from '@server/application/agents/prompts/setupPageInstruction.js'

describe('setupPageInvocation', () => {
  it('renders the canonical planner invocation', () => {
    expect(setupPageInvocation('planner', 'Chromium')).toBe(
      'planner_setup_page({ project: "Chromium" })',
    )
  })

  it('renders the canonical generator invocation, with the plan its tool requires', () => {
    expect(setupPageInvocation('generator', 'Chromium', GENERATOR_PLAN_PLACEHOLDER)).toBe(
      'generator_setup_page({ plan: "<this test\'s steps>", project: "Chromium" })',
    )
    // A real plan is written as a quoted string, quotes and line breaks escaped.
    expect(setupPageInvocation('generator', 'Chromium', '{\n  "name": "Add"\n}')).toBe(
      'generator_setup_page({ plan: "{\\n  \\"name\\": \\"Add\\"\\n}", project: "Chromium" })',
    )
  })

  it('preserves casing for Firefox and WebKit', () => {
    expect(setupPageInvocation('planner', 'Firefox')).toBe(
      'planner_setup_page({ project: "Firefox" })',
    )
    expect(setupPageInvocation('generator', 'WebKit', GENERATOR_PLAN_PLACEHOLDER)).toBe(
      'generator_setup_page({ plan: "<this test\'s steps>", project: "WebKit" })',
    )
  })

  it('does not silently lowercase the project name', () => {
    // The whole reason the helper exists: the MCP server rejects
    // `chromium` lowercase even though Playwright docs use it everywhere.
    expect(setupPageInvocation('planner', 'Chromium')).not.toContain('"chromium"')
    expect(setupPageInvocation('generator', 'Chromium', GENERATOR_PLAN_PLACEHOLDER)).not.toContain('"chromium"')
  })
})
