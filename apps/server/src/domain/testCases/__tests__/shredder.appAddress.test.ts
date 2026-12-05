/**
 * The planner's plan steps are saved with the app's address as a path
 * ("Navigate to /login"), through the one builder every new test goes
 * through (`createShreddedTestCase`), so the run supplies the address
 * (criterion 5). Run through the real builder: the rest of the saved shape
 * must come out as complete as before.
 */
import { describe, it, expect } from 'vitest'
import { createShreddedTestCase, shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

const VARIANT = 'https://site/basic/'
const DEPLOYED = 'https://dev.site/basic/'

const plan: PlaywrightPlan = {
  overview: '',
  suites: [{
    name: 'Employees',
    tests: [{
      name: 'Add an employee',
      file: 'tests/add-an-employee.spec.ts',
      description: 'Catches a save that drops the name.',
      steps: [
        { perform: 'Navigate to https://dev.site/basic/employees/new.', expect: ['the URL is https://site/basic/employees/new'] },
        { perform: 'Click Save', expect: [] },
      ],
      cleanupSteps: [{ perform: 'Open https://site/basic/employees and delete the employee', expect: [] }],
    } as never],
  }],
}

describe('saving plan steps', () => {
  it('saves the variant and the run address as the same path, in steps and cleanup steps', () => {
    const [tc] = shredPlan(plan, [], [VARIANT, DEPLOYED]).testCases
    expect(tc.mcpSteps[0].perform).toBe('Navigate to /employees/new.')
    expect(tc.mcpSteps[0].expect[0]).toMatchObject({ kind: 'freeform', text: 'the URL is /employees/new' })
    expect(tc.cleanupSteps?.[0].perform).toBe('Open /employees and delete the employee')
  })

  it('keeps the rest of the shape complete', () => {
    const [tc] = shredPlan(plan, [], [VARIANT, DEPLOYED]).testCases
    expect(tc.file).toBe('tests/add-an-employee.spec.ts')
    expect(tc.workflow).toBe('Employees')
    expect(tc.categories.length).toBeGreaterThan(0)
    expect(tc.status).toBe('planned')
  })

  it('saves steps as written when no address is given', () => {
    const tc = createShreddedTestCase({ name: 'x', suite: 's', steps: [{ perform: 'Navigate to https://site/basic/a', expect: [] }] as never })
    expect(tc.mcpSteps[0].perform).toBe('Navigate to https://site/basic/a')
  })
})
