/**
 * `update_plan` tool tests — argument-validation surface only.
 *
 * The schema-level invariants are tested in
 * `application/agents/__tests__/plan.test.ts`. This file verifies
 * the tool wrapper: that the AI-SDK shape's `inputSchema` wraps the
 * plan in a `plan` property, and that the legacy ChatCompletionTool
 * factory renders a JSON-schema with the same required fields.
 */
import { describe, it, expect } from 'vitest'
import {
  updatePlanInputSchema,
  getUpdatePlanTool,
} from '@server/application/mcp/tools/updatePlan.js'

describe('updatePlanInputSchema', () => {
  it('accepts a valid plan wrapped in a `plan` property', () => {
    const args = {
      plan: {
        summary: 'fix the strict-mode failure',
        items: [
          {
            id: 'item-1',
            category: 'selector' as const,
            hypothesis: 'bare getByText matches too many elements',
            approach: 'scope to the filter region',
            status: 'pending' as const,
          },
        ],
      },
    }
    expect(updatePlanInputSchema.parse(args)).toEqual(args)
  })

  it('rejects args missing the `plan` wrapper', () => {
    expect(() =>
      updatePlanInputSchema.parse({
        summary: 'no wrapper',
        items: [],
      }),
    ).toThrow()
  })

  it('rejects args with a plan that violates the schema (e.g. bad status)', () => {
    expect(() =>
      updatePlanInputSchema.parse({
        plan: {
          summary: 'x',
          items: [
            {
              id: 'a',
              category: 'selector',
              hypothesis: 'h',
              approach: 'a',
              status: 'done',
            },
          ],
        },
      }),
    ).toThrow()
  })
})

describe('getUpdatePlanTool (legacy ChatCompletionTool factory)', () => {
  const tool = getUpdatePlanTool()

  it('declares the function name `update_plan`', () => {
    expect(tool.function.name).toBe('update_plan')
  })

  it('requires a top-level `plan` parameter', () => {
    expect(tool.function.parameters.required).toEqual(['plan'])
  })

  it('renders the plan schema with summary + items required', () => {
    const planSchema = tool.function.parameters.properties.plan as {
      type: string
      required: string[]
    }
    expect(planSchema.type).toBe('object')
    expect(planSchema.required).toEqual(['summary', 'items'])
  })

  it('shows the writer the step and what the app did, as optional item fields', () => {
    const props = (tool.function.parameters.properties.plan as {
      properties: { items: { items: { properties: Record<string, { type: string; minimum?: number }> } } }
    }).properties.items.items.properties
    expect(props.step).toMatchObject({ type: 'integer', minimum: 1 })
    expect(props.seenInApp).toMatchObject({ type: 'string' })
  })

  it('renders item required fields without outcomeNotes (optional)', () => {
    const items = (tool.function.parameters.properties.plan as {
      properties: { items: { items: { required: string[] } } }
    }).properties.items.items
    expect(items.required).toEqual([
      'id',
      'category',
      'hypothesis',
      'approach',
      'status',
    ])
  })

  it('renders the agent-emitted status enum verbatim (no verified — that is the verifier\'s vocabulary)', () => {
    // Agents publish into `{pending, tried, failed,
    // abandoned}`. `verified` is reserved for canonical plans the
    // verifier produces after the post-loop Playwright run; emitting
    // it from an agent is a schema violation.
    const itemProps = (tool.function.parameters.properties.plan as {
      properties: { items: { items: { properties: Record<string, { enum?: string[] }> } } }
    }).properties.items.items.properties
    expect(itemProps.status.enum).toEqual([
      'pending',
      'tried',
      'failed',
      'abandoned',
    ])
  })

  it('mirrors the Zod id min-length constraint as minLength:1', () => {
    // The Zod schema (consumed by AI-SDK call sites via callLlm)
    // declares `id: z.string().min(1)`. The legacy JSON schema
    // consumed by AgentRunner must enforce the same constraint or the
    // back-compat path silently accepts empty ids and breaks the
    // stable join-key invariant documented on PlanItem.
    const itemProps = (tool.function.parameters.properties.plan as {
      properties: { items: { items: { properties: Record<string, { minLength?: number }> } } }
    }).properties.items.items.properties
    expect(itemProps.id.minLength).toBe(1)
  })
})
