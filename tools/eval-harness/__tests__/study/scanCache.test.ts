/**
 * ScanCache unit tests.
 *
 * Pin the URL normalization rules and the get/set/has/size contract.
 */
import { describe, expect, it } from 'vitest'
import { ScanCache } from '../../src/study/scanCache.js'

describe('ScanCache', () => {
  function makeEntry(scan: unknown = { foo: 'bar' }) {
    return { scan, appContext: { applicationSummary: 's' } }
  }

  it('stores and retrieves a cached scan by URL', () => {
    const cache = new ScanCache()
    cache.set('https://example.com', makeEntry())
    expect(cache.has('https://example.com')).toBe(true)
    expect(cache.get('https://example.com')?.scan).toEqual({ foo: 'bar' })
  })

  it('normalizes trailing slashes', () => {
    const cache = new ScanCache()
    cache.set('https://example.com', makeEntry())
    expect(cache.get('https://example.com/')).toBeDefined()
    expect(cache.get('https://example.com//')).toBeDefined()
  })

  it('normalizes case in scheme and host', () => {
    const cache = new ScanCache()
    cache.set('https://example.com/path', makeEntry())
    expect(cache.get('HTTPS://EXAMPLE.COM/path')).toBeDefined()
  })

  it('preserves case in path (paths are case-sensitive)', () => {
    const cache = new ScanCache()
    cache.set('https://example.com/Path', makeEntry())
    expect(cache.get('https://example.com/path')).toBeUndefined()
  })

  it('treats different search strings as distinct cache keys', () => {
    // ?tenant=acme might genuinely be a different app variant.
    const cache = new ScanCache()
    cache.set('https://example.com?tenant=acme', makeEntry({ acme: true }))
    expect(cache.get('https://example.com?tenant=beta')).toBeUndefined()
    expect(cache.get('https://example.com?tenant=acme')?.scan).toEqual({ acme: true })
  })

  it('drops fragments from the key', () => {
    const cache = new ScanCache()
    cache.set('https://example.com/path#section-a', makeEntry())
    expect(cache.get('https://example.com/path#section-b')).toBeDefined()
  })

  it('trims whitespace around the input URL', () => {
    const cache = new ScanCache()
    cache.set('  https://example.com  ', makeEntry())
    expect(cache.get('https://example.com')).toBeDefined()
  })

  it('keeps unparseable inputs as raw keys', () => {
    const cache = new ScanCache()
    cache.set('not-a-url', makeEntry({ raw: true }))
    expect(cache.get('not-a-url')?.scan).toEqual({ raw: true })
    expect(cache.get('NOT-A-URL')).toBeUndefined() // case-sensitive fallback
  })

  it('size + urls reflect the current state', () => {
    const cache = new ScanCache()
    expect(cache.size()).toBe(0)
    cache.set('https://a.example.com', makeEntry())
    cache.set('https://b.example.com', makeEntry())
    expect(cache.size()).toBe(2)
    expect(cache.urls()).toEqual([
      'https://a.example.com/',
      'https://b.example.com/',
    ])
  })
})
