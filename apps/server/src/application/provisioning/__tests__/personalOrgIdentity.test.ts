/**
 * Unit tests for the personal-org name + slug derivation.
 * Pure functions — no DB. The slug's determinism + collision-proofing
 * are the load-bearing properties (they make the provisioner idempotent),
 * so they're pinned explicitly.
 */
import { describe, expect, it } from 'vitest'

import { personalOrgName, personalOrgSlug, personalOrgSlugs } from '../personalOrgIdentity.js'

const UID = '64b7f0e2c1a9d4e5f6a7b8c9' // 24-hex ObjectId shape

describe('personalOrgName', () => {
  it('uses the signup name: "<Name>\'s Organization"', () => {
    expect(personalOrgName('Jane Doe', 'jane@x.com')).toBe("Jane Doe's Organization")
  })
  it('falls back to the email local-part, title-cased and split on separators', () => {
    expect(personalOrgName(null, 'jane.doe@x.com')).toBe("Jane Doe's Organization")
    expect(personalOrgName('', 'jane@x.com')).toBe("Jane's Organization")
    expect(personalOrgName(undefined, 'jane_doe@x.com')).toBe("Jane Doe's Organization")
  })
  it('trims whitespace-only names before falling back', () => {
    expect(personalOrgName('   ', 'sam@x.com')).toBe("Sam's Organization")
  })
  it('falls back to a non-possessive "My Organization" when nothing is usable', () => {
    expect(personalOrgName(null, '@x.com')).toBe('My Organization')
  })
})

describe('personalOrgSlugs', () => {
  it('tries the short slug first, then one with the whole user id', () => {
    expect(personalOrgSlugs('Jane Doe', 'jane@x.test', '6ada73ef61417a927058fc99')).toEqual([
      'jane-doe-6ada73ef',
      'jane-doe-6ada73ef61417a927058fc99',
    ])
  })
  it('gives two users made in the same second different full slugs', () => {
    const a = personalOrgSlugs('Jane Doe', 'a@x.test', '6ada73ef61417a927058fc92')
    const b = personalOrgSlugs('Jane Doe', 'b@x.test', '6ada73ef61417a927058fc99')
    expect(a[0]).toBe(b[0])
    expect(a[1]).not.toBe(b[1])
  })
  it('has one entry when the id is no longer than the short suffix', () => {
    expect(personalOrgSlugs('Jane', 'j@x.test', 'abc')).toEqual(['jane-abc'])
  })
})

describe('personalOrgSlug', () => {
  it('is slugify(base) + "-" + first 8 of the userId', () => {
    expect(personalOrgSlug('Jane Doe', 'jane@x.com', UID)).toBe('jane-doe-64b7f0e2')
  })
  it('is deterministic — same inputs, same slug (idempotency invariant)', () => {
    const a = personalOrgSlug('Jane Doe', 'jane@x.com', UID)
    const b = personalOrgSlug('Jane Doe', 'jane@x.com', UID)
    expect(a).toBe(b)
  })
  it('is collision-proof across same-named users via the userId suffix', () => {
    const u1 = personalOrgSlug('Jane Doe', 'a@x.com', '64b7f0e2c1a9d4e5f6a7b8c9')
    const u2 = personalOrgSlug('Jane Doe', 'a@x.com', 'aa11bb22cc33dd44ee55ff66')
    expect(u1).not.toBe(u2)
    expect(u1).toBe('jane-doe-64b7f0e2')
    expect(u2).toBe('jane-doe-aa11bb22')
  })
  it('works for UUID-shaped userIds too', () => {
    expect(personalOrgSlug('Sam', 'sam@x.com', '3f9a2b1c-dead-beef-0000-111122223333')).toBe(
      'sam-3f9a2b1c',
    )
  })
  it('falls back to an "org" slug base when the name/email yield no alphanumerics', () => {
    expect(personalOrgSlug(null, '@x.com', UID)).toBe('org-64b7f0e2')
  })
})
