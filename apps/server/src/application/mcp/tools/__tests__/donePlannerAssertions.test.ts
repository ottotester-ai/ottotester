/**
 * Tests for the typed planner assertion schema.
 *
 * Two surfaces, kept in sync:
 *   - `typedAssertionSchema` — the zod `discriminatedUnion('kind', …)`
 *     used by the AI-SDK `done` tool. The strict validation authority.
 *   - `TYPED_ASSERTION_JSON_SCHEMA` — the hand-written `oneOf` legacy
 *     JSON-Schema equivalent fed to the OpenAI-shape planner tool.
 *
 * The parity tests below fail if the two drift — a new kind added to
 * one but not the other, or a `required` / field-name mismatch.
 */
import { describe, it, expect } from 'vitest'
import { TYPED_ASSERTION_JSON_SCHEMA } from '@server/application/mcp/tools/done.planner.js'
import { planSavedNumberProblems } from '@server/application/scriptProcessing/outputChecks.js'
import { TYPED_ASSERTION_KINDS, typedAssertionSchema } from '@server/db/models/mcpStep.js'

describe('typedAssertionSchema — zod discriminated union', () => {
  it('accepts a valid clause of every kind', () => {
    const valid = [
      { kind: 'visible', target: 'the heading', value: true },
      { kind: 'checked', target: 'the opt-in box', value: false },
      { kind: 'enabled', target: 'the submit button', value: true },
      { kind: 'text_equals', target: 'the title', value: 'Welcome' },
      { kind: 'text_contains', target: 'the banner', value: 'success' },
      { kind: 'value_equals', target: 'the email field', value: 'a@b.com' },
      { kind: 'count_equals', target: 'the result rows', value: 3 },
      { kind: 'url_matches', pattern: '/dashboard' },
      { kind: 'freeform', text: 'the page settles within 2s' },
    ]
    for (const clause of valid) {
      expect(typedAssertionSchema.safeParse(clause).success).toBe(true)
    }
  })

  it('rejects an unknown kind', () => {
    expect(typedAssertionSchema.safeParse({ kind: 'sparkles', target: 'x', value: true }).success).toBe(false)
  })

  it('rejects a boolean-kind clause carrying a string value', () => {
    expect(typedAssertionSchema.safeParse({ kind: 'visible', target: 'x', value: 'yes' }).success).toBe(false)
  })

  it('rejects a text-kind clause carrying a boolean value', () => {
    expect(typedAssertionSchema.safeParse({ kind: 'text_equals', target: 'x', value: true }).success).toBe(false)
  })

  it('rejects a count_equals clause with a negative or non-integer value', () => {
    expect(typedAssertionSchema.safeParse({ kind: 'count_equals', target: 'x', value: -1 }).success).toBe(false)
    expect(typedAssertionSchema.safeParse({ kind: 'count_equals', target: 'x', value: 2.5 }).success).toBe(false)
    expect(typedAssertionSchema.safeParse({ kind: 'count_equals', target: 'x', value: 0 }).success).toBe(true)
  })

  it('rejects a clause missing its kind-specific required field', () => {
    expect(typedAssertionSchema.safeParse({ kind: 'visible', value: true }).success).toBe(false) // no target
    expect(typedAssertionSchema.safeParse({ kind: 'url_matches' }).success).toBe(false) // no pattern
    expect(typedAssertionSchema.safeParse({ kind: 'freeform' }).success).toBe(false) // no text
  })

  it('rejects a url_matches / freeform clause carrying a stray target', () => {
    // url_matches uses `pattern`, freeform uses `text` — neither carries
    // a `target`. Each per-kind branch is `.strict()`, so a clause with
    // a stray key is rejected rather than silently keeping it.
    expect(
      typedAssertionSchema.safeParse({ kind: 'url_matches', target: 'x', pattern: '/y' }).success,
    ).toBe(false)
    expect(
      typedAssertionSchema.safeParse({ kind: 'freeform', target: 'x', text: 'hi' }).success,
    ).toBe(false)
  })
})

describe('typed-assertion legacy JSON-Schema parity', () => {
  it('the oneOf covers exactly the same kinds as the zod union', () => {
    const jsonKinds = TYPED_ASSERTION_JSON_SCHEMA.oneOf.map(
      branch => branch.properties.kind.const,
    )
    expect(jsonKinds.slice().sort()).toEqual([...TYPED_ASSERTION_KINDS].slice().sort())
  })

  it("every kind the zod union accepts has a matching oneOf branch the JSON-Schema would too", () => {
    // For each kind, build a minimal valid clause, confirm zod accepts
    // it, and confirm the legacy JSON-Schema branch's `required` list
    // names exactly the clause's keys.
    const sample: Record<string, Record<string, unknown>> = {
      visible: { kind: 'visible', target: 't', value: true },
      checked: { kind: 'checked', target: 't', value: true },
      enabled: { kind: 'enabled', target: 't', value: true },
      text_equals: { kind: 'text_equals', target: 't', value: 's' },
      text_contains: { kind: 'text_contains', target: 't', value: 's' },
      value_equals: { kind: 'value_equals', target: 't', value: 's' },
      count_equals: { kind: 'count_equals', target: 't', value: 1 },
      url_matches: { kind: 'url_matches', pattern: 'p' },
      url_param_equals: { kind: 'url_param_equals', param: 'q', value: 's' },
      url_equals: { kind: 'url_equals', value: '/a' },
      freeform: { kind: 'freeform', text: 'x' },
      number_saved: { kind: 'number_saved', target: 't', measure: 'shown', name: 'n' },
      number_compare: { kind: 'number_compare', target: 't', measure: 'elements', op: 'greater_than', against: 'n' },
    }
    // Keys a valid clause carries that the branch cannot list as required,
    // because exactly one of them is set (enforced by zod's refine).
    const exactlyOneOf: Record<string, string[]> = { number_compare: ['against'] }
    for (const branch of TYPED_ASSERTION_JSON_SCHEMA.oneOf) {
      const kind = branch.properties.kind.const
      const clause = sample[kind]
      expect(clause, `sample missing for kind ${kind}`).toBeDefined()
      expect(typedAssertionSchema.safeParse(clause).success).toBe(true)
      const required = Object.keys(clause).filter(k => !(exactlyOneOf[kind] ?? []).includes(k))
      expect(branch.required.slice().sort()).toEqual(required.sort())
    }
  })
})

describe('number checks', () => {
  const compare = { kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than' }

  it('accepts a comparison with a saved name or with a fixed number', () => {
    expect(typedAssertionSchema.safeParse({ ...compare, against: 'AND total' }).success).toBe(true)
    expect(typedAssertionSchema.safeParse({ ...compare, value: 0 }).success).toBe(true)
  })

  it('refuses a comparison with both, or neither', () => {
    expect(typedAssertionSchema.safeParse({ ...compare, against: 'AND total', value: 0 }).success).toBe(false)
    expect(typedAssertionSchema.safeParse(compare).success).toBe(false)
  })

  it('refuses an unknown measure or op, and a blank saved name', () => {
    expect(typedAssertionSchema.safeParse({ ...compare, measure: 'rows', value: 1 }).success).toBe(false)
    expect(typedAssertionSchema.safeParse({ ...compare, op: 'at_least', value: 1 }).success).toBe(false)
    expect(
      typedAssertionSchema.safeParse({ kind: 'number_saved', target: 't', measure: 'shown', name: '   ' }).success,
    ).toBe(false)
  })

  it('trims a saved name', () => {
    const parsed = typedAssertionSchema.parse({ kind: 'number_saved', target: 't', measure: 'shown', name: ' AND total ' })
    expect((parsed as { name: string }).name).toBe('AND total')
  })
})

const save = (name: string) => ({ kind: 'number_saved', target: 'the results total', measure: 'shown', name })
const compareWith = (against: string) =>
  ({ kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'greater_than', against })
const step = (...expect: unknown[]) => ({ perform: 'x', expect })

describe('planSavedNumberProblems', () => {
  it('names each test with a problem, for the planner to fix', () => {
    const plan = {
      suites: [{
        tests: [
          { name: 'Good', steps: [step(save('a')), step(compareWith('a'))] },
          { name: 'Default operator OR', steps: [step(compareWith('AND total'))] },
        ],
      }],
    }
    expect(planSavedNumberProblems(plan)).toBe(
      'The plan was not saved. Fix the number checks below, then call done again:\n'
        + '- "Default operator OR": Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    )
  })

  it('is null for a plan that keeps the rules, or has no suites', () => {
    expect(planSavedNumberProblems({ suites: [{ tests: [{ name: 'x', steps: [step(save('a'))] }] }] })).toBeNull()
    expect(planSavedNumberProblems(undefined)).toBeNull()
  })
})
