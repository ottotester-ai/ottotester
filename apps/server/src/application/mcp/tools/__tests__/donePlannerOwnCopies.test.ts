/**
 * The planner `done` check for own copies of a chain (ADR 0041): the
 * own-copy kinds of `planLinkIssues`, and the lines `planLinkProblems`
 * writes for them. A test asks for its own run of the chain behind a
 * Requires; the check holds the request to labels it requires, a test
 * with no Provides label, and details for fields the chain types in.
 */
import { describe, it, expect } from 'vitest'
import { planLinkIssues, type KeptSavedTest, type SavedProvider } from '@server/domain/testPlans/checks/linkChecks.js'
import { planLinkProblems } from '@server/application/scriptProcessing/outputChecks.js'

type Field = { key: string; source: string; kind?: string; from?: { stateId: string; key: string } }
type Copy = { stateId: string; details?: Array<{ stateId: string; key: string; value: string }> }
type T = { name: string; stateId?: string; stateRequires?: string[]; plannedDataFields?: Field[]; ownCopies?: Copy[] }
const plan = (...tests: T[]) => ({ overview: 'o', suites: [{ name: 's', tests }] })
const issues = (p: unknown, saved: SavedProvider[] = [], kept: KeptSavedTest[] = []) => planLinkIssues(p, saved, kept, true)
const message = (p: unknown) => planLinkProblems(p, [], [], true)

const create: T = {
  name: 'Create an employee', stateId: 'employee:exists',
  plannedDataFields: [
    { key: 'birthDate', source: 'fill' },
    { key: 'city', source: 'fill' },
    { key: 'employeeId', source: 'handOn' },
    { key: 'photo', source: 'fill', kind: 'file' },
    { key: 'greeting', source: 'assertion' },
  ],
}
const activate: T = { name: 'Make the employee active', stateId: 'employee:active', stateRequires: ['employee:exists'] }
const leave: T = { name: 'Request leave', stateId: 'leave:pending', stateRequires: ['employee:exists'] }
const detail = (key: string, value: string, stateId = 'employee:exists') => ({ stateId, key, value })

describe('asking for an own copy', () => {
  it('accepts a copy of a label the test requires, with details for fields the chain types in', () => {
    expect(issues(plan(create, activate, {
      name: 'Terminate an employee', stateRequires: ['employee:active'],
      ownCopies: [{ stateId: 'employee:active', details: [detail('birthDate', '1970-05-01'), detail('city', 'Houston')] }],
    }))).toEqual([])
  })

  it('refuses a label the test doesn\'t require, naming the test and the label', () => {
    const p = plan(create, { name: 'Terminate an employee', ownCopies: [{ stateId: 'employee:exists' }] })
    expect(issues(p)).toEqual([{ kind: 'own-copy-not-required', testName: 'Terminate an employee', label: 'employee:exists' }])
    expect(message(p)).toContain(
      '- "Terminate an employee" asks for its own copy of "employee:exists", which it doesn\'t require. Require "employee:exists", or take it out of `ownCopies`.')
  })

  it('refuses a test with a Provides label', () => {
    const p = plan(create, { ...activate, ownCopies: [{ stateId: 'employee:exists' }] })
    expect(issues(p)).toEqual([{ kind: 'own-copy-on-provider', testName: 'Make the employee active', label: 'employee:active' }])
    expect(message(p)).toContain('only a test without a Provides label can ask for its own copy')
  })

  it('refuses own copies when prerequisite tests are off', () => {
    const p = plan({ name: 'Terminate an employee', ownCopies: [{ stateId: 'employee:exists' }] })
    expect(planLinkIssues(p, [], [], false)).toEqual([{ kind: 'prerequisites-off', testName: 'Terminate an employee' }])
    expect(planLinkProblems(p, [], [], false)).toContain('any own copies (`ownCopies`)')
  })
})

describe('details for an own copy', () => {
  const terminate = (details: Copy['details'], extra: Partial<T> = {}): T => ({
    name: 'Terminate an employee', stateRequires: ['employee:active'],
    ownCopies: [{ stateId: 'employee:active', details }], ...extra,
  })

  it('refuses a key the chain doesn\'t declare, naming the test, the label and the key, never the value', () => {
    const p = plan(create, activate, terminate([detail('shoeSize', 'size-44-secret')]))
    expect(issues(p)).toEqual([{
      kind: 'own-copy-detail-unknown-key', testName: 'Terminate an employee', label: 'employee:exists', key: 'shoeSize', providerName: 'Create an employee',
    }])
    const text = message(p)!
    expect(text).toContain('- "Terminate an employee": a detail for its own copy sets shoeSize on "Create an employee" (employee:exists), which declares no field shoeSize.')
    expect(text).not.toContain('size-44-secret')
  })

  it('refuses a handed-on, a file, a from and a checked-only field, naming the key and not the value', () => {
    const withFrom: T = { ...activate, plannedDataFields: [{ key: 'nickname', source: 'fill', from: { stateId: 'employee:exists', key: 'city' } }] }
    const p = plan(create, withFrom, terminate([
      detail('employeeId', 'E-9'),
      detail('photo', 'p.png'),
      detail('nickname', 'Bo', 'employee:active'),
      detail('greeting', 'Hello'),
    ]))
    expect(issues(p).map(i => i.kind === 'own-copy-detail-not-typed' ? [i.key, i.why] : i.kind)).toEqual([
      ['employeeId', 'handOn'], ['photo', 'file'], ['nickname', 'from'], ['greeting', 'checked'],
    ])
    const text = message(p)!
    expect(text).toContain('sets employeeId on "Create an employee" (employee:exists), which is a value that test hands on. A detail can only set a field the test types in.')
    for (const value of ['E-9', 'p.png', 'Bo', 'Hello']) expect(text).not.toContain(value)
  })

  it('refuses two details that set one field to different values, naming the field', () => {
    const p = plan(create, activate, terminate([detail('city', 'Houston'), detail('city', 'Austin'), detail('city', 'Dallas')]))
    expect(issues(p)).toEqual([{ kind: 'own-copy-detail-conflict', testName: 'Terminate an employee', label: 'employee:exists', key: 'city' }])
    expect(message(p)).toContain('- "Terminate an employee": two details for its own copy set city on "employee:exists" to different values. Keep one.')
  })

  it('accepts the same value set twice', () => {
    expect(issues(plan(create, activate, terminate([detail('city', 'Houston'), detail('city', 'Houston')])))).toEqual([])
  })

  it('refuses a detail for a label outside the copied chain', () => {
    const p = plan(create, activate, leave, terminate([detail('reason', 'x', 'leave:pending')], { stateRequires: ['employee:active', 'leave:pending'] }))
    expect(issues(p)).toEqual([{ kind: 'own-copy-detail-outside-copy', testName: 'Terminate an employee', label: 'leave:pending' }])
  })

  it('checks details against a saved prerequisite test\'s fields', () => {
    const saved: SavedProvider = {
      name: 'Create an employee', type: 'test', stateId: 'employee:exists', requires: [],
      fields: [{ key: 'city', source: 'fill', kind: 'text', hasFrom: false }, { key: 'employeeId', source: 'handOn', kind: 'text', hasFrom: false }],
    }
    const p = (key: string) => plan({ name: 'Terminate an employee', stateRequires: ['employee:exists'], ownCopies: [{ stateId: 'employee:exists', details: [detail(key, 'v')] }] })
    expect(issues(p('city'), [saved])).toEqual([])
    expect(issues(p('employeeId'), [saved])).toEqual([expect.objectContaining({ kind: 'own-copy-detail-not-typed', why: 'handOn' })])
  })
})

describe('reads from a copied and a shared chain at once', () => {
  const both = (fields: Field[]): T => ({
    name: 'Terminate an employee', stateRequires: ['employee:active', 'leave:pending'],
    ownCopies: [{ stateId: 'employee:active' }], plannedDataFields: fields,
  })
  const from = (stateId: string, key: string): Field => ({ key, source: 'fill', from: { stateId, key } })

  it('accepts reads from the copied label and from the shared one', () => {
    const leaveWithId: T = { ...leave, plannedDataFields: [{ key: 'leaveId', source: 'handOn' }] }
    const activeWithId: T = { ...activate, plannedDataFields: [{ key: 'badge', source: 'handOn' }] }
    expect(issues(plan(create, activeWithId, leaveWithId, both([from('employee:active', 'badge'), from('leave:pending', 'leaveId')])))).toEqual([])
  })

  it('refuses a read of a label reached both through the copy and through the shared chain', () => {
    const p = plan(create, activate, leave, both([from('employee:exists', 'city')]))
    expect(issues(p)).toEqual([{ kind: 'own-copy-ambiguous-from', testName: 'Terminate an employee', key: 'city', label: 'employee:exists' }])
    expect(message(p)).toContain('which this test reaches both through its own copy and through a chain it shares')
  })

  it('accepts that read once every Requires leading to it is copied', () => {
    const p = plan(create, activate, leave, {
      ...both([from('employee:exists', 'city')]), ownCopies: [{ stateId: 'employee:active' }, { stateId: 'leave:pending' }],
    })
    expect(issues(p)).toEqual([])
  })
})

describe('a saved test sent again', () => {
  const kept = (ownCopies?: Copy[]): KeptSavedTest => ({ name: 'Terminate an employee', requires: ['employee:exists'], ...(ownCopies ? { ownCopies } : {}) })

  it('checks the copies it is sent with against the Requires it keeps', () => {
    const p = plan(create, { name: 'Terminate an employee', ownCopies: [{ stateId: 'employee:exists', details: [detail('city', 'Houston')] }] })
    expect(issues(p, [], [kept()])).toEqual([])
    const wrong = plan(create, { name: 'Terminate an employee', ownCopies: [{ stateId: 'leave:pending' }] })
    expect(issues(wrong, [], [kept()])).toEqual([{ kind: 'own-copy-not-required', testName: 'Terminate an employee', label: 'leave:pending' }])
  })

  it('checks the copies it keeps when it is sent with none', () => {
    const p = plan(create, { name: 'Terminate an employee' })
    expect(issues(p, [], [kept([{ stateId: 'employee:exists', details: [detail('employeeId', 'x')] }])]))
      .toEqual([expect.objectContaining({ kind: 'own-copy-detail-not-typed', key: 'employeeId', why: 'handOn' })])
  })
})
