/**
 * The issue list's search rules from `@ottotester/shared-types`.
 *
 * Tested from here, beside `parseRoleList.test.ts`, because the shared
 * package has no test runner of its own. The server's tracker tests
 * (`githubInbound.test.ts`, `jira.test.ts`) check the same rules through
 * the searches they build, so a change here that one side would notice
 * the other notices too.
 */
import { describe, it, expect } from 'vitest'
import {
  MAX_SEARCH_WORDS,
  issueKeySearched,
  issueNumberSearched,
  searchWordsOf,
  trackerBusyMessage,
} from '@ottotester/shared-types'

describe('searchWordsOf', () => {
  it('keeps letters, digits and apostrophes, and drops the search operators', () => {
    expect(searchWordsOf('repo:acme "checkout" -draft AND it\'s OR NOT')).toEqual(['repo', 'acme', 'checkout', 'draft', "it's"])
  })

  it('keeps at most 20 words, so a 21st is never searched', () => {
    const words = Array.from({ length: 21 }, (_, i) => `w${i}`)
    expect(MAX_SEARCH_WORDS).toBe(20)
    expect(searchWordsOf(words.join(' '))).toEqual(words.slice(0, 20))
  })
})

describe('issueNumberSearched', () => {
  it('reads a number with or without a hash, around spaces', () => {
    expect(issueNumberSearched('7')).toBe('7')
    expect(issueNumberSearched(' #7 ')).toBe('7')
    expect(issueNumberSearched('123456')).toBe('123456')
    expect(issueNumberSearched(' #123456 ')).toBe('123456')
  })

  it('is null for anything else', () => {
    expect(issueNumberSearched('7 checkout')).toBeNull()
    expect(issueNumberSearched('PROJ-12')).toBeNull()
  })
})

describe('issueKeySearched', () => {
  it('reads a key of a bound project, in capitals', () => {
    expect(issueKeySearched('shop-12', ['SHOP'])).toBe('SHOP-12')
  })

  it('is null for a key of a project the app does not read, which is searched as words', () => {
    expect(issueKeySearched('UTF-8', ['SHOP'])).toBeNull()
    expect(searchWordsOf('UTF-8')).toEqual(['UTF', '8'])
  })
})

describe('trackerBusyMessage', () => {
  it('names the tracker', () => {
    expect(trackerBusyMessage('GitHub')).toBe('GitHub limits how often OttoTester can search. Try again in a minute.')
  })
})
