/**
 * Own copies of a chain in the run groups (ADR 0041). A test that asks for
 * its own copy of a Requires gets the chain's groups again, for it alone,
 * and runs only in a group of its own that depends on them. Labels it
 * requires but doesn't copy still come from the shared groups.
 */
import { describe, it, expect } from 'vitest'
import { buildRunGroups, copiedLabels, ownCopyChain } from '../stateFixtureGraph.js'

const create = { _id: 'create', name: 'Create an employee', file: 'tests/create.spec.ts', stateId: 'employee:exists', dependencies: ['sign-in'] }
const activate = { _id: 'activate', name: 'Make the employee active', file: 'tests/activate.spec.ts', stateId: 'employee:active', dependencies: ['sign-in', 'create'] }
const leave = { _id: 'leave', name: 'Request leave', file: 'tests/leave.spec.ts', stateId: 'leave:pending', dependencies: ['create'] }
const update = { _id: 'update', name: 'Update an employee', file: 'tests/update.spec.ts', dependencies: ['activate'] }
const terminate = (ownCopies: Array<{ stateId: string }>, dependencies = ['activate']) =>
  ({ _id: 'terminate', name: 'Terminate an employee', file: 'tests/terminate.spec.ts', dependencies, ownCopies })

const byName = (groups: ReturnType<typeof buildRunGroups>['groups']) => new Map(groups.map(g => [g.name, g]))

describe('buildRunGroups with own copies', () => {
  it('runs the copied chain again for the test that asked, after the shared groups, in chain order', () => {
    const { groups, problem } = buildRunGroups([create, activate, update, terminate([{ stateId: 'employee:active' }])])
    expect(problem).toBeUndefined()
    const copy = { copy: 'terminate', copyFor: 'Terminate an employee' }
    expect(groups).toEqual([
      { name: 'Provides employee:exists', files: ['tests/create.spec.ts'], dependsOn: [], stateId: 'employee:exists', requires: [], signIns: [], testCaseIds: ['create'] },
      { name: 'Provides employee:active', files: ['tests/activate.spec.ts'], dependsOn: ['Provides employee:exists'], stateId: 'employee:active', requires: ['employee:exists'], signIns: [], testCaseIds: ['activate'] },
      { name: 'Requires employee:active', files: ['tests/update.spec.ts'], dependsOn: ['Provides employee:active'], requires: ['employee:active'], signIns: [], testCaseIds: ['update'] },
      {
        name: 'Provides employee:exists (copy for Terminate an employee)', files: ['tests/create.spec.ts'], dependsOn: [],
        stateId: 'employee:exists', requires: [], signIns: [], testCaseIds: ['create'], ...copy,
      },
      {
        name: 'Provides employee:active (copy for Terminate an employee)', files: ['tests/activate.spec.ts'],
        dependsOn: ['Provides employee:exists (copy for Terminate an employee)'], stateId: 'employee:active', requires: ['employee:exists'], signIns: [], testCaseIds: ['activate'], ...copy,
      },
      {
        name: 'Requires employee:active (copy for Terminate an employee)', files: ['tests/terminate.spec.ts'],
        dependsOn: ['Provides employee:active (copy for Terminate an employee)'], requires: ['employee:active'], signIns: [], testCaseIds: ['terminate'], ...copy,
      },
    ])
  })

  it('reads a label the test requires but doesn\'t copy from the shared group', () => {
    const { groups } = buildRunGroups([create, activate, leave, terminate([{ stateId: 'employee:active' }], ['activate', 'leave'])])
    const own = byName(groups).get('Requires employee:active, leave:pending (copy for Terminate an employee)')!
    expect(own.dependsOn).toEqual(['Provides employee:active (copy for Terminate an employee)', 'Provides leave:pending'])
    // The shared leave request isn't copied, and nor is anything only it needs.
    expect(byName(groups).has('Provides leave:pending (copy for Terminate an employee)')).toBe(false)
  })

  it('merges two copied chains into one, running a shared ancestor once', () => {
    const { groups } = buildRunGroups([create, activate, leave, terminate([{ stateId: 'employee:active' }, { stateId: 'leave:pending' }], ['activate', 'leave'])])
    const copyGroups = groups.filter(g => g.copy)
    expect(copyGroups.map(g => g.name)).toEqual([
      'Provides employee:exists (copy for Terminate an employee)',
      'Provides employee:active (copy for Terminate an employee)',
      'Provides leave:pending (copy for Terminate an employee)',
      'Requires employee:active, leave:pending (copy for Terminate an employee)',
    ])
  })

  it('ignores a copy of a label the test doesn\'t require, and one asked for by a test with a label', () => {
    const asker = terminate([{ stateId: 'leave:pending' }])
    const provider = { ...activate, ownCopies: [{ stateId: 'employee:exists' }] }
    const plain = buildRunGroups([create, activate, leave, terminate([])]).groups
    expect(buildRunGroups([create, activate, leave, asker]).groups).toEqual(plain)
    expect(buildRunGroups([create, provider, leave, terminate([])]).groups).toEqual(plain)
  })

  it('names a second test of the same name\'s copy by its id too, so project names stay unique', () => {
    const twin = { ...terminate([{ stateId: 'employee:active' }]), _id: 'twin', file: 'tests/twin.spec.ts' }
    const names = buildRunGroups([create, activate, terminate([{ stateId: 'employee:active' }]), twin]).groups.map(g => g.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain('Requires employee:active (copy for Terminate an employee, twin)')
  })
})

describe('the labels a copy runs', () => {
  const requires = new Map([['employee:exists', []], ['employee:active', ['employee:exists']], ['leave:pending', ['employee:exists']]])
  const requiresOf = (l: string) => requires.get(l)

  it('is the copied labels and everything they need, once each', () => {
    expect([...ownCopyChain(['employee:active', 'leave:pending'], requiresOf)].sort()).toEqual(['employee:active', 'employee:exists', 'leave:pending'])
  })

  it('leaves out a label nothing provides', () => {
    expect([...ownCopyChain(['order:paid'], requiresOf)]).toEqual([])
  })

  it('copies only labels the test requires, once each, in the order asked', () => {
    expect(copiedLabels([{ stateId: 'leave:pending' }, { stateId: 'order:paid' }, { stateId: 'leave:pending' }], ['employee:active', 'leave:pending']))
      .toEqual(['leave:pending'])
  })
})
