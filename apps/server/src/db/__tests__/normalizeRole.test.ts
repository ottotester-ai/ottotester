/**
 * Unit tests for the shared role-key normalizer.
 *
 * `normalizeRole` is the single canonical fold used by every credential /
 * fixture / role-tagged-test lookup. These pin the exact contract the join
 * relies on: case folded, leading/trailing whitespace trimmed, INTERNAL
 * whitespace preserved (so `Power User` ≠ `Power  User`).
 */
import { describe, it, expect } from 'vitest'
import { normalizeRole, ROLE_KEY_COLLATION, noLoginRoleKey, isNoLoginRole, NO_LOGIN_ROLE_KEYS } from '../normalizeRole.js'

describe('normalizeRole', () => {
  it('folds case', () => {
    expect(normalizeRole('Applicant')).toBe('applicant')
    expect(normalizeRole('APPLICANT')).toBe('applicant')
    expect(normalizeRole('aPPLICANT')).toBe('applicant')
  })

  it('trims leading and trailing whitespace', () => {
    expect(normalizeRole(' Applicant ')).toBe('applicant')
    expect(normalizeRole('\tAdmin\n')).toBe('admin')
    expect(normalizeRole('   power user   ')).toBe('power user')
  })

  it('preserves INTERNAL whitespace (significant)', () => {
    expect(normalizeRole('Power User')).toBe('power user')
    // A double internal space is a DIFFERENT role from a single space.
    expect(normalizeRole('Power  User')).toBe('power  user')
    expect(normalizeRole('Power User')).not.toBe(normalizeRole('Power  User'))
  })

  it('a case/whitespace-only variant folds to the same key', () => {
    const key = normalizeRole('Applicant')
    for (const variant of ['applicant', 'APPLICANT', ' Applicant ', '\tApplicant\t']) {
      expect(normalizeRole(variant)).toBe(key)
    }
  })

  it('treats nullish and blank as the empty key', () => {
    expect(normalizeRole(undefined)).toBe('')
    expect(normalizeRole(null)).toBe('')
    expect(normalizeRole('')).toBe('')
    expect(normalizeRole('   ')).toBe('')
  })

  it('exposes a strength-2 (case-insensitive, accent-sensitive) collation', () => {
    expect(ROLE_KEY_COLLATION.locale).toBe('en')
    expect(ROLE_KEY_COLLATION.strength).toBe(2)
  })
})

describe('no-login role vocabulary', () => {
  it('noLoginRoleKey folds case, trims, and strips spaces/hyphens', () => {
    expect(noLoginRoleKey(' Anonymous ')).toBe('anonymous')
    expect(noLoginRoleKey('Signed-Out')).toBe('signedout')
    expect(noLoginRoleKey('signed out')).toBe('signedout')
    expect(noLoginRoleKey('SIGNED  OUT')).toBe('signedout')
    expect(noLoginRoleKey('not-logged-in')).toBe('notloggedin')
    expect(noLoginRoleKey(undefined)).toBe('')
    expect(noLoginRoleKey(null)).toBe('')
  })

  it('is DISTINCT from normalizeRole — it strips internal whitespace that the join key keeps', () => {
    // This is the whole reason it is a separate key: normalizeRole must
    // keep internal whitespace significant for the credential/fixture join.
    expect(normalizeRole('signed out')).toBe('signed out')
    expect(noLoginRoleKey('signed out')).toBe('signedout')
    expect(normalizeRole('signed out')).not.toBe(noLoginRoleKey('signed out'))
  })

  it('isNoLoginRole recognizes every reserved word and phrase spelling', () => {
    for (const word of [
      'anonymous', 'Anonymous', ' ANON ', 'guest', 'public', 'visitor',
      'none', 'unauthenticated', 'unauthed',
      'signed out', 'signed-out', 'signedout',
      'logged out', 'not logged in', 'not signed in', 'no login', 'no auth',
    ]) {
      expect(isNoLoginRole(word)).toBe(true)
    }
  })

  it('isNoLoginRole is false for real roles and the deliberately-excluded words', () => {
    for (const role of ['Applicant', 'Admin', 'Subscriber', 'Power User', 'user', 'User', 'default', 'Default', '']) {
      expect(isNoLoginRole(role)).toBe(false)
    }
  })

  it('excludes `user` and `default` from the key set (they read like real roles)', () => {
    expect(NO_LOGIN_ROLE_KEYS.has('user')).toBe(false)
    expect(NO_LOGIN_ROLE_KEYS.has('default')).toBe(false)
    expect(NO_LOGIN_ROLE_KEYS.has('anonymous')).toBe(true)
  })
})
