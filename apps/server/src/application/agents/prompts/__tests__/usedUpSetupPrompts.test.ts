/**
 * What the healer and the planner are told about a test that used up its
 * setup: the healer reports it with `preconditionConsumed`, and the
 * planner's note doesn't claim every such test came from the error-text
 * rule.
 */
import { describe, expect, it } from 'vitest'
import { buildHealerSystemPrompt } from '@server/application/agents/prompts/healer.js'
import { buildPlannerUserPrompt } from '@server/application/agents/prompts/planner.js'
import { getHealerDoneTool, healerDoneInputSchema } from '@server/application/mcp/tools/done.healer.js'
import { USED_UP_SETUP_DIAGNOSIS } from '@server/application/agents/healer.js'

describe('a test that used up its setup', () => {
  it('tells the healer when to report preconditionConsumed, and only then', async () => {
    const body = (await buildHealerSystemPrompt()).body
    expect(body).toContain("an expected empty state such as `getByText('No Records Found')` timed out while the page shows the record")
    expect(body).toContain('call `done` with `fixed: false`, `preconditionConsumed: true` and a short reason')
    expect(body).toContain('leave it out of every other decline')
  })

  it("offers preconditionConsumed in both of the healer's done shapes", () => {
    expect(healerDoneInputSchema.shape.preconditionConsumed).toBeDefined()
    const legacy = getHealerDoneTool().function.parameters.properties as Record<string, { type: string; description: string }>
    expect(legacy.preconditionConsumed?.type).toBe('boolean')
    expect(legacy.preconditionConsumed?.description).toContain('Only with fixed: false')
  })

  it("doesn't tell the planner that every used-up test came from the two-signal check", () => {
    const prompt = buildPlannerUserPrompt({
      appName: 'Acme', baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 3, planPrerequisiteTests: true,
      consumedPreconditionCases: [{ name: 'Create a user', diagnosis: USED_UP_SETUP_DIAGNOSIS }],
    })
    expect(prompt).toContain('The healer flagged the following tests on a recent run as failing because an earlier run used up their setup')
    expect(prompt).not.toContain('two-signal')
    expect(prompt).toContain(`- **Create a user**: ${USED_UP_SETUP_DIAGNOSIS}`)
  })
})
