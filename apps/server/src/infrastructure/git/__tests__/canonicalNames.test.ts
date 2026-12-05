import { describe, it, expect } from 'vitest'
import { slugify, appRepoSlug, testCaseFileBase } from '@server/infrastructure/git/canonicalNames.js'

describe('canonicalNames.slugify', () => {
  it('lowercases and replaces non-alphanumerics with hyphens', () => {
    expect(slugify('PPubs / Patent Search')).toBe('ppubs-patent-search')
  })

  it('trims leading and trailing hyphens', () => {
    expect(slugify('  Marketing  ')).toBe('marketing')
    expect(slugify('!!Wow!!')).toBe('wow')
  })

  it('caps length at 60 characters', () => {
    const out = slugify('a'.repeat(120))
    expect(out.length).toBe(60)
  })

  it('falls back to "unnamed" on empty input', () => {
    expect(slugify('')).toBe('unnamed')
    expect(slugify('   ')).toBe('unnamed')
    expect(slugify('!!!!')).toBe('unnamed')
  })
})

describe('canonicalNames.appRepoSlug (v2 — id-only, rename-stable)', () => {
  it('composes the slug as <orgId8>-<appId8>', () => {
    expect(appRepoSlug({
      orgId: '61b3f2a8000000000000000000000000',
      appId: '7c4e9d3a-aaaa-bbbb-cccc-ddddeeeeffff',
    })).toBe('61b3f2a8-7c4e9d3a')
  })

  it('strips dashes from UUID-shaped ids and takes the first 8 hex chars', () => {
    expect(appRepoSlug({
      orgId: '00000000-1111-2222-3333-444444444444',
      appId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    })).toBe('00000000-aaaaaaaa')
  })

  it('uses the "noid" placeholder when an id is empty (degraded but still composable)', () => {
    expect(appRepoSlug({ orgId: '', appId: 'deadbeefdeadbeefdeadbeefdeadbeef' }))
      .toBe('noid-deadbeef')
    expect(appRepoSlug({ orgId: '61b3f2a8', appId: '' }))
      .toBe('61b3f2a8-noid')
  })

  it('is stable across renames — same id pair always produces the same slug', () => {
    // The whole point of v2: composition doesn't see names, so a
    // workspace / org / app rename cannot perturb the slug.
    const first = appRepoSlug({ orgId: 'abc12345', appId: 'def67890' })
    const second = appRepoSlug({ orgId: 'abc12345', appId: 'def67890' })
    expect(first).toBe(second)
    expect(first).toBe('abc12345-def67890')
  })
})

describe('canonicalNames.testCaseFileBase', () => {
  it('mirrors slugify rules', () => {
    expect(testCaseFileBase('Login: happy path')).toBe('login-happy-path')
  })
})
