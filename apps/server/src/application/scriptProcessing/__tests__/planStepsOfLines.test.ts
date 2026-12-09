/**
 * The plan steps a run log line names for a script that was sent back: the
 * step some check words belong to, and the steps a script's compile errors
 * fall in, by the `test.step` around each error's line.
 */
import { describe, it, expect } from 'vitest'
import { renderAssertion } from '@server/db/models/mcpStep.js'
import { planStepNumberOf, planStepsOfLines } from '../outputChecks.js'

const listShown = { kind: 'visible', target: 'the loans list', value: true } as const
const countShown = { kind: 'visible', target: 'the loan count', value: true } as const
const planSteps = [
  { perform: 'Open the loans page' },
  { perform: 'Filter by date', expect: [listShown, countShown] },
  { perform: 'Sort by amount' },
]
const countWords = renderAssertion(countShown)

describe('planStepNumberOf', () => {
  it("names a step by its action, and by any of its checks' words", () => {
    expect(planStepNumberOf(planSteps, 'Sort by amount')).toBe(3)
    expect(planStepNumberOf(planSteps, renderAssertion(listShown))).toBe(2)
    // Not the step's first check: only the check's own step holds it.
    expect(planStepNumberOf(planSteps, countWords)).toBe(2)
  })

  it("gives a check's words to the step holding that check, though another step's action is the same words", () => {
    const save = { kind: 'freeform', text: 'Click Save' }
    const steps = [{ perform: 'Fill the form', expect: [listShown, save] }, { perform: 'Click Save' }]
    expect(planStepNumberOf(steps, 'Click Save', 'check')).toBe(1)
    expect(planStepNumberOf(steps, 'Click Save')).toBe(2)
  })

  it('names none for words no step has, or two steps share', () => {
    expect(planStepNumberOf(planSteps, 'Delete a loan')).toBeUndefined()
    expect(planStepNumberOf([...planSteps, { perform: 'Sort by amount' }], 'Sort by amount')).toBeUndefined()
  })
})

describe('planStepsOfLines', () => {
  const code = [
    "import { test, expect } from '@playwright/test'", //       1
    "test('Filter loans', async ({ page }) => {", //            2
    "  await test.step('Open the loans page', async () => {", // 3
    '    await page.goto(undefinedThing)', //                    4
    '  })', //                                                   5
    "  await test.step('Filter by date', async () => {", //      6
    `    await test.step(${JSON.stringify(countWords)}, async () => {`, // 7
    '      await expect(page.nope()).toBeVisible()', //          8
    '    })', //                                                 9
    '  })', //                                                  10
    "  await test.step('Sort by amount', async () => {", //     11
    '    await page.click(1)', //                               12
    '  })', //                                                  13
    '  missing()', //                                           14
    '})', //                                                    15
  ].join('\n')

  it("names each error's innermost step, each once, in order", () => {
    expect(planStepsOfLines(code, [12, 4, 8, 4], planSteps)).toEqual({ steps: [1, 2, 3], all: true })
  })

  it('names the inner of two steps on one line', () => {
    const oneLine = `test('x', async ({ page }) => {\n  await test.step('Sort by amount', async () => { await test.step(${JSON.stringify(countWords)}, async () => { await nope() }) })\n})`
    expect(planStepsOfLines(oneLine, [2], planSteps)).toEqual({ steps: [2], all: true })
  })

  it('says when an error falls in no step', () => {
    expect(planStepsOfLines(code, [14, 12], planSteps)).toEqual({ steps: [3], all: false })
    expect(planStepsOfLines(code, [14], planSteps)).toEqual({ steps: [], all: false })
  })

  it('names nothing for a step whose title is no plan step', () => {
    const other = code.replace("'Sort by amount'", "'Something else'")
    expect(planStepsOfLines(other, [12], planSteps)).toEqual({ steps: [], all: false })
  })
})
