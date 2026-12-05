/**
 * Every step of a proposed test carries a check: actions join the next
 * check, actions after the last check get the one check every action
 * has, and nothing else is added. Pure.
 */
import { describe, expect, it } from 'vitest'
import { STEPS_FINISH_CHECK, foldStepsIntoChecks } from '../candidateTestSteps.js'

const check = (description: string) => ({ kind: 'freeform' as const, description })

describe('steps that each carry a check', () => {
  it('keeps what else a check carries with it', () => {
    expect(foldStepsIntoChecks([{ perform: 'Open', expect: [] }, { perform: 'Look', expect: [{ ...check(' It shows '), check: 12 }] }]))
      .toEqual([{ perform: 'Open, then look', expect: [{ kind: 'freeform', description: 'It shows', check: 12 }] }])
  })

  it('puts an action with no check into the next step that checks something, before its check', () => {
    expect(foldStepsIntoChecks([
      { perform: 'Open the search page', expect: [] },
      { perform: 'Scroll to the bottom', expect: [] },
      { perform: 'Select Return to top', expect: [check('The page is at the top')] },
      { expect: [check('The search box has focus')] },
    ])).toEqual([
      { perform: 'Open the search page, then scroll to the bottom, then select Return to top', expect: [check('The page is at the top')] },
      { expect: [check('The search box has focus')] },
    ])
  })

  it('makes the actions after the last check a final step, so they stay after it', () => {
    expect(foldStepsIntoChecks([
      { perform: 'Save the grant', expect: [check('Saved shows')] },
      { perform: 'Delete the grant', expect: [] },
      { perform: 'Sign out', expect: [] },
    ])).toEqual([
      { perform: 'Save the grant', expect: [check('Saved shows')] },
      { perform: 'Delete the grant, then sign out', expect: [check(STEPS_FINISH_CHECK)] },
    ])
  })

  it('gives a test with no checks one step with the check every action has', () => {
    expect(foldStepsIntoChecks([{ perform: 'Open the page', expect: [] }, { perform: 'Select Print', expect: [] }]))
      .toEqual([{ perform: 'Open the page, then select Print', expect: [check(STEPS_FINISH_CHECK)] }])
  })

  it('reads joined actions as one sentence: no end mark before "then", and the next action in lower case', () => {
    expect(foldStepsIntoChecks([
      { perform: 'Scroll to the bottom of the page.', expect: [] },
      { perform: 'Click the "Return to top" link.', expect: [check('The page is at the top')] },
      { perform: 'Save the form;', expect: [] },
      { perform: 'OK the dialog', expect: [] },
    ])).toEqual([
      { perform: 'Scroll to the bottom of the page, then click the "Return to top" link.', expect: [check('The page is at the top')] },
      { perform: 'Save the form, then OK the dialog', expect: [check(STEPS_FINISH_CHECK)] },
    ])
  })

  it('drops a step with nothing to do or check, and a check with no words', () => {
    expect(foldStepsIntoChecks([
      { perform: '  ', expect: [check(' ')] },
      { perform: 'Open the page', expect: [check(' The heading shows ')] },
    ])).toEqual([{ perform: 'Open the page', expect: [check('The heading shows')] }])
    expect(foldStepsIntoChecks([])).toEqual([])
  })
})

describe('planCheckOfProposed', () => {
  it("is the free-text fallback of a kept test's checks, and a typed source check still wins", async () => {
    const { planCheckOfProposed } = await import('../candidateTestSteps.js')
    const { keptTestOfProposed } = await import('@server/application/scriptProcessing/keptChecks.js')
    expect(planCheckOfProposed({ description: '  The list shows 3 rows ' })).toEqual({ kind: 'freeform', text: 'The list shows 3 rows' })
    const typed = { kind: 'visible' as const, target: 'the results list', value: true }
    const kept = keptTestOfProposed({
      name: 't',
      steps: [{ expect: [{ description: ' The list shows 3 rows ' }, { description: 'The results list is visible' }] }],
      sourceTest: { checks: [{ words: 'The results list is visible', check: typed, code: 'await expect(list).toBeVisible()', runs: 'always' }] } as never,
    })
    expect(kept.checks.map(c => c.clause)).toEqual([planCheckOfProposed({ description: ' The list shows 3 rows ' }), typed])
    expect(kept.checks[1]).toMatchObject({ code: 'await expect(list).toBeVisible()', runs: 'always' })
  })
})
