/**
 * What the Resume Tests button counts.
 *
 * The count mirrors the server's `isIncompleteForResume`, so these cases
 * are its three: planned, blocked, and written with a failing script. A
 * passing or never-run script is finished as far as Resume is concerned.
 * If the server's rule changes, these fail until the mirror is changed too.
 */
import { describe, it, expect } from 'vitest'
import { countUnfinishedForResume, isUnfinishedForResume } from '../resumeScope'

const scripts = {
  'tc-failing': { healthStatus: 'failing' as const },
  'tc-passing': { healthStatus: 'passing' as const },
  'tc-unknown': { healthStatus: 'unknown' as const },
}

describe('isUnfinishedForResume', () => {
  it.each([
    ['a planned test', { id: 'tc-planned', status: 'planned' }, true],
    ['a blocked test', { id: 'tc-blocked', status: 'blocked' }, true],
    ['a written test whose script is failing', { id: 'tc-failing', status: 'scripted' }, true],
    ['a written test whose script is passing', { id: 'tc-passing', status: 'scripted' }, false],
    ['a written test whose script has not been run', { id: 'tc-unknown', status: 'scripted' }, false],
    ['a written test with no script found', { id: 'tc-missing', status: 'scripted' }, false],
  ])('counts %s: %s', (_label, testCase, expected) => {
    expect(isUnfinishedForResume(testCase as never, scripts)).toBe(expected)
  })
})

describe('countUnfinishedForResume', () => {
  it('counts every test Resume would work on, and none it would not', () => {
    const cases = [
      { id: 'tc-planned', status: 'planned' },
      { id: 'tc-planned-2', status: 'planned' },
      { id: 'tc-blocked', status: 'blocked' },
      { id: 'tc-failing', status: 'scripted' },
      { id: 'tc-passing', status: 'scripted' },
      { id: 'tc-unknown', status: 'scripted' },
    ]
    expect(countUnfinishedForResume(cases as never, scripts)).toBe(4)
  })

  it('is 0 for an empty list', () => {
    expect(countUnfinishedForResume([], {})).toBe(0)
  })
})
