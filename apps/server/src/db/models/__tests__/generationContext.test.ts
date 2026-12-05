/**
 * Schema tests for `generationContext` on TestPlan + TypedAssertion.
 *
 * The field is additive-optional everywhere — existing docs without
 * `generationContext` MUST round-trip cleanly (the absence preserves
 * the "we have no provenance for this artifact" signal). Pure-Mongoose
 * tests, no live connection. Same shape as the observedLocators
 * round-trip tests.
 */
import { describe, it, expect } from 'vitest'
import { TestPlan } from '@server/db/models/TestPlan.js'
import { TestCase } from '@server/db/models/TestCase.js'
import {
  typedAssertionSchema,
  typedAssertionGenerationContextSchema,
} from '@server/db/models/mcpStep.js'

describe('TestPlan.generationContext — Mongoose round-trip', () => {
  const baseFields = {
    _id: 'plan-1',
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Default',
    createdByRunId: 'run-1',
  }

  it('persists inputRows + leaves expectedValuesSets defined-but-empty (1A→1B contract)', () => {
    const doc = new TestPlan({
      ...baseFields,
      generationContext: {
        inputRows: [
          {
            setId: '__row__',
            rowId: 'r1',
            valuesSnapshot: { username: 'jdoe', firstName: 'John' },
            claimedAt: new Date('2026-06-07T00:00:00Z'),
          },
        ],
        expectedValuesSets: [],
      },
    })
    const obj = doc.toObject() as any
    expect(obj.generationContext.inputRows).toHaveLength(1)
    expect(obj.generationContext.inputRows[0].setId).toBe('__row__')
    expect(obj.generationContext.inputRows[0].rowId).toBe('r1')
    expect(obj.generationContext.inputRows[0].valuesSnapshot).toEqual({
      username: 'jdoe',
      firstName: 'John',
    })
    // The Slice 1A→1B contract: array exists, populated by 1B.
    expect(obj.generationContext.expectedValuesSets).toEqual([])
  })

  it('round-trips a plan with no generationContext (additive-optional)', () => {
    const doc = new TestPlan({ ...baseFields })
    const obj = doc.toObject() as any
    expect(obj.generationContext).toBeUndefined()
    expect(doc.validateSync()?.errors?.generationContext).toBeUndefined()
  })

  it('accepts an empty generationContext shape (both arrays empty)', () => {
    const doc = new TestPlan({
      ...baseFields,
      generationContext: { inputRows: [], expectedValuesSets: [] },
    })
    expect(doc.validateSync()).toBeUndefined()
    const obj = doc.toObject() as any
    expect(obj.generationContext.inputRows).toEqual([])
    expect(obj.generationContext.expectedValuesSets).toEqual([])
  })
})

describe('TypedAssertion.generationContext — Mongoose round-trip', () => {
  const baseFields = {
    _id: 'tc-1',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Step round-trip',
  }

  it('preserves generationContext when populated on a TypedAssertion', () => {
    const doc = new TestCase({
      ...baseFields,
      mcpSteps: [
        {
          perform: 'Verify welcome banner',
          expect: [
            {
              kind: 'text_equals',
              target: 'the welcome banner',
              value: 'Welcome, jdoe!',
              generationContext: {
                observedValue: 'Welcome, jdoe!',
                derivedFrom: [
                  {
                    source: 'input',
                    setId: '__row__',
                    rowId: 'r1',
                    columnOrName: 'username',
                    value: 'jdoe',
                  },
                ],
              },
            },
          ],
        },
      ],
    })
    const obj = doc.toObject() as any
    const a = obj.mcpSteps[0].expect[0]
    expect(a.generationContext.observedValue).toBe('Welcome, jdoe!')
    expect(a.generationContext.derivedFrom).toHaveLength(1)
    expect(a.generationContext.derivedFrom[0].columnOrName).toBe('username')
  })

  it('leaves generationContext absent when omitted (additive-optional)', () => {
    const doc = new TestCase({
      ...baseFields,
      mcpSteps: [
        {
          perform: 'Verify dashboard heading',
          expect: [
            { kind: 'text_equals', target: 'heading', value: 'Dashboard' },
          ],
        },
      ],
    })
    const obj = doc.toObject() as any
    expect(obj.mcpSteps[0].expect[0].generationContext).toBeUndefined()
  })
})

describe('typedAssertionSchema — generationContext is optional on every variant', () => {
  it('accepts an assertion of every kind without generationContext (unchanged backward-compat)', () => {
    const samples: Array<Record<string, unknown>> = [
      { kind: 'visible', target: 't', value: true },
      { kind: 'checked', target: 't', value: false },
      { kind: 'enabled', target: 't', value: true },
      { kind: 'text_equals', target: 't', value: 'x' },
      { kind: 'text_contains', target: 't', value: 'x' },
      { kind: 'value_equals', target: 't', value: 'x' },
      { kind: 'count_equals', target: 't', value: 2 },
      { kind: 'url_matches', pattern: 'p' },
      { kind: 'freeform', text: 'p' },
    ]
    for (const s of samples) {
      const parsed = typedAssertionSchema.safeParse(s)
      expect(parsed.success, `kind=${s.kind}`).toBe(true)
    }
  })

  it('accepts generationContext on a text_equals assertion', () => {
    const parsed = typedAssertionSchema.safeParse({
      kind: 'text_equals',
      target: 'banner',
      value: 'Welcome, jdoe!',
      generationContext: {
        observedValue: 'Welcome, jdoe!',
        derivedFrom: [
          {
            source: 'input',
            setId: '__row__',
            rowId: 'r1',
            columnOrName: 'username',
            value: 'jdoe',
          },
        ],
      },
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects a generationContext entry with an unknown source', () => {
    const parsed = typedAssertionGenerationContextSchema.safeParse({
      observedValue: 'x',
      derivedFrom: [
        {
          source: 'guessed',
          setId: 's',
          columnOrName: 'c',
          value: 'v',
        },
      ],
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects a generationContext carrying a stray field (schema is strict)', () => {
    const parsed = typedAssertionGenerationContextSchema.safeParse({
      observedValue: 'x',
      derivedFrom: [],
      hint: 'should not be here',
    })
    expect(parsed.success).toBe(false)
  })

  it('accepts source=expected-values reservation for Slice 1B', () => {
    const parsed = typedAssertionGenerationContextSchema.safeParse({
      observedValue: '$50',
      derivedFrom: [
        {
          source: 'expected-values',
          setId: 'expected-totals',
          columnOrName: 'total',
          value: '$50',
        },
      ],
    })
    expect(parsed.success).toBe(true)
  })
})
