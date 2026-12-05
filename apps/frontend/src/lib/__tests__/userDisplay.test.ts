/**
 * The name → email → id fallback.
 *
 * The cases that matter are the degraded ones. The server's lookup is
 * fail-soft: it omits users it cannot resolve and returns `{}` outright
 * on a database failure, so "no entry for this id" is a normal input
 * here, not an edge case. Every one of these must still produce
 * something renderable.
 */
import { describe, expect, it } from 'vitest'
import { isUserResolved, userDisplayName, userDisplaySecondary } from '@/lib/userDisplay'

const MAP = {
  'u-full': { name: 'Ada Lovelace', email: 'ada@x.io' },
  'u-email-only': { email: 'grace@x.io' },
  'u-blank-name': { name: '   ', email: 'blank@x.io' },
  'u-empty': {},
}

describe('userDisplayName', () => {
  it('prefers the name', () => {
    expect(userDisplayName(MAP, 'u-full')).toBe('Ada Lovelace')
  })

  it('falls back to the email when there is no name', () => {
    expect(userDisplayName(MAP, 'u-email-only')).toBe('grace@x.io')
  })

  it('treats a whitespace-only name as absent', () => {
    // A blank name must not render as an empty cell.
    expect(userDisplayName(MAP, 'u-blank-name')).toBe('blank@x.io')
  })

  it('falls back to the id when the entry has neither', () => {
    expect(userDisplayName(MAP, 'u-empty')).toBe('u-empty')
  })

  it('falls back to the id when the user is missing from the map', () => {
    // The deleted-account case.
    expect(userDisplayName(MAP, 'u-unknown')).toBe('u-unknown')
  })

  it('falls back to the id when the whole map failed to load', () => {
    // resolveUsersByIds returned {} — or the field was absent entirely.
    expect(userDisplayName({}, 'u-full')).toBe('u-full')
    expect(userDisplayName(undefined, 'u-full')).toBe('u-full')
  })
})

describe('userDisplaySecondary', () => {
  it('returns the email only when a name is already the primary label', () => {
    expect(userDisplaySecondary(MAP, 'u-full')).toBe('ada@x.io')
  })

  it('returns null when the email is already the primary label', () => {
    // Otherwise the email would render twice on the same row.
    expect(userDisplaySecondary(MAP, 'u-email-only')).toBeNull()
  })

  it('returns null for unresolved users', () => {
    expect(userDisplaySecondary(MAP, 'u-unknown')).toBeNull()
    expect(userDisplaySecondary(undefined, 'u-full')).toBeNull()
  })
})

describe('isUserResolved', () => {
  it('is true when a name or email is available', () => {
    expect(isUserResolved(MAP, 'u-full')).toBe(true)
    expect(isUserResolved(MAP, 'u-email-only')).toBe(true)
  })

  it('is false when the label would just be the id again', () => {
    expect(isUserResolved(MAP, 'u-unknown')).toBe(false)
    expect(isUserResolved(MAP, 'u-empty')).toBe(false)
    expect(isUserResolved(undefined, 'u-full')).toBe(false)
  })
})
