/**
 * addressPolicy — which addresses a reference-doc link may reach.
 *
 * Pure tests of the order in `addressPolicy.ts`: what is refused under
 * every setting, what the Never read and Always allow lists do, what
 * only an address range can open, and how the internal-network choice
 * decides private addresses. Plus the list checker the Runtime Config
 * card's Save uses.
 */
import { describe, expect, it } from 'vitest'
import {
  APP_UNDER_TEST_POLICY,
  buildAddressPolicy,
  checkSiteList,
  DEFAULT_ADDRESS_POLICY,
  InvalidSiteListError,
  isAddressAllowed,
  isNameRefused,
  type AddressPolicyInput,
} from '../addressPolicy.js'

function policy(overrides: Partial<AddressPolicyInput> = {}) {
  return buildAddressPolicy({
    internalAddresses: 'blocked',
    alwaysAllow: [],
    neverRead: [],
    ...overrides,
  })
}

const INTERNAL_ALLOWED = policy({ internalAddresses: 'allowed' })

describe('the default policy (nothing set)', () => {
  it.each(['10.0.0.5', '172.16.0.1', '192.168.1.1', 'fd12::1', '127.0.0.1', '::1', '100.64.0.1', '198.18.0.1'])(
    'refuses %s',
    (ip) => {
      expect(isAddressAllowed(ip, ip, DEFAULT_ADDRESS_POLICY)).toBe(false)
    },
  )

  it.each(['8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('reads public %s', (ip) => {
    expect(isAddressAllowed(ip, ip, DEFAULT_ADDRESS_POLICY)).toBe(true)
  })

  it('refuses anything that is not an address', () => {
    expect(isAddressAllowed('wiki.corp.local', 'not-an-ip', DEFAULT_ADDRESS_POLICY)).toBe(false)
  })
})

describe('refused under every setting and list', () => {
  const OPENED = policy({
    internalAddresses: 'allowed',
    alwaysAllow: ['169.254.0.0/16', '0.0.0.0/0', '::/0', '*.metadata.test'],
  })

  it.each([
    '169.254.169.254',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '169.254.170.2',
    '100.100.100.200',
    'fd00:ec2::254',
    '0.0.0.0',
    '::',
    '224.0.0.1',
    '255.255.255.255',
    'ff02::1',
  ])('refuses %s even when every list and choice would allow it', (ip) => {
    expect(isAddressAllowed('x.metadata.test', ip, OPENED)).toBe(false)
  })
})

describe('the app under test', () => {
  // The app scan's rule: only the cloud metadata addresses are refused,
  // because the app under test usually lives on this machine, a private
  // address, a container name or 0.0.0.0.
  it.each([
    '169.254.169.254',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::a9fe:a9fe',
    '::169.254.169.254',
    '169.254.170.2',
    '::a9fe:aa02',
    '100.100.100.200',
    '::6464:64c8',
    'fd00:ec2::254',
  ])('refuses the cloud metadata address %s', (ip) => {
    expect(isAddressAllowed('app.test', ip, APP_UNDER_TEST_POLICY)).toBe(false)
  })

  it.each([
    '127.0.0.1',
    '::1',
    '0.0.0.0',
    '10.0.0.5',
    '172.17.0.2',
    '192.168.1.20',
    'fd12::1',
    '169.254.1.1',
    '100.64.0.1',
    '8.8.8.8',
  ])('reaches %s', (ip) => {
    expect(isAddressAllowed('app.test', ip, APP_UNDER_TEST_POLICY)).toBe(true)
  })

  it('refuses no name', () => {
    expect(isNameRefused('localhost', APP_UNDER_TEST_POLICY)).toBe(false)
  })
})

describe('"Public sites and your internal network"', () => {
  it.each(['10.0.0.5', '172.31.255.255', '192.168.0.10', 'fd12:3456::1', '::ffff:10.0.0.5'])(
    'reads private %s',
    (ip) => {
      expect(isAddressAllowed('wiki.corp.local', ip, INTERNAL_ALLOWED)).toBe(true)
    },
  )

  it.each(['127.0.0.1', '0.0.0.0', '::1', '169.254.1.1', 'fe80::1', '100.64.0.1', '198.18.0.1', '240.0.0.1'])(
    'still refuses %s, which is not part of the internal network',
    (ip) => {
      expect(isAddressAllowed(ip, ip, INTERNAL_ALLOWED)).toBe(false)
    },
  )
})

describe('Always allow', () => {
  it('reads listed names and ranges inside the network when only public sites are allowed', () => {
    const p = policy({ alwaysAllow: ['*.corp.local', '10.20.0.0/16'] })
    expect(isAddressAllowed('wiki.corp.local', '10.1.1.1', p)).toBe(true)
    expect(isAddressAllowed('10.20.1.9', '10.20.1.9', p)).toBe(true)
    expect(isAddressAllowed('10.30.0.1', '10.30.0.1', p)).toBe(false)
  })

  it('opens loopback only through an address range, never through a name', () => {
    expect(isAddressAllowed('wiki.corp.local', '127.0.0.1', policy({ alwaysAllow: ['wiki.corp.local'] }))).toBe(false)
    expect(
      isAddressAllowed('wiki.corp.local', '127.0.0.1', policy({ alwaysAllow: ['wiki.corp.local', '127.0.0.1/32'] })),
    ).toBe(true)
  })

  it('opens the other default-blocked ranges only through a range', () => {
    expect(isAddressAllowed('100.64.0.1', '100.64.0.1', policy({ alwaysAllow: ['100.64.0.0/10'] }))).toBe(true)
    expect(isAddressAllowed('198.18.0.1', '198.18.0.1', policy({ alwaysAllow: ['198.18.0.1'] }))).toBe(true)
  })

  it('matches * inside one part of a name, and *. at the start across any number of parts', () => {
    const mid = policy({ alwaysAllow: ['docs-*.corp.local'] })
    expect(isAddressAllowed('docs-hr.corp.local', '10.1.1.1', mid)).toBe(true)
    expect(isAddressAllowed('docs.hr.corp.local', '10.1.1.1', mid)).toBe(false)

    const lead = policy({ alwaysAllow: ['*.corp.local'] })
    expect(isAddressAllowed('docs.eng.corp.local', '10.1.1.1', lead)).toBe(true)
    expect(isAddressAllowed('corp.local.attacker.com', '10.1.1.1', lead)).toBe(false)
  })

  it('matches names without regard to case', () => {
    expect(isAddressAllowed('Wiki.Corp.Local', '10.1.1.1', policy({ alwaysAllow: ['wiki.corp.local'] }))).toBe(true)
  })
})

describe('Never read', () => {
  it('refuses a listed public site', () => {
    const p = policy({ neverRead: ['*.example.com'] })
    expect(isAddressAllowed('docs.example.com', '93.184.215.14', p)).toBe(false)
    expect(isNameRefused('docs.example.com', p)).toBe(true)
  })

  it('refuses a listed address range, public or internal', () => {
    const p = policy({ internalAddresses: 'allowed', neverRead: ['10.20.5.0/24', '8.8.8.8'] })
    expect(isAddressAllowed('hr.corp.local', '10.20.5.9', p)).toBe(false)
    expect(isAddressAllowed('8.8.8.8', '8.8.8.8', p)).toBe(false)
    expect(isAddressAllowed('wiki.corp.local', '10.20.6.9', p)).toBe(true)
  })

  it('refuses the same site written with the DNS root dot, for exact names and patterns', () => {
    const p = policy({ neverRead: ['hr.corp.local', '*.example.com'] })
    expect(isNameRefused('hr.corp.local.', p)).toBe(true)
    expect(isNameRefused('docs.example.com.', p)).toBe(true)
    expect(isAddressAllowed('docs.example.com.', '93.184.215.14', p)).toBe(false)
    expect(isAddressAllowed('HR.Corp.Local.', '8.8.8.8', p)).toBe(false)
  })

  it('wins over Always allow when a site is on both lists', () => {
    const p = policy({ alwaysAllow: ['hr.corp.local'], neverRead: ['hr.corp.local'] })
    expect(isAddressAllowed('hr.corp.local', '10.1.1.1', p)).toBe(false)
  })
})

describe('checkSiteList', () => {
  it('drops blank lines and lowercases what it keeps', () => {
    expect(checkSiteList(['Wiki.Corp.Local', '', '   ', '10.20.0.0/16', '*.Corp.Local'])).toEqual({
      ok: true,
      sites: ['wiki.corp.local', '10.20.0.0/16', '*.corp.local'],
    })
  })

  it('refuses a pasted link, naming the line without the password and suggesting the name', () => {
    const r = checkSiteList(['wiki.corp.local', '10.20.0.0/16', 'https://admin:s3cret@docs.corp.local/specs/login'])
    expect(r).toEqual({
      ok: false,
      problem: { line: 3, shown: 'https://docs.corp.local/specs/login', suggestedName: 'docs.corp.local' },
    })
  })

  it.each(['10.20.0.0/40', 'not a site', 'wiki.corp.local:8080', 'fe80::/129', '10.0.0.0/8/2'])(
    'refuses %s',
    (line) => {
      const r = checkSiteList([line])
      expect(r.ok).toBe(false)
    },
  )

  it('shows a line with a user and password but no scheme without them', () => {
    for (const line of ['admin:s3cret@docs.corp.local', 'admin:s3:cret@docs.corp.local']) {
      const r = checkSiteList([line])
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.problem.shown).toBe('docs.corp.local')
    }
  })

  it('handles a long line of colons quickly', () => {
    const started = Date.now()
    const r = checkSiteList([':'.repeat(20_000)])
    expect(r.ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(100)
  })

  it('cuts a long line to 60 characters', () => {
    const r = checkSiteList([`not a site ${'x'.repeat(100)}`])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem.shown).toHaveLength(60)
  })
})

describe('buildAddressPolicy', () => {
  it('refuses to build from a stored line that is not a site, instead of dropping it', () => {
    expect(() => policy({ neverRead: ['https://docs.corp.local/page'] })).toThrow(InvalidSiteListError)
  })
})
