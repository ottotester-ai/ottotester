/**
 * Parity + content tests for the planner `done` tool's
 * `observedLocators` field.
 *
 * Two surfaces, kept in sync:
 *   - `plannerDoneInputSchema.shape.plan.shape.suites...` — the AI-SDK
 *     zod schema. The strict validation authority.
 *   - `getPlannerDoneTool()` — the legacy OpenAI `ChatCompletionTool`
 *     shape used by the planner agent, whose runner still takes its
 *     tools in that shape.
 *
 * The two surfaces must agree on the `observedLocators` shape — same
 * kinds enum, same required fields. The parity test below pins that.
 */
import { describe, it, expect } from 'vitest'
import {
  plannerDoneInputSchema,
  getPlannerDoneTool,
} from '@server/application/mcp/tools/done.planner.js'
import { OBSERVED_LOCATOR_KINDS } from '@server/db/models/mcpStep.js'

describe('planner done tool — observedLocators', () => {
  it('zod schema accepts a step with observedLocators populated', () => {
    const result = plannerDoneInputSchema.safeParse({
      plan: {
        overview: 'x',
        suites: [
          {
            name: 's',
            tests: [
              {
                name: 't',
                file: 'tests/t.spec.ts',
                description: 'd',
                steps: [
                  {
                    perform: 'Click',
                    expect: [],
                    observedLocators: [
                      { kind: 'role', selector: "getByRole('button')" },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      summary: 's',
    })
    expect(result.success).toBe(true)
  })

  it('zod schema accepts a step that omits observedLocators (older plans / DOM-free)', () => {
    const result = plannerDoneInputSchema.safeParse({
      plan: {
        overview: 'x',
        suites: [
          {
            name: 's',
            tests: [
              {
                name: 't',
                file: 'tests/t.spec.ts',
                description: 'd',
                steps: [{ perform: 'Navigate', expect: [] }],
              },
            ],
          },
        ],
      },
      summary: 's',
    })
    expect(result.success).toBe(true)
  })

  it('zod schema rejects an unknown locator kind', () => {
    const result = plannerDoneInputSchema.safeParse({
      plan: {
        overview: 'x',
        suites: [
          {
            name: 's',
            tests: [
              {
                name: 't',
                file: 'tests/t.spec.ts',
                description: 'd',
                steps: [
                  {
                    perform: 'Click',
                    expect: [],
                    observedLocators: [{ kind: 'aria-foo', selector: 'x' }],
                  },
                ],
              },
            ],
          },
        ],
      },
      summary: 's',
    })
    expect(result.success).toBe(false)
  })

  it("legacy JSON-Schema's observedLocators enum matches the zod kinds (parity)", () => {
    // Walk: tool → function → parameters → plan → suites → items
    //   → tests → items → steps → items → observedLocators → items
    //   → kind → enum.
    const tool = getPlannerDoneTool()
    const stepItems: any = tool.function.parameters.properties.plan.properties.suites.items
      .properties.tests.items.properties.steps.items
    const observed = stepItems.properties.observedLocators
    expect(observed).toBeDefined()
    expect(observed.items.required).toEqual(['kind', 'selector'])
    expect(observed.items.properties.kind.enum.slice().sort()).toEqual(
      [...OBSERVED_LOCATOR_KINDS].slice().sort(),
    )
    // `observedLocators` itself is OPTIONAL on a step — not in
    // `required`. Pin that so a future "tighten the schema" pass
    // doesn't accidentally make assertion-only steps invalid.
    expect(stepItems.required).not.toContain('observedLocators')
  })

  // The planner records in the order its schema describes, so both
  // schemas must give the agents' order, role first.
  it('describes observedLocators in the agents\' locator order, in both schemas', () => {
    const order = OBSERVED_LOCATOR_KINDS.map(k => (k === 'role' ? '`role`+name' : `\`${k}\``)).join(' > ')
    const tool = getPlannerDoneTool()
    const legacy: any = tool.function.parameters.properties.plan.properties.suites.items
      .properties.tests.items.properties.steps.items.properties.observedLocators
    const zodSteps: any = plannerDoneInputSchema.shape.plan.shape.suites.element.shape.tests.element.shape.steps.element
    const zodDescription = zodSteps.shape.observedLocators.description
    expect(order.startsWith('`role`+name')).toBe(true)
    expect(legacy.description).toContain(`(${order})`)
    expect(zodDescription).toContain(`(${order})`)
  })
})
