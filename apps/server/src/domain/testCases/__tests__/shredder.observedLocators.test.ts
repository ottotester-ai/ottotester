/**
 * shredPlan + normalizeObservedLocators — planner → TestCase data path
 * for the `observedLocators` field.
 *
 * Three contracts pinned here:
 *
 *   1. **Round-trip through shredPlan** — observed locators on a
 *      planner step land on the persisted `IMcpStep.observedLocators`
 *      field intact.
 *   2. **Absent-vs-empty distinction** — an older step
 *      (no field) and a step the planner emitted with `[]` both
 *      result in `observedLocators === undefined` on the persisted
 *      step. The Mongoose subdoc uses `default: undefined` so an
 *      explicit `[]` would otherwise erase the "absent" signal; the
 *      shred-seam normalizer is the second defense-in-depth layer
 *      enforcing the same posture.
 *   3. **Defensive validation** — malformed entries (unknown kind,
 *      empty selector, non-array input) are dropped silently rather
 *      than poisoning persistence. Mirrors `normalizeExpect`'s
 *      "drop the bad, keep the good" stance.
 */
import { describe, it, expect } from 'vitest'
import { shredPlan, normalizeObservedLocators } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

describe('normalizeObservedLocators', () => {
  it('returns undefined for null / undefined / non-array input', () => {
    expect(normalizeObservedLocators(undefined)).toBeUndefined()
    expect(normalizeObservedLocators(null)).toBeUndefined()
    expect(normalizeObservedLocators('not an array')).toBeUndefined()
    expect(normalizeObservedLocators({ kind: 'role', selector: 'x' })).toBeUndefined()
  })

  it('returns undefined for an empty array (preserves absent signal)', () => {
    expect(normalizeObservedLocators([])).toBeUndefined()
  })

  it('returns undefined when every entry is malformed', () => {
    expect(
      normalizeObservedLocators([
        { kind: 'unknown', selector: 'x' },
        { kind: 'role', selector: '' },
        { selector: 'no kind' },
      ]),
    ).toBeUndefined()
  })

  it('returns the valid subset when entries mix valid + malformed', () => {
    const out = normalizeObservedLocators([
      { kind: 'role', selector: "getByRole('button')" },
      { kind: 'unknown', selector: 'x' }, // dropped
      { kind: 'testid', selector: '[data-testid="x"]' },
    ])
    expect(out).toEqual([
      { kind: 'role', selector: "getByRole('button')" },
      { kind: 'testid', selector: '[data-testid="x"]' },
    ])
  })
})

describe('shredPlan — observedLocators round-trip', () => {
  it('threads observedLocators from planner step to IMcpStep.observedLocators', () => {
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Shop',
          tests: [
            {
              name: 'Add to cart',
              file: 'tests/shop/add-to-cart.spec.ts',
              steps: [
                {
                  perform: 'Click Add to Cart',
                  expect: [],
                  observedLocators: [
                    { kind: 'role', selector: "getByRole('button', { name: 'Add to cart' })" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }
    const result = shredPlan(plan)
    expect(result.testCases[0].mcpSteps[0].observedLocators).toEqual([
      { kind: 'role', selector: "getByRole('button', { name: 'Add to cart' })" },
    ])
  })

  it('leaves observedLocators undefined on older steps (no field)', () => {
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Legacy',
          tests: [
            {
              name: 'Older plan',
              file: 'tests/legacy.spec.ts',
              steps: [{ perform: 'Navigate', expect: [] }],
            },
          ],
        },
      ],
    }
    const result = shredPlan(plan)
    expect(result.testCases[0].mcpSteps[0].observedLocators).toBeUndefined()
  })

  it('strips a stray empty observedLocators array (preserves absent signal)', () => {
    const plan: PlaywrightPlan = {
      suites: [
        {
          name: 'Sloppy',
          tests: [
            {
              name: 'Step emitted with empty array',
              file: 'tests/x.spec.ts',
              steps: [
                { perform: 'Navigate', expect: [], observedLocators: [] },
              ],
            },
          ],
        },
      ],
    }
    const result = shredPlan(plan)
    // An explicit `[]` from the planner would otherwise persist as a
    // signal-erasing empty array. The shred-seam normalizer drops it
    // to `undefined` to match the Mongoose subdoc's `default:
    // undefined` posture.
    expect(result.testCases[0].mcpSteps[0].observedLocators).toBeUndefined()
  })
})
