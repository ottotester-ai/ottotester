/**
 * The plan steps a run log line names for a script that doesn't compile:
 * each error, at the compiler's line and column, is in the innermost
 * `test.step` around it, as the script checks read steps, and that step's
 * title names a plan step. When unsure, no step is named.
 */
import { describe, it, expect } from 'vitest'
import { renderAssertion } from '@server/db/models/mcpStep.js'
import { planStepNumberOf, planStepsOfErrors } from '../outputChecks.js'

const listShown = { kind: 'visible', target: 'the loans list', value: true } as const
const countShown = { kind: 'visible', target: 'the loan count', value: true } as const
const planSteps = [
  { perform: 'Open the loans page' },
  { perform: 'Filter by date', expect: [listShown, countShown] },
  { perform: 'Sort by amount' },
]
const countWords = renderAssertion(countShown)

/** An error at the first place `text` is in `code`, as the compiler gives
 * it: line and column from 1. */
function errorAt(code: string, text: string): { line: number; column: number } {
  const at = code.indexOf(text)
  if (at < 0) throw new Error(`not in the script: ${text}`)
  const before = code.slice(0, at).split('\n')
  return { line: before.length, column: before[before.length - 1]!.length + 1 }
}

describe('planStepNumberOf', () => {
  it("names a step by its action, and by any of its checks' words", () => {
    expect(planStepNumberOf(planSteps, 'Sort by amount')).toBe(3)
    expect(planStepNumberOf(planSteps, renderAssertion(listShown))).toBe(2)
    // Not the step's first check: only the check's own step holds it.
    expect(planStepNumberOf(planSteps, countWords)).toBe(2)
  })

  it('names none for words no step has, or two steps share', () => {
    expect(planStepNumberOf(planSteps, 'Delete a loan')).toBeUndefined()
    expect(planStepNumberOf([...planSteps, { perform: 'Sort by amount' }], 'Sort by amount')).toBeUndefined()
  })
})

describe('planStepsOfErrors', () => {
  const code = [
    "import { test, expect } from '@playwright/test'",
    "test('Filter loans', async ({ page }) => {",
    "  await test.step('Open the loans page', async () => {",
    '    await page.goto(undefinedThing)',
    '  })',
    "  await test.step('Filter by date', async () => {",
    `    await test.step(${JSON.stringify(countWords)}, async () => {`,
    '      await expect(page.nope()).toBeVisible()',
    '    })',
    '  })',
    "  await test.step('Sort by amount', async () => {",
    '    await page.click(1)',
    '  })',
    '  missing()',
    '})',
  ].join('\n')

  it("names each error's innermost step, each once, in order", () => {
    const errors = ['page.click(1)', 'undefinedThing', 'page.nope()', 'undefinedThing'].map(t => errorAt(code, t))
    expect(planStepsOfErrors(code, errors, planSteps)).toEqual({ steps: [1, 2, 3], all: true })
  })

  it('names the inner of two steps on one line by where on the line the error is', () => {
    const oneLine = `import { test } from '@playwright/test'\ntest('x', async ({ page }) => {\n  await test.step('Sort by amount', async () => { await outerThing(); await test.step(${JSON.stringify(countWords)}, async () => { await innerThing() }) })\n})`
    expect(planStepsOfErrors(oneLine, [errorAt(oneLine, 'innerThing')], planSteps)).toEqual({ steps: [2], all: true })
    expect(planStepsOfErrors(oneLine, [errorAt(oneLine, 'outerThing')], planSteps)).toEqual({ steps: [3], all: true })
  })

  it("doesn't take a step of something else for a test step", () => {
    const wizard = "import { test } from '@playwright/test'\ntest('x', async ({ page }) => {\n  await wizard.step('Sort by amount', async () => { await nope() })\n})"
    expect(planStepsOfErrors(wizard, [errorAt(wizard, 'nope')], planSteps)).toEqual({ steps: [], all: false })
  })

  it('names none for an error in no step, or a step it is unsure of', () => {
    expect(planStepsOfErrors(code, [errorAt(code, 'missing()'), errorAt(code, 'page.click(1)')], planSteps)).toEqual({ steps: [3], all: false })
    const other = code.replace("'Sort by amount'", "'Something else'")
    expect(planStepsOfErrors(other, [errorAt(other, 'page.click(1)')], planSteps)).toEqual({ steps: [], all: false })
    // A title the check can't read as words.
    const unread = code.replace("'Sort by amount'", 'someTitle')
    expect(planStepsOfErrors(unread, [errorAt(unread, 'page.click(1)')], planSteps)).toEqual({ steps: [], all: false })
    // A place that isn't in the script.
    expect(planStepsOfErrors(code, [{ line: 99, column: 1 }], planSteps)).toEqual({ steps: [], all: false })
  })
})
