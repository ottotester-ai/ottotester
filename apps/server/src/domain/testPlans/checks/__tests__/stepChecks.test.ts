/**
 * The shared step checks on a plan's tests (`findStepProblems`), which the
 * planner's `done` and the plan audit both run.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { STEPS_FINISH_CHECK } from '@server/domain/candidateTests/candidateTestSteps.js'
import type { PlaywrightPlan, PlaywrightPlanTest } from '../../types.js'
import { findStepProblems, findWeakRequestChecks, isRequestedCheck, stopsPlanner, STEP_CHECKS } from '../stepChecks.js'

const visible = (target: string) => ({ kind: 'visible' as const, target, value: true })
const said = (text: string) => ({ kind: 'freeform' as const, text })
const test = (name: string, steps: PlaywrightPlanTest['steps'], extra: Partial<PlaywrightPlanTest> = {}): PlaywrightPlanTest =>
  ({ name, file: `tests/${name}.spec.ts`, steps, ...extra }) as PlaywrightPlanTest
const planOf = (...tests: PlaywrightPlanTest[]): PlaywrightPlan => ({ suites: [{ name: 'S', tests }] }) as PlaywrightPlan
const checks = (plan: PlaywrightPlan, context = {}) => findStepProblems(plan, context).map(f => `${f.testIndex}:${f.check}`)

describe('the step checks', () => {
  it('counts "The steps finish without an error" as no check', () => {
    const plan = planOf(
      test('only-finish', [{ perform: 'Save', expect: [said(STEPS_FINISH_CHECK)] }]),
      test('finish-last', [{ perform: 'Open', expect: [visible('the form')] }, { perform: 'Save', expect: [said(STEPS_FINISH_CHECK)] }]),
      test('real', [{ perform: 'Save', expect: [visible('the saved notice')] }]),
    )
    expect(checks(plan)).toEqual(['0:noChecks', '1:lastStepNoCheck'])
  })

  it('exempts a sign-in step, including one the save would infer without `type`', () => {
    const plan = planOf(
      test('Sign in as Admin', [{ perform: 'Sign in', expect: [] }], { type: 'fixture', role: 'Admin' }),
      test('Log in as Admin', [{ perform: 'Sign in', expect: [] }], { role: 'Admin' }),
    )
    expect(checks(plan, { availableRoles: ['Admin'] })).toEqual([])
  })

  it('finds a weak check on each step it is on', () => {
    const plan = planOf(test('t', [{ perform: 'Open', expect: [visible('the page body')] }, { perform: 'Save', expect: [said('The page loads')] }]))
    expect(findStepProblems(plan).map(f => [f.check, f.stepIndex])).toEqual([['weakCheck', 0], ['weakCheck', 1]])
  })

  describe('wording that only says the page loaded, or names its shell', () => {
    const weakAt = (check: ReturnType<typeof visible> | ReturnType<typeof said>) =>
      findStepProblems(planOf(test('t', [{ perform: 'Open', expect: [check] }]))).map(f => f.check)

    it.each([
      'page loads successfully',
      'The PIM page loads',
      'The page has loaded',
      'no error appears',
      'no errors appear',
      'main content is visible',
      'the app loads',
      'the #app element is visible',
      'the `#root` element is shown',
      'the main element is visible',
      'the #__next element is visible',
    ])('flags "%s"', (words) => {
      expect(weakAt(said(words))).toEqual(['weakCheck'])
    })

    it.each(['main content', 'app', '#app', '#root', '#__next', 'main'])('flags a typed visible check on %j', (target) => {
      expect(weakAt(visible(target))).toEqual(['weakCheck'])
    })

    it.each([
      "the app's settings panel is visible",
      'the main content table lists 3 rows',
      'the page loads and shows the employee table',
      'the #app element shows the saved name',
      'a heading is visible',
    ])('leaves "%s" alone', (words) => {
      expect(weakAt(said(words))).toEqual([])
    })

    it("leaves a typed check on the app's settings panel alone", () => {
      expect(weakAt(visible("the app's settings panel"))).toEqual([])
    })
  })

  describe('a role with no sign-in step', () => {
    const roleTest = (role: string) => test('t', [{ perform: 'Open', expect: [visible('the dashboard')] }], { role })

    it('is found when nothing signs in as it', () => {
      expect(checks(planOf(roleTest('Admin')), { availableRoles: ['Admin'] })).toEqual(['0:roleWithoutSignIn'])
    })

    it('is covered by a saved sign-in step under other capitals and spacing', () => {
      expect(checks(planOf(roleTest('admin')), { availableRoles: ['Admin'], savedSignInRoles: [' Admin '] })).toEqual([])
    })

    it('is covered by a sign-in step in the plan, a sent `type: "fixture"` or one the save infers', () => {
      const inferred = test('Log in as Admin', [{ perform: 'Sign in', expect: [] }], { role: 'Admin' })
      expect(checks(planOf(inferred, roleTest('Admin')), { availableRoles: ['Admin'] })).toEqual([])
    })

    it('is not covered by a setup step for a state that runs as the role', () => {
      const setup = test('Make a draft', [{ perform: 'Make', expect: [visible('the draft')] }], { type: 'fixture', role: 'Admin', stateId: 'draft:made' } as never)
      expect(checks(planOf(setup, roleTest('Admin')), { availableRoles: ['Admin'] })).toEqual(['1:roleWithoutSignIn'])
    })

    it('reads a signed-out word as no role', () => {
      expect(checks(planOf(roleTest('guest')), { availableRoles: ['Admin'] })).toEqual([])
    })
  })

  it('names each of two same-named tests by its place, so only the failing one is found', () => {
    const plan = planOf(
      test('twin', [{ perform: 'Open', expect: [visible('the list')] }]),
      test('twin', [{ perform: 'Open', expect: [] }]),
    )
    expect(findStepProblems(plan).map(f => [f.testIndex, f.check])).toEqual([[0, 'duplicateName'], [1, 'noChecks'], [1, 'duplicateName']])
  })

  it('stops the planner for a stop check, but not for an inherited one or a recorded one', () => {
    const plan = planOf(
      test('kept', [{ perform: 'Open', expect: [visible('the page body')] }], { role: 'Admin' }),
      test('kept', [{ perform: 'Open', expect: [visible('the list')] }]),
    )
    const context = { availableRoles: ['Admin'], isKept: (at: { testIndex: number }) => at.testIndex === 0 }
    const stopping = findStepProblems(plan, context).filter(f => stopsPlanner(f, context)).map(f => `${f.testIndex}:${f.check}`)
    // The inherited weak check is only counted; the role was the
    // planner's, and a repeated name is recorded.
    expect(stopping).toEqual(['0:roleWithoutSignIn'])
    expect(STEP_CHECKS.duplicateName.decision).toBe('record')
    expect(STEP_CHECKS.splitIdentity.decision).toBe('record')
  })

  it('imports nothing from application/ or infrastructure/', () => {
    const dir = fileURLToPath(new URL('..', import.meta.url))
    for (const file of readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      const source = readFileSync(`${dir}/${file}`, 'utf8')
      const imports = [...source.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
      expect(imports.filter(i => /\/(application|infrastructure)\//.test(i)), file).toEqual([])
    }
  })
})

describe('weak checks typed in a run\'s request', () => {
  // The issue's table: each sentence, and whether it is a typed weak check.
  it.each([
    ['Expect: the page body is visible', ['the page body is visible']],
    ['- Check that the PIM page loads.', ['the PIM page loads']],
    ['Expect: visible the page body.', ['visible the page body']],
    ['2. Verify: no errors appear', ['no errors appear']],
    ['Assert that the page loads; Confirm: visible body', ['the page loads', 'visible body']],
    ['Ensure that the page renders correctly', ['the page renders correctly']],
    ['The page loads.', []],
    ['Check that the order total shows $5', []],
    ['Expect: the page body is not visible', []],
    ['Expect: the page title is visible', []],
    ['Verify that the page loads and shows the employee list', []],
  ])('reads %j', (sentence, found) => {
    expect(findWeakRequestChecks([sentence])).toEqual(found)
  })

  it('reads the Agent Prompt and the other instructions, once per check, and skips an empty field', () => {
    const prompt = 'Write a test that adds an employee in PIM.\nExpect: the page body is visible'
    expect(findWeakRequestChecks([prompt, undefined, 'Check: The page body is visible.'])).toEqual(['the page body is visible'])
  })

  it('treats a plan\'s weak check with the same words as the person\'s: recorded, not stopped', () => {
    const plan = planOf(test('t', [
      { perform: 'Open PIM', expect: [visible('the page body')] },
      { perform: 'Save', expect: [said('The page loads')] },
    ]))
    const context = { requestedWeakChecks: findWeakRequestChecks(['Expect: visible the page body']) }
    const findings = findStepProblems(plan, context)
    // Both are still found, so the audit counts them.
    expect(findings.map(f => [f.check, f.stepIndex])).toEqual([['weakCheck', 0], ['weakCheck', 1]])
    // Only the one the person typed is kept; the planner's own goes back.
    expect(findings.filter(f => stopsPlanner(f, context)).map(f => f.stepIndex)).toEqual([1])
    // With no typed checks (the template allows replacing them), both go back.
    expect(findings.filter(f => stopsPlanner(f, {})).map(f => f.stepIndex)).toEqual([0, 1])
  })

  it('matches words ignoring capitals, spacing, a leading "the" and a final period, never a near match', () => {
    const context = { requestedWeakChecks: ['The  page body is visible.'] }
    expect(isRequestedCheck('page body is visible', context)).toBe(true)
    expect(isRequestedCheck('body is visible', context)).toBe(false)
    expect(isRequestedCheck(undefined, context)).toBe(false)
  })

  it('is exempt only for a weak check', () => {
    expect(Object.entries(STEP_CHECKS).filter(([, c]) => c.requestedExempt).map(([id]) => id)).toEqual(['weakCheck'])
  })
})
