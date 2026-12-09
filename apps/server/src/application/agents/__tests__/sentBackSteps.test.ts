/**
 * The steps a sent-back line names, as the run log numbers a test's steps:
 * the proposed test's own, by the same lookup as the not-seen lines, or the
 * plan's for a test not made from one. From the words of the checks the
 * script dropped or changed, and from the `test.step` each compile error's
 * line is in. Never the compiler's or the script's words.
 */
import { describe, it, expect } from 'vitest'

const { sentBackStepsOf } = await import('@server/application/agents/generator.js')

const freeform = (text: string) => ({ kind: 'freeform', text })
/** A proposed test of two steps, and the five planned for it. */
const proposed = {
  _id: 'cand-1', name: 'Finds a stopword',
  steps: [
    { perform: 'Search for "the"', expect: [{ kind: 'freeform', description: 'Three results show' }] },
    { perform: 'Open the first result and read the highlighted match there', expect: [{ kind: 'freeform', description: 'The match is highlighted' }] },
  ],
} as never
const mcpSteps = [
  { perform: 'Type "the"', expect: [] },
  { perform: 'Press Enter', expect: [freeform('Three results show')] },
  { perform: 'Click the first result', expect: [] },
  { perform: 'Scroll to the match', expect: [] },
  { perform: 'Read it', expect: [freeform('The match is highlighted')] },
] as never
const fromProposed = { mcpSteps, candidateTestId: 'cand-1' }
const ownPlan = { mcpSteps }

const script = [
  "test('Finds a stopword', async ({ page }) => {", //          1
  "  await test.step('Press Enter', async () => {", //          2
  '    await page.keyboard.press(Enter)', //                    3
  '  })', //                                                    4
  "  await test.step('The match is highlighted', async () => {", // 5
  '    await expect(page.nope()).toBeVisible()', //             6
  '  })', //                                                    7
  '  missing()', //                                             8
  '})', //                                                      9
].join('\n')

/** Errors at these lines, at the line's first non-space character. */
const at = (...lines: number[]) => lines.map(line => ({ line, column: script.split('\n')[line - 1]!.search(/\S/) + 1 }))

describe('sentBackStepsOf', () => {
  it("numbers a test's dropped and changed checks by its proposed test's steps", () => {
    expect(sentBackStepsOf(fromProposed, proposed).teamChecks({ dropped: [5, 4], changed: [2] }))
      .toEqual({ dropped: [2], changed: [1] })
  })

  it('numbers them by the plan for a test not made from a proposed test', () => {
    expect(sentBackStepsOf(ownPlan, null).teamChecks({ dropped: [5], changed: [2] }))
      .toEqual({ dropped: [5], changed: [2] })
  })

  it("names none when the proposed test can't be read", () => {
    expect(sentBackStepsOf(fromProposed, null).teamChecks({ dropped: [5], changed: [] })).toEqual({ dropped: [], changed: [] })
  })

  it('names the steps compile errors fall in, and says when some fall in none', () => {
    expect(sentBackStepsOf(fromProposed, proposed).errors(script, at(3, 6))).toEqual({ numbers: [1, 2], all: true })
    expect(sentBackStepsOf(ownPlan, null).errors(script, at(6, 8))).toEqual({ numbers: [5], all: false })
    // Two plan steps of one proposed step: every error is still in a step.
    const twoInOne = script.replace("'Press Enter'", "'Click the first result'")
    expect(sentBackStepsOf(fromProposed, proposed).errors(twoInOne, at(3, 6))).toEqual({ numbers: [2], all: true })
    expect(sentBackStepsOf(ownPlan, null).errors(script, at(8))).toBeUndefined()
    expect(sentBackStepsOf(ownPlan, null).errors(script, [])).toBeUndefined()
  })
})
