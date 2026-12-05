/**
 * Tests for the SystemFixture URL pattern matcher. Pattern correctness
 * is load-bearing: a wrong match copies a Login.gov template into a
 * variant that needs Okta (or vice versa), wasting a real login attempt.
 */
import { describe, it, expect } from 'vitest'
import { matchUrlPattern, pickMatchingFixture, urlHostPathEquals } from '@server/application/fixtures/urlMatcher.js'

describe('urlHostPathEquals — saved-login host+path matching', () => {
  it('matches identical host+path', () => {
    expect(urlHostPathEquals('https://app.example/login', 'https://app.example/login')).toBe(true)
  })
  it('ignores query and hash', () => {
    expect(urlHostPathEquals('https://app.example/login?redirect=%2Fhome', 'https://app.example/login')).toBe(true)
    expect(urlHostPathEquals('https://app.example/login#x', 'https://app.example/login')).toBe(true)
  })
  it('ignores host case and a trailing slash', () => {
    expect(urlHostPathEquals('https://APP.example/login/', 'https://app.example/login')).toBe(true)
  })
  it('distinguishes different paths', () => {
    expect(urlHostPathEquals('https://app.example/login', 'https://app.example/signin')).toBe(false)
  })
  it('distinguishes different hosts', () => {
    expect(urlHostPathEquals('https://app.example/login', 'https://other.example/login')).toBe(false)
  })
  it('distinguishes different ports on the same host', () => {
    expect(urlHostPathEquals('http://localhost:3000/login', 'http://localhost:8080/login')).toBe(false)
  })
  it('returns false for an unparseable URL', () => {
    expect(urlHostPathEquals('not a url', 'https://app.example/login')).toBe(false)
  })
})

describe('matchUrlPattern — true positives', () => {
  it('matches Login.gov sandbox subdomain via login.gov', () => {
    expect(matchUrlPattern('https://idp.int.identitysandbox.gov/', ['login.gov', 'identitysandbox.gov']))
      .toBe('identitysandbox.gov')
  })

  it('matches Login.gov prod subdomain', () => {
    expect(matchUrlPattern('https://secure.login.gov/sign_in', ['login.gov']))
      .toBe('login.gov')
  })

  it('matches at the apex domain', () => {
    expect(matchUrlPattern('https://login.gov/', ['login.gov'])).toBe('login.gov')
  })

  it('matches Okta cloud subdomain', () => {
    expect(matchUrlPattern('https://acme.okta.com/login', ['okta.com'])).toBe('okta.com')
  })

  it('returns the FIRST matching pattern (deterministic)', () => {
    expect(matchUrlPattern('https://idp.int.identitysandbox.gov/', ['identitysandbox.gov', 'gov']))
      .toBe('identitysandbox.gov')
  })

  it('case-insensitive on both URL and pattern', () => {
    expect(matchUrlPattern('https://IDP.INT.IdentitySandbox.gov/', ['IdentitySandbox.GOV']))
      .toBe('IdentitySandbox.GOV')
  })

  it('ignores path, query, hash — hostname-only match', () => {
    // Path 'login.gov' would match a naive substring matcher; ours must not.
    expect(matchUrlPattern('https://example.com/login.gov/redirect', ['login.gov'])).toBeNull()
  })
})

describe('matchUrlPattern — true negatives', () => {
  it('returns null for empty url', () => {
    expect(matchUrlPattern('', ['login.gov'])).toBeNull()
  })

  it('returns null for empty patterns', () => {
    expect(matchUrlPattern('https://login.gov/', [])).toBeNull()
  })

  it('returns null for unparseable url', () => {
    expect(matchUrlPattern('not-a-url', ['login.gov'])).toBeNull()
    expect(matchUrlPattern('://broken', ['login.gov'])).toBeNull()
  })

  it('does not match across hostname boundaries', () => {
    expect(matchUrlPattern('https://acme.com/', ['okta.com'])).toBeNull()
  })

  it('skips empty pattern entries', () => {
    expect(matchUrlPattern('https://login.gov/', ['', '   ', 'login.gov']))
      .toBe('login.gov')
  })

  it('does not false-positive on a confusing path', () => {
    // The pattern could conceivably appear in a query string or path on
    // an unrelated domain. Hostname-only matching prevents that.
    expect(matchUrlPattern('https://attack.com/?next=login.gov', ['login.gov']))
      .toBeNull()
  })

  it('does NOT match a look-alike host (the v2 fix)', () => {
    // v1 substring matching false-positived here: 'mylogin.govt.uk'
    // CONTAINS 'login.gov'. v2 subdomain-boundary matching rejects it —
    // the host neither equals nor is a dotted suffix of 'login.gov'.
    expect(matchUrlPattern('https://mylogin.govt.uk/sign_in', ['login.gov'])).toBeNull()
  })

  it('does NOT match when the pattern is only an embedded substring of a label', () => {
    expect(matchUrlPattern('https://notlogin.govvy.com/', ['login.gov'])).toBeNull()
  })
})

describe('pickMatchingFixture', () => {
  const fixtures = [
    { id: 'loginGov', urlPatterns: ['login.gov', 'identitysandbox.gov'] },
    { id: 'okta', urlPatterns: ['okta.com'] },
    { id: 'noopSmoke', urlPatterns: [] },
  ]

  it('returns the matched fixture key, pattern, and result shape', () => {
    const r = pickMatchingFixture(fixtures, 'https://idp.int.identitysandbox.gov/')
    expect(r?.fixtureKey).toBe('loginGov')
    expect(r?.matchedPattern).toBe('identitysandbox.gov')
    expect(r?.confidence).toBe('high')
    expect(r?.matchedOn).toBe('host')
    expect(r?.candidateUrl).toBe('https://idp.int.identitysandbox.gov/')
    expect(r?.reason).toContain('identitysandbox.gov')
  })

  it('returns the FIRST fixture that matches (catalog order = priority)', () => {
    // Hypothetical conflict: if two fixtures could match, first wins.
    const conflictFixtures = [
      { id: 'first', urlPatterns: ['gov'] },
      { id: 'second', urlPatterns: ['login.gov'] },
    ]
    const r = pickMatchingFixture(conflictFixtures, 'https://login.gov/')
    expect(r?.fixtureKey).toBe('first')
  })

  it('returns null when no fixture matches', () => {
    expect(pickMatchingFixture(fixtures, 'https://random-app.com/login')).toBeNull()
  })

  it('skips entries with empty urlPatterns', () => {
    // noopSmoke has [] patterns — should never auto-match.
    expect(pickMatchingFixture([{ id: 'noopSmoke', urlPatterns: [] }], 'https://anywhere.com/'))
      .toBeNull()
  })
})

describe('pickMatchingFixture — negative patterns (veto)', () => {
  const withNegatives = [
    {
      id: 'loginGov',
      urlPatterns: ['login.gov'],
      negativePatterns: ['/help', '/logout', '/sign_up', '/contact'],
    },
  ]

  it('still matches the real sign-in path', () => {
    const r = pickMatchingFixture(withNegatives, 'https://secure.login.gov/openid_connect/authorize')
    expect(r?.fixtureKey).toBe('loginGov')
  })

  it('vetoes a docs/help page on the IdP host', () => {
    expect(pickMatchingFixture(withNegatives, 'https://www.login.gov/help/')).toBeNull()
  })

  it('vetoes a logout path even though the host matches', () => {
    expect(pickMatchingFixture(withNegatives, 'https://secure.login.gov/logout')).toBeNull()
  })

  it('vetoes a signup path', () => {
    expect(pickMatchingFixture(withNegatives, 'https://secure.login.gov/sign_up/enter_email')).toBeNull()
  })

  it('a veto drops the candidate rather than returning a wrong match (Q4)', () => {
    // Host matched but path vetoed → null, never a downgraded match.
    const r = pickMatchingFixture(withNegatives, 'https://login.gov/contact')
    expect(r).toBeNull()
  })

  it('no negativePatterns → never vetoes (back-compat)', () => {
    const r = pickMatchingFixture([{ id: 'loginGov', urlPatterns: ['login.gov'] }], 'https://login.gov/logout')
    expect(r?.fixtureKey).toBe('loginGov')
  })
})
