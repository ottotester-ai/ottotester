/**
 * Two rules the planner's save step uses for prerequisite tests (ADR 0041):
 * providers are saved before the tests that need them, and semantic dedup
 * never drops a test with a Provides label.
 */
import { describe, it, expect } from 'vitest'
import { providersFirst, skipsSemanticDedup } from '@server/application/agents/planner.js'

describe('providersFirst', () => {
  it('saves every provider before the tests that require it, chains in order, the rest after in plan order', () => {
    const cases = [
      { name: 'Terminate an employee', stateRequires: ['employee:active'] },
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
      { name: 'Search the directory' },
      { name: 'Create an employee', stateId: 'employee:exists' },
    ]
    expect(providersFirst(cases).map(c => c.name)).toEqual([
      'Create an employee', 'Make the employee active', 'Terminate an employee', 'Search the directory',
    ])
  })

  it('keeps providers in plan order for a loop instead of throwing', () => {
    const cases = [
      { name: 'A', stateId: 'x:a', stateRequires: ['x:b'] },
      { name: 'B', stateId: 'x:b', stateRequires: ['x:a'] },
    ]
    expect(providersFirst(cases).map(c => c.name)).toEqual(['A', 'B'])
  })
})

describe('skipsSemanticDedup', () => {
  it('leaves setup steps and tests with a Provides label alone, and checks every other test', () => {
    expect(skipsSemanticDedup({ type: 'fixture' })).toBe(true)
    expect(skipsSemanticDedup({ type: 'test', stateId: 'employee:exists' })).toBe(true)
    expect(skipsSemanticDedup({ type: 'test' })).toBe(false)
  })
})
