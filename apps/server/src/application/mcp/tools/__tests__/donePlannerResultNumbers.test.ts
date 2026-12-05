/**
 * Parity of the planner `done` tool's result numbers (`checks` on a step),
 * which a test made from a team's own test lists in place of checks: the
 * zod schema and the JSON-Schema mirror the planner agent is given.
 */
import { describe, expect, it } from 'vitest'
import { getPlannerDoneTool, plannerDoneInputSchema } from '@server/application/mcp/tools/done.planner.js'

type Schema = { properties: Record<string, Schema & { items: Schema }>; type?: string; items?: Schema; required?: string[] }

describe('planner done tool: result numbers', () => {
  const input = (step: object) => ({ plan: { overview: 'o', suites: [{ name: 's', tests: [{ name: 't', file: 'f', description: 'd', steps: [step], cleanupSteps: [step] }] }] }, summary: 's' })
  const read = (step: object) => {
    const parsed = plannerDoneInputSchema.safeParse(input(step))
    return parsed.success ? parsed.data.plan.suites[0]!.tests[0]!.steps[0] : undefined
  }

  it('are whole numbers a step may list, and are kept', () => {
    expect(read({ expect: [], checks: [1, 2] })).toEqual({ expect: [], checks: [1, 2] })
    expect(read({ expect: [] })).toEqual({ expect: [] })
    expect(read({ expect: [], checks: [1.5] })).toBeUndefined()
    expect(read({ expect: [], checks: ['one'] })).toBeUndefined()
  })

  it('are the same in the JSON schema, and never required', () => {
    const parameters = getPlannerDoneTool().function.parameters as unknown as Schema
    const test = parameters.properties.plan!.properties.suites!.items.properties.tests!.items
    for (const steps of [test.properties.steps!, test.properties.cleanupSteps!]) {
      expect(steps.items.properties.checks).toMatchObject({ type: 'array', items: { type: 'integer' } })
      expect(steps.items.required).toEqual(['expect'])
    }
    expect(JSON.stringify(test.properties.steps)).toContain(JSON.stringify(plannerDoneInputSchema.shape.plan.shape.suites.element.shape.tests.element.shape.steps.element.shape.checks.description))
  })
})
