/**
 * shredPlan carries a test's own copies of a chain (ADR 0041) to the
 * shredded row: well-formed requests only, two for one label as one, and
 * only on a normal test without a Provides label. Which labels it may copy
 * is the save's to decide (`requiredOwnCopies`), once it knows what the test
 * links to, so a saved test sent again keeps its copies here.
 */
import { describe, it, expect } from 'vitest'
import { shredPlan } from '@server/domain/testCases/dispatcher.js'
import type { PlaywrightPlan } from '@server/domain/testPlans/types.js'

const planOf = (test: Record<string, unknown>): PlaywrightPlan => ({
  suites: [{ name: 'Employees', tests: [{ name: 'Terminate an employee', file: 'tests/t.spec.ts', steps: [{ perform: 'Terminate', expect: [] }], ...test } as never] }],
})

describe('shredPlan — own copies', () => {
  it('keeps well-formed requests and their details, two for one label as one', () => {
    const [tc] = shredPlan(planOf({
      stateRequires: ['employee:active'],
      ownCopies: [
        { stateId: ' employee:active ', details: [{ stateId: 'employee:exists', key: ' city ', value: 'Houston' }] },
        { stateId: 'employee:active', details: [{ stateId: 'employee:exists', key: 'birthDate', value: '1970-05-01' }, { key: 'x' }] },
        { details: [] },
        'not a request',
      ],
    })).testCases
    expect(tc!.ownCopies).toEqual([{
      stateId: 'employee:active',
      details: [
        { stateId: 'employee:exists', key: 'city', value: 'Houston' },
        { stateId: 'employee:exists', key: 'birthDate', value: '1970-05-01' },
      ],
    }])
  })

  it('keeps a copy of a label the plan didn\'t send in Requires, for a saved test sent again', () => {
    expect(shredPlan(planOf({ ownCopies: [{ stateId: 'employee:active' }] })).testCases[0]!.ownCopies)
      .toEqual([{ stateId: 'employee:active' }])
  })

  it('leaves own copies off a test with a Provides label, a sign-in step, and a test that asks for none', () => {
    const copies = [{ stateId: 'employee:exists' }]
    expect(shredPlan(planOf({ stateId: 'employee:active', ownCopies: copies })).testCases[0]!.ownCopies).toBeUndefined()
    expect(shredPlan(planOf({ type: 'fixture', role: 'admin', ownCopies: copies })).testCases[0]!.ownCopies).toBeUndefined()
    expect(shredPlan(planOf({ ownCopies: [] })).testCases[0]!.ownCopies).toBeUndefined()
    expect(shredPlan(planOf({})).testCases[0]!.ownCopies).toBeUndefined()
  })
})
