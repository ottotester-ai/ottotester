/**
 * Unit tests for URL hygiene on generated Playwright specs.
 * Locks down the contract: strip the analytics + cache-buster denylist
 * from `page.goto('LITERAL')` and `expect(page).toHaveURL('LITERAL')`,
 * leave everything else alone.
 */
import { describe, it, expect } from 'vitest'
import { sanitizeUrl, sanitizeGotoLiterals } from '@server/application/scriptProcessing/sanitizeGotoUrls.js'

describe('sanitizeUrl — analytics params', () => {
  it('strips Google Tag Manager linker (_gl) — concrete G2X failure', () => {
    const input = 'https://app.g2xchange.com/login?_gl=1*8pv9ul*_gcl_au*MzU3'
    const { cleaned, stripped } = sanitizeUrl(input)
    expect(cleaned).toBe('https://app.g2xchange.com/login')
    expect(stripped).toEqual(['_gl'])
  })

  it('strips _ga, _gid, gclid, fbclid, msclkid, yclid, mc_cid, mc_eid', () => {
    const input = 'https://x.com/p?_ga=1&_gid=2&gclid=3&fbclid=4&msclkid=5&yclid=6&mc_cid=7&mc_eid=8'
    const { cleaned, stripped } = sanitizeUrl(input)
    expect(cleaned).toBe('https://x.com/p')
    expect(stripped.sort()).toEqual(['_ga', '_gid', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'msclkid', 'yclid'])
  })

  it('strips any utm_* prefix', () => {
    const input = 'https://x.com/p?utm_source=email&utm_medium=newsletter&utm_campaign=spring&utm_unknown=xyz'
    const { cleaned, stripped } = sanitizeUrl(input)
    expect(cleaned).toBe('https://x.com/p')
    expect(stripped.sort()).toEqual(['utm_campaign', 'utm_medium', 'utm_source', 'utm_unknown'])
  })
})

describe('sanitizeUrl — cache busters', () => {
  it('strips `_=<10+ digit timestamp>`', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?_=1714000000000')
    expect(cleaned).toBe('https://x.com/p')
    expect(stripped).toEqual(['_'])
  })

  it('strips `cb=<short random alphanumeric>`', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?cb=Ab3xZq')
    expect(cleaned).toBe('https://x.com/p')
    expect(stripped).toEqual(['cb'])
  })

  it('keeps `t=2` (numeric, but not timestamp-shaped)', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?t=2')
    expect(cleaned).toBe('https://x.com/p?t=2')
    expect(stripped).toEqual([])
  })

  it('keeps `page=2` (not on the cache-buster list)', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?page=2')
    expect(cleaned).toBe('https://x.com/p?page=2')
    expect(stripped).toEqual([])
  })

  it('keeps `t=alllowercase` (looks meaningful, not a random token)', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?t=monthly')
    expect(cleaned).toBe('https://x.com/p?t=monthly')
    expect(stripped).toEqual([])
  })
})

describe('sanitizeUrl — mixed and edge cases', () => {
  it('keeps load-bearing params alongside transient ones', () => {
    const input = 'https://x.com/search?q=hello&utm_source=email&page=2&_gl=abc'
    const { cleaned, stripped } = sanitizeUrl(input)
    expect(cleaned).toBe('https://x.com/search?q=hello&page=2')
    expect(stripped.sort()).toEqual(['_gl', 'utm_source'])
  })

  it('drops the `?` when every param is transient', () => {
    const { cleaned } = sanitizeUrl('https://x.com/p?_gl=a&utm_source=b')
    expect(cleaned).toBe('https://x.com/p')
  })

  it('preserves the URL hash', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/p?_gl=abc#section-2')
    expect(cleaned).toBe('https://x.com/p#section-2')
    expect(stripped).toEqual(['_gl'])
  })

  it('handles relative URLs and preserves the relative shape', () => {
    const { cleaned, stripped } = sanitizeUrl('/dashboard?utm_source=x&id=42')
    expect(cleaned).toBe('/dashboard?id=42')
    expect(stripped).toEqual(['utm_source'])
  })

  it('returns input unchanged when there are no params', () => {
    const { cleaned, stripped } = sanitizeUrl('https://x.com/login')
    expect(cleaned).toBe('https://x.com/login')
    expect(stripped).toEqual([])
  })

  it('returns input unchanged for unparseable junk', () => {
    const { cleaned, stripped } = sanitizeUrl('not a url at all')
    expect(cleaned).toBe('not a url at all')
    expect(stripped).toEqual([])
  })

  it('leaves non-http schemes alone (no params to strip)', () => {
    const { cleaned, stripped } = sanitizeUrl('mailto:hello@example.com')
    expect(cleaned).toBe('mailto:hello@example.com')
    expect(stripped).toEqual([])
  })
})

describe('sanitizeGotoLiterals — page.goto rewriting', () => {
  it('rewrites a single-quoted page.goto literal', () => {
    const input = `await page.goto('https://app.g2xchange.com/login?_gl=1*8pv9ul')`
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(`await page.goto('https://app.g2xchange.com/login')`)
    expect(events).toHaveLength(1)
    expect(events[0].call).toBe('page.goto')
    expect(events[0].stripped).toEqual(['_gl'])
  })

  it('rewrites a double-quoted page.goto literal', () => {
    const input = `await page.goto("https://x.com/p?utm_source=email&q=hi")`
    const { source } = sanitizeGotoLiterals(input)
    expect(source).toBe(`await page.goto("https://x.com/p?q=hi")`)
  })

  it('leaves a clean page.goto unchanged and emits no events', () => {
    const input = `await page.goto('https://x.com/login')`
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(input)
    expect(events).toEqual([])
  })

  it('rewrites multiple goto calls in one source', () => {
    const input = [
      `await page.goto('https://a.com/?_gl=1');`,
      `await page.locator('input').fill('hi');`,
      `await page.goto('https://b.com/?utm_source=email&q=ok');`,
    ].join('\n')
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toContain(`page.goto('https://a.com/')`)
    expect(source).toContain(`page.goto('https://b.com/?q=ok')`)
    expect(events).toHaveLength(2)
  })

  it('does not touch template literal goto calls', () => {
    const input = 'await page.goto(`${baseUrl}/login?_gl=abc`)'
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(input)
    expect(events).toEqual([])
  })

  it('does not touch waitForURL regex matchers', () => {
    const input = 'await page.waitForURL(/login\\?_gl=/)'
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(input)
    expect(events).toEqual([])
  })
})

describe('sanitizeGotoLiterals — expect(page).toHaveURL rewriting', () => {
  it('rewrites a toHaveURL string literal', () => {
    const input = `await expect(page).toHaveURL('https://x.com/dashboard?gclid=abc');`
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(`await expect(page).toHaveURL('https://x.com/dashboard');`)
    expect(events).toHaveLength(1)
    expect(events[0].call).toBe('expect(page).toHaveURL')
    expect(events[0].stripped).toEqual(['gclid'])
  })

  it('does not touch toHaveURL regex matchers', () => {
    const input = `await expect(page).toHaveURL(/dashboard/)`
    const { source, events } = sanitizeGotoLiterals(input)
    expect(source).toBe(input)
    expect(events).toEqual([])
  })
})
