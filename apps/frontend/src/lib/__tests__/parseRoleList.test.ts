/**
 * Splitting a saved login's role box into its roles.
 *
 * The parser lives in the shared package so the Credentials screen's labels
 * and the server's save split one text the same way; it is pinned here,
 * where the screen uses it.
 */
import { describe, it, expect } from 'vitest'
import { parseRoleList, foldRoleName, describeSavedLogin, duplicateRoleMessage, loginUseWording } from '@ottotester/shared-types'

describe('parseRoleList', () => {
  it('splits on commas and on semicolons', () => {
    expect(parseRoleList('Admin, Member')).toEqual(['Admin', 'Member'])
    expect(parseRoleList('Admin; Member')).toEqual(['Admin', 'Member'])
    expect(parseRoleList('Admin, Member; Reviewer')).toEqual(['Admin', 'Member', 'Reviewer'])
  })

  it('trims each name and keeps spaces inside it', () => {
    expect(parseRoleList('  Workspace Admin ;  Workspace Member  ')).toEqual(['Workspace Admin', 'Workspace Member'])
  })

  it('drops empty names, including from a trailing separator being typed', () => {
    expect(parseRoleList('Admin, ')).toEqual(['Admin'])
    expect(parseRoleList(',;, ')).toEqual([])
    expect(parseRoleList('')).toEqual([])
    expect(parseRoleList(undefined)).toEqual([])
  })

  it('drops a repeat that differs only in capitals or spaces, keeping the first spelling', () => {
    expect(parseRoleList('Admin, admin ,ADMIN, Member')).toEqual(['Admin', 'Member'])
  })

  it('keeps a single name whole', () => {
    expect(parseRoleList('Workspace Admin')).toEqual(['Workspace Admin'])
  })
})

describe('the role rules the screen and the server share', () => {
  it('folds a role name the way matching compares it', () => {
    expect(foldRoleName('  Workspace Admin ')).toBe('workspace admin')
    expect(foldRoleName(undefined)).toBe('')
  })

  it('names a saved login by its display name, else its roles, else its username', () => {
    expect(describeSavedLogin({ label: ' Ops ', roles: ['Admin'], steps: [{ username: 'a@example.com' }] })).toBe('Ops')
    expect(describeSavedLogin({ roles: ['Admin', 'Reviewer'], steps: [] })).toBe('Admin, Reviewer')
    expect(describeSavedLogin({ roles: [], steps: [{ username: 'a@example.com' }] })).toBe('a@example.com')
    expect(describeSavedLogin({ roles: [], steps: [] })).toBe('another credential')
  })

  it('words the duplicate-role refusal once', () => {
    expect(duplicateRoleMessage(' Admin ', 'Ops')).toEqual({
      title: '"Admin" is already a role on the credential "Ops"',
      detail: 'A role can be on only one credential in this variant. Remove it from one of them, then save.',
    })
  })

  it('counts who still signs in with a login, with a verb that agrees', () => {
    expect(loginUseWording({ tests: 6, signInSteps: 1 })).toEqual({ who: '6 tests and 1 sign-in step', verb: 'sign' })
    expect(loginUseWording({ tests: 1, signInSteps: 0 })).toEqual({ who: '1 test', verb: 'signs' })
    expect(loginUseWording({ tests: 0, signInSteps: 2 })).toEqual({ who: '2 sign-in steps', verb: 'sign' })
    expect(loginUseWording({ tests: 0, signInSteps: 0 })).toBeNull()
  })
})
