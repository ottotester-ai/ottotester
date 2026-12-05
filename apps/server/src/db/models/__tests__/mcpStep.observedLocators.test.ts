/**
 * Tests for the `observedLocators` field on `IMcpStep`.
 *
 * Three contracts pinned here:
 *
 *   1. **Mongoose round-trip** — a step constructed on the
 *      `TestCase` model with `observedLocators` populated reads back
 *      identically; a step constructed WITHOUT the field reads back
 *      with the field absent (NOT `[]`) because the subdoc uses
 *      `default: undefined`. Preserving the "absent" signal is
 *      load-bearing — the generator distinguishes "no observation,
 *      use existing flow" from "the planner saw nothing useful here".
 *
 *   2. **Zod validation** — `observedLocatorSchema` accepts every
 *      `OBSERVED_LOCATOR_KINDS` value, rejects unknown kinds, rejects
 *      empty selectors, and rejects stray fields (the schema is
 *      `.strict()`).
 *
 *   3. **Single source of truth for kinds** — the Mongoose subdoc's
 *      enum and the zod schema both derive from the
 *      `OBSERVED_LOCATOR_KINDS` constant. Adding a kind to the
 *      constant must propagate to both validation layers
 *      automatically (no parallel array to keep in sync).
 *
 * These are pure-Mongoose / pure-zod tests — no live Mongo
 * connection. The same shape as `TypedAssertionSchema` tests in
 * `donePlannerAssertions.test.ts`.
 */
import { describe, it, expect } from 'vitest'
import {
  OBSERVED_LOCATOR_KINDS,
  observedLocatorSchema,
  type ObservedLocator,
} from '@server/db/models/mcpStep.js'
import { TestCase } from '@server/db/models/TestCase.js'

describe('observedLocatorSchema — zod', () => {
  it('accepts a clause of every kind', () => {
    for (const kind of OBSERVED_LOCATOR_KINDS) {
      const parsed = observedLocatorSchema.safeParse({ kind, selector: 'x' })
      expect(parsed.success, `kind=${kind}`).toBe(true)
    }
  })

  it('rejects an unknown kind', () => {
    expect(
      observedLocatorSchema.safeParse({ kind: 'aria', selector: 'getByRole(...)' }).success,
    ).toBe(false)
  })

  it('rejects an empty selector', () => {
    expect(
      observedLocatorSchema.safeParse({ kind: 'role', selector: '' }).success,
    ).toBe(false)
  })

  it('rejects a missing selector or missing kind', () => {
    expect(observedLocatorSchema.safeParse({ kind: 'role' }).success).toBe(false)
    expect(observedLocatorSchema.safeParse({ selector: 'x' }).success).toBe(false)
  })

  it('rejects a clause carrying a stray field (schema is strict)', () => {
    expect(
      observedLocatorSchema.safeParse({
        kind: 'role',
        selector: 'getByRole("button")',
        // Strict schema — stray field is rejected rather than silently
        // kept. Mirrors the typedAssertionSchema discipline.
        confidence: 'high',
      }).success,
    ).toBe(false)
  })
})

describe('IMcpStep.observedLocators — Mongoose round-trip', () => {
  // Minimum-viable scaffolding so `new TestCase(...)` accepts. The
  // model's required fields are workspaceId, planId, applicationId,
  // variantId, name, and at least one element in `mcpSteps[]`. We
  // construct documents directly (no save() / no live connection) and
  // round-trip via toObject() — the same pattern as the schema-shape
  // assertions in other model unit tests.
  const baseFields = {
    _id: 'tc-1',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Step round-trip',
  }

  it('preserves observedLocators when populated', () => {
    const observed: ObservedLocator[] = [
      { kind: 'role', selector: "getByRole('button', { name: 'Add to cart' })" },
      { kind: 'testid', selector: '[data-testid="cart-icon"]' },
    ]
    const doc = new TestCase({
      ...baseFields,
      mcpSteps: [{ perform: 'Click Add to cart', expect: [], observedLocators: observed }],
    })
    const obj = doc.toObject()
    expect(obj.mcpSteps[0].observedLocators).toEqual(observed)
  })

  it('leaves observedLocators absent (not []) when omitted', () => {
    // Load-bearing: the field MUST round-trip as undefined when not
    // populated. A persisted `[]` would erase the "the planner
    // observed nothing useful here" signal the generator depends on.
    const doc = new TestCase({
      ...baseFields,
      mcpSteps: [{ perform: 'Navigate', expect: [] }],
    })
    const obj = doc.toObject()
    expect(obj.mcpSteps[0].observedLocators).toBeUndefined()
  })

  it('rejects an unknown kind at the Mongoose layer (defense in depth)', () => {
    const doc = new TestCase({
      ...baseFields,
      mcpSteps: [
        {
          perform: 'Click',
          expect: [],
          observedLocators: [{ kind: 'aria-magic' as any, selector: 'x' }],
        },
      ],
    })
    const err = doc.validateSync()
    expect(err).toBeTruthy()
    // Error should reference the bad kind field somewhere in the
    // validation path. Loose substring match — the exact Mongoose
    // path string includes the array index and the field name.
    expect(JSON.stringify(err)).toMatch(/observedLocators.*kind|kind.*observedLocators/i)
  })
})
