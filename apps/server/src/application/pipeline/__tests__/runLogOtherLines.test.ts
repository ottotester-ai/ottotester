/**
 * The other lines a tester reads, beyond each stage's first and last: each
 * has its stage and result words, and a page address shows only its path.
 */
import { describe, it, expect } from 'vitest'
import {
  cleanupNotRemovedParts,
  pathOnly,
  rateLimitedParts,
  reviewScoresNotSavedParts,
  runLogLine,
  runLogWordsFor,
  testRanParts,
  testSkippedParts,
  unreadPrerequisiteParts,
} from '../runLogLines.js'

describe('the other run log lines', () => {
  it('says how many tests a missing prerequisite left out, and what to do', () => {
    expect(runLogLine(unreadPrerequisiteParts(1, 'write'))).toBe(
      "write · skipped · 1 test left out: a prerequisite test it needs couldn't be found · open the test and choose its prerequisites again",
    )
    expect(runLogLine(unreadPrerequisiteParts(3, 'run'))).toBe(
      "run · skipped · 3 tests left out: a prerequisite test they need couldn't be found · open each test and choose its prerequisites again",
    )
  })

  it('says how a test ran, with its time', () => {
    expect(runLogLine(testRanParts('run', 'Search books', true, 4.12))).toBe('run · passed · test: Search books · passed (4.1s)')
    expect(runLogLine(testRanParts('repair', 'Search books', false, 8))).toBe('repair · failed · test: Search books · failed (8.0s)')
    expect(runLogWordsFor(testRanParts('run', 'Search books', true, 1))).toEqual({ stage: 'run', result: 'passed', test: 'Search books' })
  })

  it('says why a test was skipped, in one line', () => {
    expect(runLogLine(testSkippedParts('run', 'Sort loans', 'Its prerequisite test failed.\nRun it again.'))).toBe(
      'run · skipped · test: Sort loans · Its prerequisite test failed. Run it again',
    )
  })

  it('says what a cleanup step could not remove, and what to do', () => {
    expect(runLogLine(cleanupNotRemovedParts('repair', 'Add a book', 'its script has no test in it'))).toBe(
      "repair · error · test: Add a book · couldn't remove what it made: its script has no test in it · if it's still in the app, delete it by hand",
    )
  })

  it('names a rate-limited test, or none', () => {
    expect(runLogWordsFor(rateLimitedParts('finish', 'Search books'))).toEqual({ stage: 'finish', result: 'skipped', test: 'Search books' })
    expect(runLogLine(rateLimitedParts('write', undefined))).toMatch(/^write · skipped · the site answered "too many requests"/)
  })
})

describe('pathOnly', () => {
  it('keeps a page address to its path, never its query, fragment or host', () => {
    expect(pathOnly('https://app.example.test/auth/login?token=abc123#step2')).toBe('/auth/login')
    expect(pathOnly('https://app.example.test')).toBe('/')
    expect(pathOnly('/auth/callback?code=secret')).toBe('/auth/callback')
  })

  it('says so for an address it cannot read', () => {
    expect(pathOnly(undefined)).toBe('an unknown page')
    expect(pathOnly('not an address?token=abc')).toBe('an unknown page')
  })
})

describe('the review lines for a review that broke', () => {
  it("says a review's scores couldn't be saved", () => {
    expect(runLogLine(reviewScoresNotSavedParts('heal-quality', 'Search books'))).toBe(
      "review · error · test: Search books · the repair review's scores couldn't be saved, so they're missing from this run's results",
    )
  })
})
