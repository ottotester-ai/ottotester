/**
 * Unit tests for the search-provider factory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { getSearchProvider, _resetSearchProviderForTest } from '@server/infrastructure/search/searchProvider.js'

describe('getSearchProvider', () => {
  const originalKey = process.env.TAVILY_API_KEY

  beforeEach(() => {
    // Force a fresh resolve on every test so the cache from a prior
    // test doesn't bleed.
    _resetSearchProviderForTest(undefined)
  })

  afterEach(() => {
    if (originalKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = originalKey
    _resetSearchProviderForTest(undefined)
  })

  it('returns null when no key is configured', () => {
    delete process.env.TAVILY_API_KEY
    expect(getSearchProvider()).toBeNull()
  })

  it('returns null when key is whitespace-only', () => {
    process.env.TAVILY_API_KEY = '   '
    expect(getSearchProvider()).toBeNull()
  })

  it('returns a Tavily provider when a key is set', () => {
    process.env.TAVILY_API_KEY = 'tvly-test-key'
    const provider = getSearchProvider()
    expect(provider).not.toBeNull()
    expect(provider?.name).toBe('tavily')
  })

  it('memoizes the provider — repeat calls return the same instance', () => {
    process.env.TAVILY_API_KEY = 'tvly-test-key'
    const a = getSearchProvider()
    const b = getSearchProvider()
    expect(a).toBe(b)
  })

  it('test-seam injection short-circuits the env read', () => {
    delete process.env.TAVILY_API_KEY
    const fake = { name: 'fake', search: async () => [] }
    _resetSearchProviderForTest(fake)
    expect(getSearchProvider()).toBe(fake)
  })
})
