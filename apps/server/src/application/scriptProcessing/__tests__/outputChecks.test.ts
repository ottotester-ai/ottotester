/**
 * The planner's finish-step checks (`checkTestSteps`): the one refusal
 * message, and parity with the plan audit's pre-scan, which grades what
 * got through with the same checks.
 */
import { describe, expect, it } from 'vitest'
import { scanPlannerPlan } from '@server/application/agents/auditor/stages/planner.preScan.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'
import { checkTestSteps, planNotSavedMessage, refusalBudget, type PlanCheckContext } from '../outputChecks.js'

const visible = (target: string) => ({ kind: 'visible', target, value: true })
const test = (name: string, expect: unknown[][], extra: Record<string, unknown> = {}) =>
  ({ name, file: `tests/${name}.spec.ts`, steps: expect.map((e, i) => ({ perform: `step ${i + 1}`, expect: e })), ...extra })

describe('the plan checks', () => {
  it('writes every refusal the same way, each with its own next step', () => {
    expect(planNotSavedMessage({ fix: 'Fix the number checks below', items: ['- a'] }))
      .toBe('The plan was not saved. Fix the number checks below, then call done again:\n- a')
    expect(planNotSavedMessage({ why: '`plan` has no `suites` list', fix: 'Send it again' }))
      .toBe('The plan was not saved: `plan` has no `suites` list. Send it again, then call done again.')
    expect(planNotSavedMessage({ fix: 'Fix the tests below', note: 'Leave `expect` empty', items: ['- b'] }))
      .toBe('The plan was not saved. Fix the tests below, then call done again. Leave `expect` empty:\n- b')
  })

  it('spends two refusals and then none', () => {
    const budget = refusalBudget()
    expect([budget.spend(), budget.spend(), budget.spend()]).toEqual([true, true, false])
    expect(budget.used).toBe(2)
  })

  it('finds what the plan audit finds, for the same plan and context', () => {
    const plan = {
      suites: [
        { name: 'A', tests: [
          test('Sign in as Admin', [[]], { type: 'fixture', role: 'Admin' }),
          test('Valid', [[visible('the result')]], { role: 'admin' }),
          test('Weak', [[visible('the page body')]]),
          test('Twin', [[]]),
        ] },
        { name: 'B', tests: [
          test('Twin', [[visible('the list')], []]),
          test('Editor page', [[visible('the editor')]], { role: 'Editor' }),
        ] },
      ],
    } as unknown as PlaywrightPlan
    const step = { availableRoles: ['Admin', 'Editor'], savedSignInRoles: [] }
    const context: PlanCheckContext = { step, savedProviders: [], keptSavedTests: [], planPrerequisiteTests: true, pickedTestDataSetIds: new Set() }
    const done = checkTestSteps(plan, context).findings
    const audit = scanPlannerPlan({ plan, context: { availableRoles: step.availableRoles, existingFixtureRoles: [] } })

    const byCheck = (check: string) => done.filter(f => f.check === check).map(f => `${f.suite}/${f.testName}`)
    const names = (list: Array<{ suite: string; testName: string }>) => list.map(o => `${o.suite}/${o.testName}`)
    expect(names(audit.testWithNoExpects.offenders)).toEqual(byCheck('noChecks'))
    expect(names(audit.outcomeStepMissingExpect.offenders)).toEqual(byCheck('lastStepNoCheck'))
    expect(names(audit.weakExpect.locations)).toEqual(byCheck('weakCheck'))
    expect(names(audit.missingFixtureForRole.offenders)).toEqual(byCheck('roleWithoutSignIn'))
    expect(audit.duplicateTestNames.duplicates).toEqual([{ name: 'Twin', suites: ['A', 'B'] }])
    // And what each found, so parity isn't two empty lists.
    expect(byCheck('noChecks')).toEqual(['A/Twin'])
    expect(byCheck('lastStepNoCheck')).toEqual(['B/Twin'])
    expect(byCheck('weakCheck')).toEqual(['A/Weak'])
    expect(byCheck('roleWithoutSignIn')).toEqual(['B/Editor page'])
  })

  it.each([
    { kind: 'freeform', text: 'page loads successfully' },
    { kind: 'freeform', text: 'The PIM page loads' },
    { kind: 'freeform', text: 'The page has loaded' },
    { kind: 'freeform', text: 'no error appears' },
    { kind: 'freeform', text: 'no errors appear' },
    visible('main content'),
    visible('#app'),
    { kind: 'freeform', text: 'main content is visible' },
    { kind: 'freeform', text: 'the #app element is visible' },
    { kind: 'freeform', text: 'the `#app` element is visible' },
  ])('finds %j as the plan audit does', (check) => {
    const plan = { suites: [{ name: 'A', tests: [test('Opens PIM', [[check]]), test('Real', [[visible('the employee table')]])] }] } as unknown as PlaywrightPlan
    const context: PlanCheckContext = { step: {}, savedProviders: [], keptSavedTests: [], planPrerequisiteTests: true, pickedTestDataSetIds: new Set() }
    const done = checkTestSteps(plan, context).findings.filter(f => f.check === 'weakCheck').map(f => f.testName)
    const audit = scanPlannerPlan({ plan, context: {} }).weakExpect.locations.map(l => l.testName)
    expect(done).toEqual(['Opens PIM'])
    expect(audit).toEqual(done)
  })
})
