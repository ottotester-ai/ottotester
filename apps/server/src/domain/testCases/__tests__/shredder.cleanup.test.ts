/**
 * shredPlan and the one builder carry a test's cleanup: the steps that
 * remove what it creates, shaped like its own steps, or the reason the
 * app gives no way to delete it. Never on a sign-in step. A test with a
 * Provides label keeps it whether or not another test requires the label:
 * the run decides when it runs (`testPlansCleanup`).
 */
import { describe, it, expect } from 'vitest'
import { shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

const planOf = (test: Record<string, unknown>): PlaywrightPlan => ({
  suites: [{ name: 'Employees', tests: [{ name: 'Add a new employee', file: 'tests/a.spec.ts', steps: [{ perform: 'Save', expect: [] }], ...test } as never] }],
})
const remove = [
  { perform: 'Find the employee by name', expect: ['The employee is listed'], observedLocators: [{ kind: 'role', selector: 'row' }] },
  { perform: 'Delete it', expect: [] },
]

describe('shredPlan — cleanup', () => {
  it('shapes the cleanup steps as the test\'s own steps are', () => {
    const [tc] = shredPlan(planOf({ cleanupSteps: remove })).testCases
    expect(tc!.cleanupSteps).toHaveLength(2)
    expect(tc!.cleanupSteps![0]).toMatchObject({
      perform: 'Find the employee by name',
      expect: [{ kind: 'freeform', text: 'The employee is listed' }],
      observedLocators: [{ kind: 'role', selector: 'row' }],
    })
    expect(tc!.cleanupSteps![0]!.schemaVersion).toBe(tc!.mcpSteps[0]!.schemaVersion)
    expect(tc!.noCleanupReason).toBeUndefined()
  })

  it('keeps the reason there is no way to delete, and then no steps', () => {
    const [tc] = shredPlan(planOf({ cleanupSteps: remove, noCleanupReason: '  Employees can only be archived.  ' })).testCases
    expect(tc!.noCleanupReason).toBe('Employees can only be archived.')
    expect(tc!.cleanupSteps).toBeUndefined()
  })

  it('plans nothing for a test that creates nothing', () => {
    const [tc] = shredPlan(planOf({ cleanupSteps: [], noCleanupReason: ' ' })).testCases
    expect(tc!.cleanupSteps).toBeUndefined()
    expect(tc!.noCleanupReason).toBeUndefined()
  })

  it('drops a cleanup on a sign-in step', () => {
    expect(shredPlan(planOf({ type: 'fixture', role: 'Admin', cleanupSteps: remove })).testCases[0]!.cleanupSteps).toBeUndefined()
  })

  it('keeps a cleanup on a test with a Provides label nothing in the plan requires', () => {
    expect(shredPlan(planOf({ stateId: 'employee:created', cleanupSteps: remove })).testCases[0]!.cleanupSteps).toHaveLength(2)
  })

  it('keeps it when another test in the plan requires the label', () => {
    const plan: PlaywrightPlan = {
      suites: [{
        name: 'Employees',
        tests: [
          { name: 'Create an employee', file: 'tests/c.spec.ts', steps: [{ perform: 'Save', expect: [] }], stateId: 'employee:exists', cleanupSteps: remove } as never,
          { name: 'Update an employee', file: 'tests/u.spec.ts', steps: [{ perform: 'Save', expect: [] }], stateRequires: ['employee:exists'], cleanupSteps: remove } as never,
        ],
      }],
    }
    const [create, update] = shredPlan(plan).testCases
    // The run removes its data once the pass's tests are done.
    expect(create!.cleanupSteps).toHaveLength(2)
    // The test that requires it cleans up its own data as before.
    expect(update!.cleanupSteps).toHaveLength(2)
  })
})
