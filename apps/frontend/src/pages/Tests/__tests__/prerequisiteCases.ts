/**
 * One variant's tests with prerequisite links, shared by the tests of the
 * links function, the tests list and the test page, so all three check the
 * same chain. Every test signs in as Admin, as on a real variant:
 *
 *   "Create an employee" sets up an employee.
 *   "Make the employee active" needs it, and sets up an active employee.
 *   "Terminate an employee" and "Apply for leave" need an active employee.
 *   "Search the employee list" needs only its sign-in step.
 */
import type { PlanTestCase } from '@/types'

function tc(over: Partial<PlanTestCase> & Pick<PlanTestCase, 'id' | 'name'>): PlanTestCase {
  return {
    description: '', categories: [], intent: 'happy-path', priority: 'P1', status: 'scripted', mcpSteps: [],
    ...over,
  } as PlanTestCase
}

export const SIGN_IN = tc({ id: 'si', name: 'Sign in as Admin', type: 'fixture', role: 'admin' })
export const CREATE = tc({
  id: 'c', name: 'Create an employee', stateId: 'employee:exists', stateInWords: 'an employee', dependencies: ['si'],
})
export const ACTIVE = tc({
  id: 'a', name: 'Make the employee active', stateId: 'employee:active', stateInWords: 'an active employee',
  dependencies: ['si', 'c'],
})
export const TERMINATE = tc({ id: 't', name: 'Terminate an employee', dependencies: ['si', 'a'] })
export const LEAVE = tc({ id: 'l', name: 'Apply for leave', priority: 'P2', dependencies: ['si', 'a'] })
export const SEARCH = tc({ id: 's', name: 'Search the employee list', priority: 'P2', dependencies: ['si'] })

export const PREREQUISITE_CASES: PlanTestCase[] = [SIGN_IN, CREATE, ACTIVE, TERMINATE, LEAVE, SEARCH]
