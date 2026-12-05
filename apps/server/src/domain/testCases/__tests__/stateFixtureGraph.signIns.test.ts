/**
 * The sign-in half of a run's projects (`buildRunGroups`): each row is in a
 * group that waits for its own sign-in steps and no other, a step no row
 * reaches is left out, and a chain brings the sign-ins of every test up it.
 * `signInOnlyWhenNeeded.realRun` proves Playwright then skips only the tests
 * behind a failed sign-in.
 */
import { describe, it, expect } from 'vitest'
import { buildRunGroups, signInsBefore, type SignInStepRow } from '../stateFixtureGraph.js'

const admin: SignInStepRow = { _id: 's-admin', name: 'Log in as an admin', role: 'Admin', file: 'tests/_fixtures/admin.spec.ts' }
const member: SignInStepRow = { _id: 's-member', name: 'Log in as a member', role: 'Member', file: 'tests/_fixtures/member.spec.ts' }
const auditor: SignInStepRow = { _id: 's-auditor', name: 'Log in as an auditor', role: 'Auditor', file: 'tests/_fixtures/auditor.spec.ts' }
const steps = [admin, member, auditor]

const test = (id: string, signIns: string[], more: Record<string, unknown> = {}) =>
  ({ _id: id, name: id, file: `tests/${id}.spec.ts`, signIns, ...more })

describe('buildRunGroups with sign-in steps', () => {
  it('puts tests that sign in alike in one group, and leaves a test that signs in to nothing in the main project', () => {
    const { groups, signIns } = buildRunGroups([
      test('search', []),
      test('profile', ['s-member']),
      test('orders', ['s-member']),
      test('users', ['s-admin']),
    ], steps)
    expect(groups).toEqual([
      { name: 'Signed in as Member', files: ['tests/profile.spec.ts', 'tests/orders.spec.ts'], dependsOn: ['Sign in as Member'], requires: [], signIns: ['s-member'], testCaseIds: ['profile', 'orders'] },
      { name: 'Signed in as Admin', files: ['tests/users.spec.ts'], dependsOn: ['Sign in as Admin'], requires: [], signIns: ['s-admin'], testCaseIds: ['users'] },
    ])
    // Auditor is needed by nothing, so it is no project.
    expect(signIns).toEqual([
      { name: 'Sign in as Admin', file: 'tests/_fixtures/admin.spec.ts', dependsOn: [], testCaseId: 's-admin', stepName: 'Log in as an admin', role: 'Admin' },
      { name: 'Sign in as Member', file: 'tests/_fixtures/member.spec.ts', dependsOn: [], testCaseId: 's-member', stepName: 'Log in as a member', role: 'Member' },
    ])
  })

  it('gives no group and no sign-in to a run of signed-out tests', () => {
    expect(buildRunGroups([test('search', [])], steps)).toEqual({ groups: [], signIns: [] })
  })

  it('keeps tests that need two sign-ins apart from tests that need one, in either order', () => {
    const { groups } = buildRunGroups([
      test('approve', ['s-member', 's-admin']),
      test('reject', ['s-admin', 's-member', 's-admin']),
      test('users', ['s-admin']),
    ], steps)
    expect(groups.map(g => [g.name, g.files.length, g.dependsOn])).toEqual([
      ['Signed in as Admin, Member', 2, ['Sign in as Admin', 'Sign in as Member']],
      ['Signed in as Admin', 1, ['Sign in as Admin']],
    ])
  })

  it('makes a chain sign in as each test up it needs, and only once per group', () => {
    const { groups, signIns } = buildRunGroups([
      test('create', ['s-admin'], { stateId: 'employee:exists' }),
      test('leave', [], { stateId: 'leave:open', type: 'fixture', file: 'tests/_fixtures/leave.spec.ts' }),
      test('view', [], { dependencies: ['create'] }),
      test('request', ['s-member'], { dependencies: ['create', 'leave'] }),
      test('cancel', ['s-member'], { dependencies: ['create', 'leave'] }),
    ], steps)
    expect(groups.map(g => [g.name, g.dependsOn])).toEqual([
      ['Provides employee:exists', ['Sign in as Admin']],
      ['Provides leave:open', []],
      ['Requires employee:exists', ['Provides employee:exists']],
      ['Requires employee:exists, leave:open (signed in as Member)', ['Sign in as Member', 'Provides employee:exists', 'Provides leave:open']],
    ])
    expect(groups[3]!.testCaseIds).toEqual(['request', 'cancel'])
    // A test with no role signs in before its provider, through it.
    expect(signInsBefore({ groups, signIns }, 'Requires employee:exists').map(s => s.role)).toEqual(['Admin'])
    expect(signInsBefore({ groups, signIns }, groups[3]!.name).map(s => s.role)).toEqual(['Admin', 'Member'])
    expect(signInsBefore({ groups, signIns }, 'Provides leave:open')).toEqual([])
  })

  it('splits tests with the same Requires by how they sign in', () => {
    const { groups } = buildRunGroups([
      test('create', [], { stateId: 'employee:exists' }),
      test('view', ['s-member'], { dependencies: ['create'] }),
      test('delete', ['s-admin'], { dependencies: ['create'] }),
    ], steps)
    expect(groups.map(g => [g.name, g.files])).toEqual([
      ['Provides employee:exists', ['tests/create.spec.ts']],
      ['Requires employee:exists (signed in as Member)', ['tests/view.spec.ts']],
      ['Requires employee:exists (signed in as Admin)', ['tests/delete.spec.ts']],
    ])
  })

  it('makes an own copy of a chain sign in as its tests need too', () => {
    const { groups } = buildRunGroups([
      test('create', ['s-admin'], { stateId: 'employee:exists' }),
      test('terminate', ['s-member'], { dependencies: ['create'], ownCopies: [{ stateId: 'employee:exists' }] }),
    ], steps)
    expect(groups.filter(g => g.copy).map(g => [g.name, g.dependsOn, g.signIns])).toEqual([
      ['Provides employee:exists (copy for terminate)', ['Sign in as Admin'], ['s-admin']],
      ['Requires employee:exists (copy for terminate)', ['Sign in as Member', 'Provides employee:exists (copy for terminate)'], ['s-member']],
    ])
  })

  it('runs a sign-in step another one needs first, and a chain a step itself requires', () => {
    const invited: SignInStepRow = { ...member, signIns: ['s-admin'], dependencies: ['invite'] }
    const { signIns, groups } = buildRunGroups([
      test('invite', ['s-admin'], { stateId: 'member:invited' }),
      test('profile', ['s-member']),
    ], [admin, invited])
    expect(signIns.map(s => [s.name, s.dependsOn])).toEqual([
      ['Sign in as Admin', []],
      ['Sign in as Member', ['Sign in as Admin', 'Provides member:invited']],
    ])
    expect(groups.find(g => g.name === 'Signed in as Member')!.dependsOn).toEqual(['Sign in as Member'])
  })

  it('reaches a sign-in step only another one needs', () => {
    const { signIns } = buildRunGroups([test('profile', ['s-member'])], [admin, { ...member, signIns: ['s-admin'] }, auditor])
    expect(signIns.map(s => s.name)).toEqual(['Sign in as Admin', 'Sign in as Member'])
  })

  it('lists every test of a bundle in its one group', () => {
    const { groups } = buildRunGroups([test('workflow', ['s-member'], { testCaseIds: ['t1', 't2'] })], steps)
    expect(groups.map(g => [g.files, g.testCaseIds])).toEqual([[['tests/workflow.spec.ts'], ['t1', 't2']]])
  })

  it('never writes two projects of one name', () => {
    const { groups, signIns } = buildRunGroups([
      test('a', ['x', 'y']),
      test('b', ['z']),
      test('c', ['no-role']),
    ], [
      { _id: 'x', name: 'x', role: 'A', file: 'tests/_fixtures/x.spec.ts' },
      { _id: 'y', name: 'y', role: 'B', file: 'tests/_fixtures/y.spec.ts' },
      { _id: 'z', name: 'z', role: 'A, B', file: 'tests/_fixtures/z.spec.ts' },
      // An older step with no role goes by its own name.
      { _id: 'no-role', name: 'A', file: 'tests/_fixtures/no-role.spec.ts' },
    ])
    const names = [...groups, ...signIns].map(p => p.name)
    expect(new Set(names).size).toBe(names.length)
    expect(groups.map(g => g.name)).toEqual(['Signed in as A, B', 'Signed in as A, B (2)', 'Signed in as A'])
    expect(signIns.map(s => s.name)).toContain('Sign in as A (no-role)')
  })
})

describe('buildRunGroups with sign-ins a script may need', () => {
  const may = (...ids: string[]) => ({ maySignIn: ids })

  it('makes a test wait for all of them', () => {
    const { groups } = buildRunGroups([test('search', ['s-member'], may('s-admin', 's-auditor'))], steps)
    expect(groups[0]!.dependsOn).toEqual(['Sign in as Admin', 'Sign in as Auditor', 'Sign in as Member'])
  })

  it('makes a provider wait for all but the one that needs what it provides', () => {
    const { groups, signIns, problem } = buildRunGroups([
      test('invite', [], { stateId: 'member:invited', ...may('s-admin', 's-member') }),
      test('profile', ['s-member']),
    ], [admin, { ...member, dependencies: ['invite'] }])
    expect(problem).toBeUndefined()
    expect(groups.find(g => g.stateId)!.dependsOn).toEqual(['Sign in as Admin'])
    expect(signIns.find(s => s.name === 'Sign in as Member')!.dependsOn).toEqual(['Provides member:invited'])
  })

  it('never closes a loop through other steps, and the later file waits when either could', () => {
    const { signIns, problem } = buildRunGroups([test('users', ['s-admin', 's-auditor', 's-member'])], [
      { ...admin, ...may('s-auditor', 's-member') },
      { ...auditor, signIns: ['s-admin'] },
      { ...member, ...may('s-admin', 's-auditor') },
    ])
    expect(problem).toBeUndefined()
    expect(signIns.map(s => [s.name, s.dependsOn])).toEqual([
      ['Sign in as Admin', []],
      ['Sign in as Auditor', ['Sign in as Admin']],
      ['Sign in as Member', ['Sign in as Admin', 'Sign in as Auditor']],
    ])
  })

  it('brings in a step only another one may need', () => {
    expect(buildRunGroups([test('profile', ['s-member'])], [admin, { ...member, ...may('s-admin') }, auditor]).signIns.map(s => s.name))
      .toEqual(['Sign in as Admin', 'Sign in as Member'])
  })
})

describe('buildRunGroups with sign-in steps the run doesn\'t reach', () => {
  const looped = [{ ...admin, signIns: ['s-member'] }, { ...member, signIns: ['s-admin'] }]

  it('keeps chain order though those steps need each other', () => {
    const { groups, signIns, problem } = buildRunGroups([
      test('create', [], { stateId: 'employee:exists' }),
      test('delete', [], { dependencies: ['create'] }),
    ], looped)
    expect(problem).toBeUndefined()
    expect(signIns).toEqual([])
    expect(groups.map(g => [g.name, g.dependsOn])).toEqual([['Provides employee:exists', []], ['Requires employee:exists', ['Provides employee:exists']]])
  })

  it('still says so when the run reaches them', () => {
    expect(buildRunGroups([test('users', ['s-admin'])], looped).problem).toBeDefined()
    expect(buildRunGroups([], looped, ['s-admin']).problem).toBeDefined()
  })
})

describe('buildRunGroups when labels loop', () => {
  const looped = [
    test('a', ['s-admin'], { stateId: 'x:a', dependencies: ['b'] }),
    test('b', [], { stateId: 'x:b', dependencies: ['a'] }),
    test('setup', ['s-admin'], { stateId: 'leave:open', type: 'fixture', file: 'tests/_fixtures/leave.spec.ts', dependencies: [] }),
    test('cancel', ['s-member'], { dependencies: ['setup'] }),
    test('search', []),
  ]

  it('says so in plain words, and still signs in only for the tests that need it', () => {
    const { groups, signIns, problem } = buildRunGroups(looped, steps)
    expect(problem).toBe('These tests require each other, so they can\'t be put in order: "a" (x:a) → "b" (x:b) → "a" (x:a).')
    expect(signIns.map(s => s.name)).toEqual(['Sign in as Admin', 'Sign in as Member'])
    expect(groups.map(g => [g.name, g.files, g.dependsOn])).toEqual([
      ['Sets up data', ['tests/_fixtures/leave.spec.ts'], ['Sign in as Admin']],
      ['Signed in as Admin', ['tests/a.spec.ts'], ['Sign in as Admin']],
      ['Needs data, Signed in as Member', ['tests/cancel.spec.ts'], ['Sign in as Member', 'Sets up data']],
    ])
  })

  it('leaves no group a test can be set up under before it is explored', () => {
    expect(buildRunGroups(looped, steps).groups.every(g => g.requires.length === 0)).toBe(true)
  })

  it('names the sign-in steps when they are what loops', () => {
    const { problem, signIns } = buildRunGroups([test('users', ['s-admin'])], [{ ...admin, signIns: ['s-member'] }, { ...member, signIns: ['s-admin'] }])
    expect(problem).toContain('"Log in as an admin" → "Log in as a member" → "Log in as an admin"')
    // With no order left, neither waits for the other.
    expect(signIns.map(s => s.dependsOn)).toEqual([[], []])
  })
})
