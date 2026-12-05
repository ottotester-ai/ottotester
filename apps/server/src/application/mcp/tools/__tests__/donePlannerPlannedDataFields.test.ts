/**
 * Parity + content tests for the planner `done` tool's
 * `plannedDataFields` field.
 *
 * Two surfaces, kept in sync:
 *   - `plannerDoneInputSchema` — the AI-SDK zod schema (strict
 *     validation authority; rejects an unnameable key at the boundary).
 *   - `getPlannerDoneTool()` — the legacy OpenAI `ChatCompletionTool`
 *     shape the planner agent still uses.
 *
 * The two must agree on the `plannedDataFields` item shape — same
 * properties, same required fields. The parity test below pins that.
 */
import { describe, it, expect } from 'vitest'
import {
  plannerDoneInputSchema,
  getPlannerDoneTool,
} from '@server/application/mcp/tools/done.planner.js'
import { PLANNED_DATA_FIELD_SOURCES } from '@server/db/models/plannedDataField.js'

function planWithTest(testFields: Record<string, unknown>) {
  return {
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
              steps: [{ perform: 'Fill title', expect: [] }],
              ...testFields,
            },
          ],
        },
      ],
    },
    summary: 's',
  }
}

describe('planner done tool — plannedDataFields', () => {
  it('zod schema accepts a test with plannedDataFields populated', () => {
    const result = plannerDoneInputSchema.safeParse(
      planWithTest({
        plannedDataFields: [
          { key: 'recordTitle', value: 'Test Record', source: 'fill' },
          { key: 'confirmationNumber', source: 'assertion' },
        ],
      }),
    )
    expect(result.success).toBe(true)
  })

  it('zod schema accepts a test that omits plannedDataFields', () => {
    const result = plannerDoneInputSchema.safeParse(planWithTest({}))
    expect(result.success).toBe(true)
  })

  it('zod schema rejects an unnameable key (field_N) at the boundary', () => {
    const result = plannerDoneInputSchema.safeParse(
      planWithTest({ plannedDataFields: [{ key: 'field_1', source: 'fill' }] }),
    )
    expect(result.success).toBe(false)
  })

  it('zod schema rejects an invalid source', () => {
    const result = plannerDoneInputSchema.safeParse(
      planWithTest({ plannedDataFields: [{ key: 'email', source: 'expected' }] }),
    )
    expect(result.success).toBe(false)
  })

  it("legacy JSON-Schema's plannedDataFields shape matches the zod source enum (parity)", () => {
    const tool = getPlannerDoneTool()
    const testItems: any = tool.function.parameters.properties.plan.properties.suites.items
      .properties.tests.items
    const pdf = testItems.properties.plannedDataFields
    expect(pdf).toBeDefined()
    expect(pdf.items.required).toEqual(['key', 'source'])
    expect(pdf.items.properties.source.enum.slice().sort()).toEqual(
      [...PLANNED_DATA_FIELD_SOURCES].slice().sort(),
    )
    // `plannedDataFields` itself is OPTIONAL on a test — fixtures and
    // data-free tests omit it. Pin that so a future schema-tighten pass
    // doesn't make those tests invalid.
    expect(testItems.required).not.toContain('plannedDataFields')
  })

  it("accepts a field's id on the page and the answer that opens it, in both schemas", async () => {
    const result = plannerDoneInputSchema.safeParse(
      planWithTest({
        plannedDataFields: [
          { key: 'country', value: 'USA: UNITED STATES', source: 'fill', pageId: 'applicant--country' },
          { key: 'state', value: 'WA: Washington', source: 'fill', pageId: 'applicant--state', opensWhen: 'when Country is USA: UNITED STATES' },
        ],
      }),
    )
    expect(result.success).toBe(true)
    const pdf = (getPlannerDoneTool().function.parameters as any).properties.plan.properties.suites.items
      .properties.tests.items.properties.plannedDataFields
    expect(pdf.items.properties.pageId.type).toBe('string')
    expect(pdf.items.properties.opensWhen.type).toBe('string')
    // Every property the zod schema takes, the model-facing schema offers.
    const { plannedDataFieldSchema } = await import('@server/db/models/plannedDataField.js')
    expect(Object.keys(pdf.items.properties).sort()).toEqual(Object.keys(plannedDataFieldSchema.shape).sort())
  })
})
