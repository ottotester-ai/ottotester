/**
 * A check the person typed in the run's request and kept as written
 * (`requested`), as the generator and healer read it: the plan step marks it
 * "(kept as written)", and the shared code rules make that the one exception
 * to "don't check page.locator('body')". Without both, the agents would be
 * told to replace what the finish steps accept.
 */
import { describe, it, expect } from 'vitest'
import { buildGeneratorUserPrompt } from '@server/application/agents/prompts/generator.js'
import { renderHealPlanSection } from '@server/application/agents/prompts/healer.js'
import { KEPT_AS_WRITTEN } from '@server/db/models/mcpStep.js'
import { buildPlaywrightCodeRulesBlock } from '@server/application/agents/prompts/playwrightCodeRules.js'

const steps = [
  { perform: 'Open PIM', expect: [{ kind: 'visible' as const, target: 'the page body', value: true, requested: true }] },
  { perform: 'Save', expect: [{ kind: 'visible' as const, target: 'the saved notice', value: true }] },
]

describe('a kept check in the generator and healer prompts', () => {
  it('is marked in the generator\'s plan steps, and only it', () => {
    const out = buildGeneratorUserPrompt({
      appName: 'app', baseUrl: 'https://example.test', projectName: 'Chromium', hints: [], verifiedExamples: [],
      testCase: { name: 't', file: 't.spec.ts', mcpSteps: steps },
    })
    expect(out).toContain(`the page body is visible ${KEPT_AS_WRITTEN}`)
    expect(out).not.toContain(`the saved notice is visible ${KEPT_AS_WRITTEN}`)
  })

  it('is marked in the healer\'s plan steps', () => {
    const out = renderHealPlanSection({ mcpSteps: steps } as never)
    expect(out).toContain(`the page body is visible ${KEPT_AS_WRITTEN}`)
    expect(out).not.toContain(`the saved notice is visible ${KEPT_AS_WRITTEN}`)
  })

  it('is the one exception the shared code rules make to checking the page body', async () => {
    const { block } = await buildPlaywrightCodeRulesBlock()
    expect(block).toContain(`The one exception is a planned check marked\n  "${KEPT_AS_WRITTEN}"`)
  })
})
