/**
 * Tests for the planner + generator prompt surfaces that carry
 * observed locators.
 *
 * Two contracts pinned here:
 *
 *   1. **Generator user prompt — observedLocators rendering.** When
 *      a step carries `observedLocators`, the user prompt renders
 *      them inline under the step text. When the field is absent OR
 *      empty, nothing is rendered (no `Observed locator` text at
 *      all). Branch-symmetry is load-bearing: the fallback path
 *      must remain functional and visibly indistinguishable from a
 *      plan without observed locators to the LLM.
 *
 *   2. **Planner + generator system prompts — instruction presence.**
 *      The planner system prompt instructs the planner to record
 *      observed locators for DOM-action steps; the generator system
 *      prompt instructs the generator to prefer them when present
 *      and fall back when absent. Stable-substring assertions so
 *      prose tweaks don't cascade into test churn.
 *
 * Stable substring matching only — full-string assertions on prompt
 * bodies are brittle and useless review noise.
 */
import { describe, it, expect, beforeAll } from 'vitest'
import {
  buildGeneratorSystemPrompt,
  buildGeneratorUserPrompt,
} from '@server/application/agents/prompts/generator.js'
import { buildPlannerSystemPrompt } from '@server/application/agents/prompts/planner.js'
import { OBSERVED_LOCATOR_KINDS, type ObservedLocator } from '@server/db/models/TestPlan.js'

describe('generator user prompt — observedLocators rendering', () => {
  const baseCtx = {
    appName: 'app',
    baseUrl: 'https://example.test',
    projectName: 'Chromium',
    hints: [],
    verifiedExamples: [],
  }

  it('renders a single observed locator inline under the step', () => {
    const out = buildGeneratorUserPrompt({
      ...baseCtx,
      testCase: {
        name: 't',
        file: 't.spec.ts',
        mcpSteps: [
          {
            perform: 'Click the Add to Cart button',
            expect: [],
            observedLocators: [
              { kind: 'role', selector: "getByRole('button', { name: 'Add to cart' })" },
            ],
          },
        ],
      },
    })
    expect(out).toMatch(/Observed locator: role=getByRole\('button', \{ name: 'Add to cart' \}\)/)
  })

  it('renders multiple observed locators as a priority-ordered list', () => {
    const out = buildGeneratorUserPrompt({
      ...baseCtx,
      testCase: {
        name: 't',
        file: 't.spec.ts',
        mcpSteps: [
          {
            perform: 'Open the cart',
            expect: [],
            observedLocators: [
              { kind: 'testid', selector: '[data-testid="cart-icon"]' },
              { kind: 'role', selector: "getByRole('button', { name: /cart/i })" },
            ],
          },
        ],
      },
    })
    expect(out).toMatch(/Observed locators \(priority order\):/)
    // Saved test id first, as the planner once ordered them; shown role
    // first, the order the generator is told to use the first of.
    expect(out).toContain(`   - role=getByRole('button', { name: /cart/i })\n   - testid=[data-testid="cart-icon"]`)
  })

  it('renders nothing when observedLocators is absent', () => {
    const out = buildGeneratorUserPrompt({
      ...baseCtx,
      testCase: {
        name: 't',
        file: 't.spec.ts',
        mcpSteps: [{ perform: 'Navigate', expect: [] }],
      },
    })
    // Load-bearing branch-symmetry: an older step (no field) must
    // produce no `Observed locator` text at all. If this assertion
    // fails, the fallback path has visibly leaked into the prompt.
    expect(out).not.toMatch(/Observed locator/)
  })

  it('renders nothing when observedLocators is empty (defensive)', () => {
    const out = buildGeneratorUserPrompt({
      ...baseCtx,
      testCase: {
        name: 't',
        file: 't.spec.ts',
        mcpSteps: [
          { perform: 'Navigate', expect: [], observedLocators: [] as ObservedLocator[] },
        ],
      },
    })
    // The shred path normalizes empty arrays away, but a direct
    // caller (test fixture, internal tool) might pass `[]`. Belt-
    // and-braces: render nothing in that case too.
    expect(out).not.toMatch(/Observed locator/)
  })
})

describe('generator system prompt — observed-locator instruction', () => {
  let prompt = ''
  beforeAll(async () => {
    prompt = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
  })

  it('tells the generator to prefer the observed locator and fall back when absent', () => {
    // Stable substrings — three load-bearing pieces of the instruction.
    expect(prompt).toMatch(/Observed locator/i)
    expect(prompt).toMatch(/prefer the first/i)
    expect(prompt).toMatch(/fall through|fall back|falling back/i)
  })
})

describe('planner system prompt — observed-locator capture instruction', () => {
  let prompt = ''
  beforeAll(async () => {
    prompt = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('instructs the planner to record locators it actually used', () => {
    expect(prompt).toMatch(/observedLocators/)
    expect(prompt).toMatch(/actually used/i)
    expect(prompt).toMatch(/Record only what you ACTUALLY USED|no invention|do not invent/i)
  })

  it('lists the priority order once, role first, from the kinds list', () => {
    // The order lives in the browser tools block the planner includes;
    // its own text points there.
    const order = OBSERVED_LOCATOR_KINDS.map(k => `\`${k}\``).join(', then ')
    expect(order.startsWith('`role`')).toBe(true)
    expect(prompt.split(order)).toHaveLength(2)
    expect(prompt).toContain('Order them as "Locator order" in "Using the browser tools" below says.')
    expect(prompt).not.toMatch(/`testid` > `role`/)
  })

  it('tells the planner to omit (not empty-array) the field on assertion-only steps', () => {
    expect(prompt).toMatch(/Omit the field entirely|omit entirely/i)
    expect(prompt).toMatch(/empty array/i)
  })
})
