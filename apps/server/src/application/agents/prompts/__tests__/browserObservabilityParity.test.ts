/**
 * Parity: the browser-observable definition lives in ONE shared fragment
 * (`shared.browserObservability`), and the candidate proposer, the
 * refiner, AND the planner all compose it — so the line can never drift
 * between them again (the failure this consolidation fixes: the planner
 * carried a weaker subset). Mirrors the `playwrightCodeRules` parity idea.
 *
 * `getActive` short-circuits to the code-bundled fallback when Mongo isn't
 * connected, so pinning `readyState` to 0 makes all four prompts resolve
 * to their registered defaults with no live Mongo and no model mocks.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('mongoose', async () => {
  const actual = await vi.importActual<typeof import('mongoose')>('mongoose')
  return {
    ...actual,
    default: { ...actual.default, connection: { readyState: 0 } },
    connection: { readyState: 0 },
  }
})

const { buildProposerSystemPrompt } = await import('@server/application/candidateProposer/proposerPrompt.js')
const { buildRefinerSystemPrompt } = await import('@server/application/candidateProposer/refinerPrompt.js')
const { buildPlannerSystemPrompt } = await import('@server/application/agents/prompts/planner.js')
const { BROWSER_OBSERVABILITY_KEYS, sharedRule } = await import('@server/application/agents/prompts/sharedRuleKeys.js')

async function bodies() {
  const [proposer, refiner, planner] = await Promise.all([
    buildProposerSystemPrompt(),
    buildRefinerSystemPrompt(),
    buildPlannerSystemPrompt(undefined, 'Chromium'),
  ])
  return {
    proposer: proposer.body.toLowerCase(),
    refiner: refiner.body.toLowerCase(),
    planner: planner.body.toLowerCase(),
  }
}

describe('browser-observability shared fragment — parity', () => {
  it('all three composed prompts contain the shared definition + its categories', async () => {
    const { proposer, refiner, planner } = await bodies()
    for (const body of [proposer, refiner, planner]) {
      // Each rule of the block, by its name and key phrases from
      // `sharedRuleKeys.ts`. The bodies are lowercased above.
      for (const rule of BROWSER_OBSERVABILITY_KEYS.rules.filter(r => r.name !== 'The download boundary')) {
        for (const phrase of rule.keyPhrases) expect(body).toContain(phrase.toLowerCase())
      }
      expect(body).toContain(BROWSER_OBSERVABILITY_KEYS.rules[0].name.toLowerCase())
    }
  })

  it('reconciles the download boundary — verification is in scope, no download-initiation ban', async () => {
    const { proposer, refiner, planner } = await bodies()
    for (const body of [proposer, refiner, planner]) {
      for (const phrase of sharedRule(BROWSER_OBSERVABILITY_KEYS, 'The download boundary').keyPhrases) expect(body).toContain(phrase.toLowerCase())
      // The stale proposer/planner "download initiation" restriction is gone.
      expect(body).not.toContain('download initiation')
    }
  })

  it('each agent keeps its own action verb, not a shared one', async () => {
    const { proposer, refiner, planner } = await bodies()
    expect(proposer).toContain('propose only candidates')
    expect(refiner).toContain('only identify what to remove')
    expect(planner).toContain('plan only steps')
  })
})
