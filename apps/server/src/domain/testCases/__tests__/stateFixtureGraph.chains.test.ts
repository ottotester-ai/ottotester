/**
 * Chain order outside the plan check (ADR 0041): `orderByLinks` puts the
 * generator's work list in chain order, and `buildRunGroups` splits a run
 * into the Playwright projects that keep that order.
 */
import { describe, it, expect } from 'vitest'
import { buildRunGroups, chainOf, chainOrder, deletedPrerequisitesIn, linkLabels, linksFromRows, orderByLinks, pickTestsWithChains, rowsNeeding, walkChain } from '../stateFixtureGraph.js'

describe('orderByLinks', () => {
  it('puts each row after the rows it links to, even when file names sort the other way', () => {
    const rows = [
      { _id: 'terminate', dependencies: ['active'] },
      { _id: 'active', dependencies: ['exists'] },
      { _id: 'search', dependencies: [] },
      { _id: 'exists', dependencies: ['sign-in'] },
    ]
    // `sign-in` is not in the list, so the link to it is ignored.
    expect(orderByLinks(rows).map(r => r._id)).toEqual(['search', 'exists', 'active', 'terminate'])
  })

  it('keeps the input order for a loop instead of throwing', () => {
    const rows = [{ _id: 'a', dependencies: ['b'] }, { _id: 'b', dependencies: ['a'] }]
    expect(orderByLinks(rows).map(r => r._id)).toEqual(['a', 'b'])
  })
})

describe('buildRunGroups', () => {
  const rows = [
    { _id: 'sign-in', file: 'tests/_fixtures/sign-in.spec.ts' },
    { _id: 'exists', file: 'tests/create.spec.ts', stateId: 'employee:exists', dependencies: ['sign-in'] },
    { _id: 'active', file: 'tests/active.spec.ts', stateId: 'employee:active', dependencies: ['sign-in', 'exists'] },
    { _id: 'terminate', file: 'tests/terminate.spec.ts', dependencies: ['active'] },
    { _id: 'update', file: 'tests/update.spec.ts', dependencies: ['active'] },
    { _id: 'both', file: 'tests/both.spec.ts', dependencies: ['active', 'pending'] },
    { _id: 'pending', file: 'tests/_fixtures/leave-pending.spec.ts', stateId: 'leave:pending' },
    { _id: 'search', file: 'tests/search.spec.ts', dependencies: ['sign-in'] },
  ]

  it('makes one group per label, in chain order, and one per different set of Requires', () => {
    const { groups, problem } = buildRunGroups(rows)
    expect(problem).toBeUndefined()
    expect(groups).toEqual([
      // Labels with nothing to wait for first, then the ones that need them.
      { name: 'Provides employee:exists', files: ['tests/create.spec.ts'], dependsOn: [], stateId: 'employee:exists', requires: [], signIns: [], testCaseIds: ['exists'] },
      { name: 'Provides leave:pending', files: ['tests/_fixtures/leave-pending.spec.ts'], dependsOn: [], stateId: 'leave:pending', requires: [], signIns: [], testCaseIds: ['pending'] },
      { name: 'Provides employee:active', files: ['tests/active.spec.ts'], dependsOn: ['Provides employee:exists'], stateId: 'employee:active', requires: ['employee:exists'], signIns: [], testCaseIds: ['active'] },
      { name: 'Requires employee:active', files: ['tests/terminate.spec.ts', 'tests/update.spec.ts'], dependsOn: ['Provides employee:active'], requires: ['employee:active'], signIns: [], testCaseIds: ['terminate', 'update'] },
      { name: 'Requires employee:active, leave:pending', files: ['tests/both.spec.ts'], dependsOn: ['Provides employee:active', 'Provides leave:pending'], requires: ['employee:active', 'leave:pending'], signIns: [], testCaseIds: ['both'] },
    ])
  })

  it('leaves out sign-in steps, tests that need no label, and rows with no file', () => {
    const files = buildRunGroups([...rows, { _id: 'nofile', stateId: 'order:paid' }]).groups.flatMap(g => g.files)
    expect(files).not.toContain('tests/_fixtures/sign-in.spec.ts')
    expect(files).not.toContain('tests/search.spec.ts')
  })

  it('returns no groups and a plain reason naming the tests for a loop', () => {
    const { groups, problem } = buildRunGroups([
      { _id: 'a', name: 'Open a request', file: 'tests/a.spec.ts', stateId: 'x:a', dependencies: ['b'] },
      { _id: 'b', name: 'Approve a request', file: 'tests/b.spec.ts', stateId: 'x:b', dependencies: ['a'] },
    ])
    expect(groups).toEqual([])
    expect(problem).toBe(`These tests require each other, so they can't be put in order: "Open a request" (x:a) → "Approve a request" (x:b) → "Open a request" (x:a).`)
  })
})

describe('the shared chain helpers', () => {
  const links: Record<string, string[]> = { terminate: ['active'], active: ['exists', 'sign-in'], exists: ['sign-in'], 'sign-in': [] }
  const linksOf = (id: string) => links[id]

  it('walks every link up a chain, links of links included, and stops at an unknown id', () => {
    expect(walkChain(['terminate'], linksOf).sort()).toEqual(['active', 'exists', 'sign-in'])
    expect(walkChain(['terminate'], id => (id === 'active' ? undefined : linksOf(id)))).toEqual([])
  })

  it('walks loaded rows by their links, keeps the rows asked for, never the start, and stops at a row not loaded', () => {
    const rows = new Map(Object.entries(links).map(([id, dependencies]) => [id, { dependencies, label: id !== 'sign-in' }]))
    expect(walkChain(['terminate'], linksFromRows(rows)).sort()).toEqual(['active', 'exists', 'sign-in'])
    expect(chainOf('terminate', rows, row => row.label).sort()).toEqual(['active', 'exists'])
    rows.delete('active')
    expect(chainOf('terminate', rows, () => true)).toEqual([])
  })

  it('turns link ids into labels once each, leaving out links with no label', () => {
    expect(linkLabels(['a', 'sign-in', 'a', 'b'], new Map([['a', 'x:a'], ['b', 'x:b']]))).toEqual(['x:a', 'x:b'])
  })

  it('sorts by needs, keeping input order otherwise and for a loop', () => {
    const rows = [{ k: 'c', n: ['b'] }, { k: 'a', n: [] }, { k: 'b', n: ['a'] }]
    expect(chainOrder(rows, r => r.k, r => r.n).map(r => r.k)).toEqual(['a', 'b', 'c'])
    expect(chainOrder([{ k: 'a', n: ['b'] }, { k: 'b', n: ['a'] }], r => r.k, r => r.n).map(r => r.k)).toEqual(['a', 'b'])
  })

  it('orders by the whole chain, through a saved row outside the list', () => {
    // "Make the employee active" is saved and not in the list; "Create an
    // employee" is, and must go before "Terminate an employee".
    const list = [{ _id: 'terminate', dependencies: ['active'] }, { _id: 'exists', dependencies: [] }]
    expect(orderByLinks(list).map(r => r._id)).toEqual(['terminate', 'exists'])
    expect(orderByLinks(list, linksOf).map(r => r._id)).toEqual(['exists', 'terminate'])
  })

  it('counts and keeps by the whole chain, through a saved row outside the list', () => {
    const list = [
      { _id: 'exists', type: 'test', dependencies: [] },
      { _id: 'terminate', type: 'test', dependencies: ['active'] },
      { _id: 'search', type: 'test', dependencies: [] },
    ]
    const { kept, counted } = pickTestsWithChains(list, 1, [], linksOf)
    expect(counted.map(r => r._id)).toEqual(['terminate'])
    expect(kept.map(r => r._id)).toEqual(['exists', 'terminate'])
  })
})

describe('rowsNeeding (ADR 0041)', () => {
  // "Create an employee" provides a label; "Terminate" links to it, and
  // "Rehire" needs it through "Make eligible". "Search" needs nothing.
  const rows = [
    { _id: 'create', dependencies: ['sign-in'] },
    { _id: 'eligible', dependencies: ['sign-in', 'create'] },
    { _id: 'terminate', dependencies: ['sign-in', 'create'] },
    { _id: 'rehire', dependencies: ['eligible'] },
    { _id: 'search', dependencies: ['sign-in'] },
  ]

  it('finds every row that needs it, the ones that link straight to it first', () => {
    expect(rowsNeeding(['create'], rows).map(r => r._id)).toEqual(['eligible', 'terminate', 'rehire'])
  })

  it('leaves out the rows asked about', () => {
    expect(rowsNeeding(['create', 'eligible'], rows).map(r => r._id)).toEqual(['terminate', 'rehire'])
  })

  it('finds nothing for a row nothing links to, and stops on a loop', () => {
    expect(rowsNeeding(['search'], rows)).toEqual([])
    const loop = [{ _id: 'a', dependencies: ['b'] }, { _id: 'b', dependencies: ['a'] }]
    expect(rowsNeeding(['a'], loop).map(r => r._id)).toEqual(['b'])
  })
})

describe('deletedPrerequisitesIn (ADR 0041)', () => {
  const note = { stateId: 'employee:exists', name: 'Create an employee' }
  const team = { stateId: 'team:exists', name: 'Create a team' }
  const byId = new Map([
    ['active', { dependencies: ['sign-in'], deletedPrerequisites: [note] }],
    ['assign', { dependencies: ['active'], deletedPrerequisites: [team, note] }],
    ['terminate', { dependencies: ['active'] }],
    ['search', { dependencies: ['sign-in'] }],
    ['sign-in', { dependencies: [] }],
  ])

  it('finds the notes on the row itself and anywhere up its chain, once per label, its own first', () => {
    expect(deletedPrerequisitesIn('active', byId)).toEqual([note])
    expect(deletedPrerequisitesIn('terminate', byId)).toEqual([note])
    expect(deletedPrerequisitesIn('assign', byId)).toEqual([team, note])
    expect(deletedPrerequisitesIn('search', byId)).toEqual([])
  })
})
