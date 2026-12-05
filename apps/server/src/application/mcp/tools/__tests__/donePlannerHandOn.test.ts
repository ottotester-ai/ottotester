/**
 * The planner `done` check for values handed on between tests (ADR 0041):
 * the `from` and field-combination kinds of `planLinkIssues`, and the lines
 * `planLinkProblems` writes for them. Saved prerequisite tests count, with
 * the field descriptors the planner reads for them.
 */
import { describe, it, expect } from 'vitest'
import { planLinkIssues, type SavedProvider } from '@server/domain/testPlans/checks/linkChecks.js'
import { planLinkProblems } from '@server/application/scriptProcessing/outputChecks.js'

type Field = { key: string; source: string; kind?: string; from?: { stateId: string; key: string } }
type T = { name: string; stateId?: string; stateRequires?: string[]; plannedDataFields?: Field[] }
const plan = (...tests: T[]) => ({ overview: 'o', suites: [{ name: 's', tests }] })
const issues = (p: unknown, saved: SavedProvider[] = []) => planLinkIssues(p, saved, [], true)

const create: T = {
  name: 'Create an employee', stateId: 'employee:exists',
  plannedDataFields: [
    { key: 'employeeFirstName', source: 'fill' },
    { key: 'employeeId', source: 'handOn' },
    { key: 'photo', source: 'fill', kind: 'file' },
  ],
}
const from = (key: string, stateId = 'employee:exists', as = key): Field => ({ key: as, source: 'fill', from: { stateId, key } })

describe('a from in the plan', () => {
  it('accepts a typed-in and a handed-on key of the label the test requires', () => {
    expect(issues(plan(create, {
      name: 'Terminate an employee', stateRequires: ['employee:exists'],
      plannedDataFields: [from('employeeFirstName'), from('employeeId')],
    }))).toEqual([])
  })

  it('accepts a label further up the chain', () => {
    expect(issues(plan(
      create,
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] },
      { name: 'Terminate an employee', stateRequires: ['employee:active'], plannedDataFields: [from('employeeFirstName')] },
    ))).toEqual([])
  })

  it('refuses a label outside the test\'s chain, naming the test, the label and the key', () => {
    const p = plan(create, { name: 'Terminate an employee', plannedDataFields: [from('employeeFirstName')] })
    expect(issues(p)).toEqual([{ kind: 'from-outside-chain', testName: 'Terminate an employee', key: 'employeeFirstName', label: 'employee:exists' }])
    expect(planLinkProblems(p, [], [], true)).toContain(
      '- "Terminate an employee": the field employeeFirstName takes its value from "employee:exists", which isn\'t in this test\'s chain. Name a label this test requires, or one further up, or require "employee:exists".')
  })

  it('refuses a key the providing test doesn\'t declare', () => {
    const p = plan(create, { name: 'Terminate an employee', stateRequires: ['employee:exists'], plannedDataFields: [from('employeeBadge')] })
    expect(planLinkProblems(p, [], [], true)).toContain(
      '- "Terminate an employee": the field employeeBadge takes employeeBadge from "Create an employee" (employee:exists), which declares no field employeeBadge. Name one of its fields, or add employeeBadge to it.')
  })

  it('refuses a field that takes its own value from another test, so the first one is named', () => {
    const p = plan(
      create,
      { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'], plannedDataFields: [from('employeeFirstName')] },
      { name: 'Terminate an employee', stateRequires: ['employee:active'], plannedDataFields: [from('employeeFirstName', 'employee:active')] },
    )
    expect(issues(p)).toEqual([expect.objectContaining({ kind: 'from-chained', testName: 'Terminate an employee', providerName: 'Make the employee active' })])
    expect(planLinkProblems(p, [], [], true)).toContain('Name the label of the test that first types it in or hands it on.')
  })

  it('refuses a from pointing at a file field', () => {
    expect(issues(plan(create, { name: 'Terminate an employee', stateRequires: ['employee:exists'], plannedDataFields: [from('photo')] })))
      .toEqual([expect.objectContaining({ kind: 'from-file-field', key: 'photo', fromKey: 'photo' })])
  })
})

describe('a from naming a saved prerequisite test', () => {
  const saved = (fields: SavedProvider['fields']): SavedProvider => ({ name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [], fields })
  const terminate = (key: string) => plan({ name: 'Terminate an employee', stateRequires: ['employee:exists'], plannedDataFields: [from(key)] })

  it('accepts a key the saved test declares', () => {
    expect(issues(terminate('employeeId'), [saved([{ key: 'employeeId', source: 'handOn', kind: 'text', hasFrom: false }])])).toEqual([])
  })

  it('refuses a key it doesn\'t declare, and a field of its that has a from of its own', () => {
    expect(issues(terminate('employeeId'), [saved([])])).toEqual([expect.objectContaining({ kind: 'from-unknown-key', providerName: 'Create an employee' })])
    expect(issues(terminate('employeeId'), [saved([{ key: 'employeeId', source: 'fill', kind: 'text', hasFrom: true }])]))
      .toEqual([expect.objectContaining({ kind: 'from-chained', providerName: 'Create an employee' })])
  })
})

describe('field combinations', () => {
  it('refuses a field with a from that is also handOn', () => {
    const p = plan(create, {
      name: 'Terminate an employee', stateRequires: ['employee:exists'],
      plannedDataFields: [{ key: 'employeeId', source: 'handOn', from: { stateId: 'employee:exists', key: 'employeeId' } }],
    })
    expect(planLinkProblems(p, [], [], true)).toContain(
      '- "Terminate an employee": the field employeeId has a `from` and is `handOn`. A field either takes its value from a prerequisite test or hands one on, not both.')
  })

  it('refuses a handOn or from field that is a file', () => {
    const p = plan({ name: 'Create an employee', stateId: 'employee:exists', plannedDataFields: [{ key: 'contract', source: 'handOn', kind: 'file' }] })
    expect(issues(p)).toEqual([{ kind: 'hand-on-file', testName: 'Create an employee', key: 'contract' }])
    expect(planLinkProblems(p, [], [], true)).toContain('- "Create an employee": the field contract is a file field. Only text values can be handed on')
  })
})

describe('with prerequisite tests turned off', () => {
  it('names a test with a from or a handOn field', () => {
    expect(planLinkIssues(plan(
      { name: 'Create an employee', plannedDataFields: [{ key: 'employeeId', source: 'handOn' }] },
      { name: 'Terminate an employee', plannedDataFields: [from('employeeId')] },
      { name: 'Search employees', plannedDataFields: [{ key: 'query', source: 'fill' }] },
    ), [], [], false)).toEqual([
      { kind: 'prerequisites-off', testName: 'Create an employee' },
      { kind: 'prerequisites-off', testName: 'Terminate an employee' },
    ])
  })
})

describe('a handOn field', () => {
  it('needs a Provides label on its test to be handed on under', () => {
    const p = plan({ name: 'Create an employee', plannedDataFields: [{ key: 'employeeId', source: 'handOn' }] })
    expect(issues(p)).toEqual([{ kind: 'hand-on-without-label', testName: 'Create an employee', key: 'employeeId' }])
    expect(planLinkProblems(p, [], [], true)).toContain(
      '- "Create an employee": the field employeeId is `handOn`, but this test provides no label to hand it on under. Give the test a Provides label (`stateId`), or take `handOn` off the field.')
    expect(issues(plan(create))).toEqual([])
  })
})

describe('a saved test the plan sends again', () => {
  const savedCreate: SavedProvider = {
    name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [],
    fields: [{ key: 'employeeFirstName', source: 'fill', kind: 'text', hasFrom: false }],
  }

  it('is checked by the fields it keeps once saved, not the ones sent', () => {
    // Saved with a from outside its chain; sent again with a clean field.
    const kept = [{
      name: 'Terminate an employee', requires: [],
      fields: [{ key: 'employeeFirstName', source: 'fill' as const, kind: 'text' as const, hasFrom: true, from: { stateId: 'employee:exists', key: 'employeeFirstName' } }],
    }]
    const sent = plan({ name: 'Terminate an employee', plannedDataFields: [{ key: 'reason', source: 'fill' }] })
    expect(planLinkIssues(sent, [savedCreate], kept, true)).toEqual([
      { kind: 'from-outside-chain', testName: 'Terminate an employee', key: 'employeeFirstName', label: 'employee:exists' },
    ])
  })

  it('is not refused for a from it sends that the save would drop', () => {
    const kept = [{ name: 'Terminate an employee', requires: ['employee:exists'], fields: [] }]
    const sent = plan({ name: 'Terminate an employee', plannedDataFields: [from('employeeBadge')] })
    expect(planLinkIssues(sent, [savedCreate], kept, true)).toEqual([])
  })
})
