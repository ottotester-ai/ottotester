/**
 * The sign-in lookup must agree with the plugin about which connection
 * an address belongs to.
 *
 * If our rule is narrower, the screen stays silent for someone whose
 * sign-in would have worked. If it is wider, the screen offers a button
 * that then fails at the plugin. Either way the customer sees a broken
 * product, so the rule is copied deliberately and pinned here against
 * the shape the installed plugin implements: lowercase, trim, a
 * connection's domain may be a comma-separated list, and an address
 * matches an entry exactly or as a subdomain of it.
 */
import { describe, it, expect } from 'vitest'
import { domainCandidates, domainMatchesConnection, emailDomain } from '../sso.js'

describe('pulling the domain out of what someone typed', () => {
  it('reads an ordinary address', () => {
    expect(emailDomain('dana@acme.com')).toBe('acme.com')
  })

  it('lowercases and trims, because the sign-in box is free text', () => {
    expect(emailDomain('  Dana@ACME.com  ')).toBe('acme.com')
  })

  it.each([
    ['no at sign', 'dana.acme.com'],
    ['nothing before the at sign', '@acme.com'],
    ['nothing after it', 'dana@'],
    ['two at signs', 'dana@acme@com'],
    ['not an address at all', ''],
  ])('returns nothing for %s', (_label, input) => {
    expect(emailDomain(input)).toBeNull()
  })

  it('refuses a pasted URL rather than matching on part of it', () => {
    // The field accepts free text, and a value with a slash or colon is
    // someone pasting a link, not an address to route.
    expect(emailDomain('dana@acme.com/path')).toBeNull()
    expect(emailDomain('dana@acme.com:8080')).toBeNull()
  })

  it('is not fooled by a non-string', () => {
    expect(emailDomain(undefined)).toBeNull()
    expect(emailDomain(42)).toBeNull()
  })
})

describe('matching an address against a connection', () => {
  it('matches the domain exactly', () => {
    expect(domainMatchesConnection('acme.com', 'acme.com')).toBe(true)
  })

  it('matches a subdomain of it', () => {
    expect(domainMatchesConnection('eu.acme.com', 'acme.com')).toBe(true)
  })

  it('does not match a domain that merely ends the same way', () => {
    // `notacme.com` ends with `acme.com` as a string. Treating that as a
    // match would route another company's people to this customer's
    // identity provider.
    expect(domainMatchesConnection('notacme.com', 'acme.com')).toBe(false)
  })

  it('handles a connection covering several domains', () => {
    const domains = 'acme.com, acme.co.uk'
    expect(domainMatchesConnection('acme.co.uk', domains)).toBe(true)
    expect(domainMatchesConnection('mail.acme.co.uk', domains)).toBe(true)
    expect(domainMatchesConnection('other.com', domains)).toBe(false)
  })

  it('ignores case and stray whitespace on both sides', () => {
    expect(domainMatchesConnection(' ACME.com ', '  Acme.COM ')).toBe(true)
  })

  it('matches nothing when the address has no domain', () => {
    expect(domainMatchesConnection('', 'acme.com')).toBe(false)
  })

  it('matches nothing when the connection lists no domain', () => {
    expect(domainMatchesConnection('acme.com', '')).toBe(false)
    expect(domainMatchesConnection('acme.com', ' , , ')).toBe(false)
  })
})

/**
 * The query narrows by candidate domain so a public, unauthenticated
 * endpoint does not read every connection in the system per request.
 * The predicate above still decides; these only bound what is fetched,
 * so the danger is a candidate list that MISSES a domain that should
 * have matched.
 */
describe('narrowing the lookup before it reaches the database', () => {
  it('offers the domain itself and each parent', () => {
    expect(domainCandidates('eu.mail.acme.com')).toEqual([
      'eu.mail.acme.com',
      'mail.acme.com',
      'acme.com',
    ])
  })

  it('offers the domain itself when it has no parent worth asking about', () => {
    expect(domainCandidates('acme.com')).toEqual(['acme.com'])
  })

  it('never offers a bare public suffix', () => {
    // `com` would match every .com connection in the database at once.
    expect(domainCandidates('acme.com')).not.toContain('com')
    expect(domainCandidates('com')).toEqual([])
  })

  it('covers every domain the match rule would accept', () => {
    // The guarantee that makes narrowing safe: if the predicate says an
    // address matches a connection, that connection's domain is in the
    // candidate list, so the query would have fetched it.
    const address = 'eu.acme.com'
    const candidates = domainCandidates(address)
    for (const registered of ['eu.acme.com', 'acme.com']) {
      expect(domainMatchesConnection(address, registered)).toBe(true)
      expect(candidates).toContain(registered)
    }
  })
})
