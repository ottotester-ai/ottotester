/**
 * The strict form a structured-output schema is sent in, and how the
 * answer is read back. See `strictOutputSchema.ts`.
 *
 * Two halves, pinned separately: what goes over the wire (every field
 * required, the optional ones nullable), and what the caller gets back (a
 * null where a field was optional reads exactly like the field left out).
 */
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { toStrictOutputSchema } from '../strictOutputSchema.js'

type Strict = {
  jsonSchema: Record<string, any>
  validate: (v: unknown) => Promise<{ success: boolean; value?: unknown; error?: unknown }> | { success: boolean; value?: unknown; error?: unknown }
}
const strict = (s: unknown) => toStrictOutputSchema(s) as Strict
const wire = (s: unknown) => strict(s).jsonSchema
const read = async (s: unknown, v: unknown) => strict(s).validate(v)

const Step = z.object({
  perform: z.string().optional(),
  expect: z.array(z.string().min(1)).min(1),
})
const Doc = z.object({
  name: z.string().min(1).max(200),
  steps: z.array(Step).optional(),
  summary: z.string().default(''),
})

describe('what is sent', () => {
  it('lists every property as required, at every depth', () => {
    const s = wire(Doc)
    expect(s.required).toEqual(['name', 'steps', 'summary'])
    const step = s.properties.steps.anyOf[0].items
    expect(step.required).toEqual(['perform', 'expect'])
  })

  it('sends a field that was optional as "this or null"', () => {
    const s = wire(Doc)
    expect(s.properties.steps.anyOf[1]).toEqual({ type: 'null' })
    expect(s.properties.steps.anyOf[0].type).toBe('array')
    const perform = s.properties.steps.anyOf[0].items.properties.perform
    expect(perform).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
  })

  it('leaves a required field as it was, with no null added', () => {
    const s = wire(Doc)
    expect(s.properties.name.anyOf).toBeUndefined()
    expect(s.properties.name.type).toBe('string')
  })

  it('refuses extra properties on every object', () => {
    const s = wire(Doc)
    expect(s.additionalProperties).toBe(false)
    expect(s.properties.steps.anyOf[0].items.additionalProperties).toBe(false)
  })

  it('drops the keywords strict mode does not take, and nothing else', () => {
    const text = JSON.stringify(wire(Doc))
    expect(text).not.toMatch(/"minLength"|"maxLength"|"default"/)
    // minItems is in the strict subset and stays.
    expect(text).toContain('"minItems"')
  })

  it('keeps a field that is literally named after a dropped keyword', () => {
    const s = wire(z.object({ default: z.string() }))
    expect(s.required).toEqual(['default'])
    expect(s.properties.default.type).toBe('string')
  })

  it('sends an already-strict schema with the same shape it had', () => {
    const already = z.object({ verdict: z.enum(['same', 'different']), reasons: z.array(z.string()) })
    const s = wire(already)
    expect(s.required).toEqual(['verdict', 'reasons'])
    expect(JSON.stringify(s)).not.toContain('"null"')
  })

  it('passes a schema that is not a Zod schema through untouched', () => {
    const custom = { jsonSchema: { type: 'object' } }
    expect(toStrictOutputSchema(custom)).toBe(custom)
  })

  it('builds the strict form once per schema', () => {
    expect(toStrictOutputSchema(Doc)).toBe(toStrictOutputSchema(Doc))
  })
})

describe('what is read back', () => {
  it('reads a null in an optional field as the field left out', async () => {
    const withNulls = await read(Doc, {
      name: 'Search',
      steps: [{ perform: null, expect: ['results appear'] }],
      summary: null,
    })
    const leftOut = await read(Doc, {
      name: 'Search',
      steps: [{ expect: ['results appear'] }],
    })
    expect(withNulls.success).toBe(true)
    expect(withNulls.value).toStrictEqual(leftOut.value)
    expect(withNulls.value).toStrictEqual({ name: 'Search', steps: [{ expect: ['results appear'] }], summary: '' })
  })

  it('reads a null list as no list', async () => {
    const r = await read(Doc, { name: 'Search', steps: null, summary: 'x' })
    expect(r.value).toStrictEqual({ name: 'Search', summary: 'x' })
  })

  it('still accepts a model that leaves optional fields out', async () => {
    const r = await read(Doc, { name: 'Search' })
    expect(r.success).toBe(true)
    expect(r.value).toStrictEqual({ name: 'Search', summary: '' })
  })

  it('keeps a null the original schema itself allows', async () => {
    const s = z.object({ note: z.string().nullable() })
    expect(wire(s).required).toEqual(['note'])
    const r = await read(s, { note: null })
    expect(r.value).toStrictEqual({ note: null })
  })

  it('still enforces the limits it stopped sending', async () => {
    expect((await read(Doc, { name: '' })).success).toBe(false)
    expect((await read(Doc, { name: 'x'.repeat(201) })).success).toBe(false)
    expect((await read(Doc, { name: 'ok', steps: [{ expect: [] }] })).success).toBe(false)
  })

  it('still rejects a null in a required field', async () => {
    expect((await read(Doc, { name: null })).success).toBe(false)
  })
})
