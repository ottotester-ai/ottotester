/**
 * The links function the tests list and the test page share. Pinned: only
 * a test with a label counts as a need, a sign-in step still collects the
 * tests that need it, and a link to no test is kept apart as deleted.
 */
import { describe, expect, it } from 'vitest'
import { buildPrerequisiteLinks } from '../prerequisiteLinks'
import { ACTIVE, CREATE, LEAVE, PREREQUISITE_CASES, SEARCH, SIGN_IN, TERMINATE } from './prerequisiteCases'

const names = (cases: { name: string }[]) => cases.map((c) => c.name)

describe('buildPrerequisiteLinks', () => {
  const linksOf = buildPrerequisiteLinks(PREREQUISITE_CASES)

  it('counts a need only on a test with a label, not the sign-in step', () => {
    expect(names(linksOf(TERMINATE.id).needs)).toEqual(['Make the employee active'])
    expect(names(linksOf(ACTIVE.id).needs)).toEqual(['Create an employee'])
    expect(linksOf(SEARCH.id).needs).toEqual([])
    expect(linksOf(CREATE.id).needs).toEqual([])
  })

  it('lists every test that needs a test, sign-in steps included', () => {
    expect(names(linksOf(ACTIVE.id).neededBy)).toEqual(['Terminate an employee', 'Apply for leave'])
    expect(names(linksOf(CREATE.id).neededBy)).toEqual(['Make the employee active'])
    expect(linksOf(SIGN_IN.id).neededBy).toHaveLength(5)
    expect(linksOf(LEAVE.id).neededBy).toEqual([])
  })

  it('keeps a link to a test that is not in the list as deleted, and counts it nowhere else', () => {
    const orphan = { ...TERMINATE, id: 'o', dependencies: ['gone', 'a'] }
    const links = buildPrerequisiteLinks([...PREREQUISITE_CASES, orphan])('o')
    expect(links.missing).toEqual(['gone'])
    expect(names(links.needs)).toEqual(['Make the employee active'])
  })

  it('counts a link saved twice once, both ways', () => {
    const twice = { ...TERMINATE, id: 'tw', name: 'Rehire an employee', dependencies: ['si', 'a', 'a'] }
    const linksOf = buildPrerequisiteLinks([...PREREQUISITE_CASES, twice])
    expect(names(linksOf('tw').needs)).toEqual(['Make the employee active'])
    expect(names(linksOf(ACTIVE.id).neededBy)).toEqual(['Terminate an employee', 'Apply for leave', 'Rehire an employee'])
  })

  it('counts a link to a test with no label on neither side', () => {
    const plain = { ...SEARCH, id: 'pl', name: 'Open the employee list', dependencies: ['si'] }
    const linker = { ...TERMINATE, id: 'lk', name: 'Sort the employee list', dependencies: ['si', 'pl'] }
    const linksOf = buildPrerequisiteLinks([...PREREQUISITE_CASES, plain, linker])
    expect(linksOf('lk').needs).toEqual([])
    expect(linksOf('pl').neededBy).toEqual([])
  })

  it('gives a test with no links empty lists', () => {
    expect(linksOf('nobody')).toEqual({ needs: [], missing: [], neededBy: [] })
  })
})
