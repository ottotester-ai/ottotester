/**
 * A saved login's fixed key, and the one match from a role name to a login.
 *
 * The key is what keeps a renamed role from cutting tests loose: tests,
 * sign-in steps and every file and setting name hold it, so it must be set
 * once and never move. These pin who decides it on a save, and that a test
 * holding the key and an agent passing the current name reach one login.
 */
import { describe, it, expect } from 'vitest'
import { assignLoginKeys } from '../credentialsRepository.js'
import { findCredentialForRole, loginKeyFor, loginSettingStem } from '@server/db/normalizeRole.js'
import { composeCredentialEnv, findFixtureRequirementViolations, findMissingCredentialsForRoles, getEnvKey } from '@server/application/fixtures/runtime.js'
import { fixtureFilename, pickLibraryBoundCredentials, substituteRolePlaceholders } from '@server/application/fixtures/librarySelector.js'
import type { ICredential } from '@server/db/models/TestData.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

/** A login for these tests. `role` is a shorthand for a login with that
 * one role, as every login had before lists. */
const login = ({ role, ...over }: Partial<ICredential> & { id: string; role?: string }): ICredential => ({
  steps: [{ name: 'default', method: 'basic', username: 'u', password: 'p' }],
  roles: role !== undefined ? [role] : [],
  ...over,
}) as ICredential

describe('findCredentialForRole', () => {
  const renamed = login({ id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin' })
  const other = login({ id: 'b', role: 'Member', key: 'Member' })

  it('finds a login by its fixed key, so a test holding the key finds it after a rename', () => {
    expect(findCredentialForRole([renamed, other], 'wrokspace admin')?.id).toBe('a')
  })

  it('finds a login by its current name too, so an agent passing that name finds it', () => {
    expect(findCredentialForRole([renamed, other], ' Workspace Admin ')?.id).toBe('a')
  })

  it('finds nothing for an empty or unknown name', () => {
    expect(findCredentialForRole([renamed], '')).toBeUndefined()
    expect(findCredentialForRole([renamed], 'Guest')).toBeUndefined()
  })

  it("falls back to the role for a login saved before keys existed", () => {
    expect(loginKeyFor({ roles: [' Admin '] })).toBe('Admin')
    expect(findCredentialForRole([login({ id: 'c', role: 'Admin' })], 'admin')?.id).toBe('c')
  })
})

describe('assignLoginKeys', () => {
  it('keeps a login\'s key when its role is renamed, and ignores any key the caller sends', () => {
    const before = [login({ id: 'a', role: 'Wrokspace Admin', key: 'Wrokspace Admin' })]
    const result = assignLoginKeys(before, [login({ id: 'a', role: 'Workspace Admin', key: 'Something Else' })])
    expect(result).toEqual({ credentials: [expect.objectContaining({ id: 'a', roles: ['Workspace Admin'], key: 'Wrokspace Admin' })] })
  })

  it('gives a login saved before keys existed its previous role name, not the new one', () => {
    const before = [login({ id: 'a', role: 'Wrokspace Admin' })]
    const result = assignLoginKeys(before, [login({ id: 'a', role: 'Workspace Admin' })])
    expect(result).toEqual({ credentials: [expect.objectContaining({ key: 'Wrokspace Admin' })] })
  })

  it('gives a new login its first role name as its key', () => {
    const result = assignLoginKeys([], [login({ id: 'n', role: ' Reviewer ' })])
    expect(result).toEqual({ credentials: [expect.objectContaining({ key: 'Reviewer' })] })
  })

  it('adds a number to a new key whose setting names another login already uses', () => {
    const before = [login({ id: 'a', role: 'Admin!', key: 'Admin!' })]
    const result = assignLoginKeys(before, [before[0]!, login({ id: 'n', role: 'Admin?' })])
    if ('error' in result) throw new Error(result.error)
    const added = result.credentials.find(c => c.id === 'n')!
    expect(added.key).toBe('Admin? 2')
    expect(loginSettingStem(added.key!)).not.toBe(loginSettingStem('Admin!'))
  })

  it('adds a number to a new key whose built-in helper file another login already uses', () => {
    const before = [login({ id: 'a', role: 'Admin A', key: 'Admin A' })]
    // Different setting names (ADMIN_A, ADMIN__A), one helper file (admin-a).
    expect(loginSettingStem('Admin--A')).not.toBe(loginSettingStem('Admin A'))
    expect(fixtureFilename('Admin--A')).toBe(fixtureFilename('Admin A'))

    const result = assignLoginKeys(before, [before[0]!, login({ id: 'n', role: 'Admin--A' })])
    if ('error' in result) throw new Error(result.error)
    const added = result.credentials.find(c => c.id === 'n')!
    expect(added.key).toBe('Admin--A 2')
    expect(fixtureFilename(added.key!)).not.toBe(fixtureFilename('Admin A'))
  })

  it("refuses a role name that another login's tests still hold as its key", () => {
    const before = [login({ id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin' })]
    const result = assignLoginKeys(before, [before[0]!, login({ id: 'n', role: 'Wrokspace Admin' })])
    expect(result).toEqual({ error: expect.stringContaining('still sign in as "Wrokspace Admin"') })
  })

  it('lets a login be renamed back to its own key', () => {
    const before = [login({ id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin' })]
    expect('credentials' in assignLoginKeys(before, [login({ id: 'a', role: 'Wrokspace Admin' })])).toBe(true)
  })

  it('refuses a save where two logins share one id, since tests are linked by it', () => {
    const result = assignLoginKeys([], [login({ id: 'a', role: 'Admin' }), login({ id: 'a', role: 'Member' })])
    expect(result).toEqual({ error: expect.stringContaining('same id') })
  })

  it('leaves a login with no role without a key until it gets one', () => {
    const result = assignLoginKeys([], [login({ id: 'n' })])
    expect(result).toEqual({ credentials: [expect.objectContaining({ id: 'n', key: undefined })] })
  })
})

describe('a login with several roles', () => {
  const shared = login({ id: 'a', roles: ['Workspace Admin', 'Workspace Member'], key: 'Workspace Admin' })
  const other = login({ id: 'b', roles: ['Reviewer'], key: 'Reviewer' })

  it('matches every role on the login, ignoring case and surrounding spaces', () => {
    expect(findCredentialForRole([shared, other], 'workspace admin')?.id).toBe('a')
    expect(findCredentialForRole([shared, other], ' Workspace Member ')?.id).toBe('a')
    expect(findCredentialForRole([shared, other], 'reviewer')?.id).toBe('b')
  })

  it('gives every role the same key, so they share one sign-in', () => {
    const admin = findCredentialForRole([shared], 'Workspace Admin')!
    const member = findCredentialForRole([shared], 'Workspace Member')!
    expect(loginKeyFor(admin)).toBe('Workspace Admin')
    expect(loginKeyFor(member)).toBe('Workspace Admin')
  })

  it("prefers a login's key over another login's listed role", () => {
    const keyed = login({ id: 'k', roles: ['Renamed'], key: 'Member' })
    const listing = login({ id: 'l', roles: ['Admin', 'Member'] })
    expect(findCredentialForRole([listing, keyed], 'member')?.id).toBe('k')
  })

  it('takes a new login\'s key from its first role', () => {
    const result = assignLoginKeys([], [login({ id: 'n', roles: ['Workspace Admin', 'Workspace Member'] })])
    expect(result).toEqual({ credentials: [expect.objectContaining({ key: 'Workspace Admin' })] })
  })

  it("refuses a second role equal to another login's key", () => {
    const before = [login({ id: 'a', roles: ['Workspace Admin'], key: 'Wrokspace Admin' })]
    const result = assignLoginKeys(before, [before[0]!, login({ id: 'n', roles: ['Reviewer', 'Wrokspace Admin'] })])
    expect(result).toEqual({ error: expect.stringContaining('Pick a different role name') })
  })
})

describe('a renamed role keeps its tests signing in', () => {
  it('names the settings from the key, which the test\'s role still matches', () => {
    const renamed = login({ id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin' })
    const env = composeCredentialEnv([renamed])
    expect(env).toHaveProperty('AUTH_WROKSPACE_ADMIN_USERNAME', 'u')
    expect(env).not.toHaveProperty('AUTH_WORKSPACE_ADMIN_USERNAME')

    const test = { _id: 't', name: 'Rename a team', role: 'Wrokspace Admin', type: 'test' } as TestCaseRow
    expect(findMissingCredentialsForRoles([test], env)).toEqual([])
  })
})

describe('built-in sign-in helpers follow the key too', () => {
  const renamed = login({
    id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin',
    loginFixtureBinding: { mode: 'library', libraryId: 'okta' },
  })

  it("installs a bound helper under the login's key, so its file and placeholders keep their names", () => {
    expect(pickLibraryBoundCredentials([renamed])).toEqual([{ role: 'Wrokspace Admin', libraryId: 'okta', libraryVersion: undefined }])
  })

  it('still finds the helper installed under the key when checking required details after a rename', () => {
    const auto = login({ id: 'a', role: 'Workspace Admin', key: 'Wrokspace Admin', loginFixtureBinding: { mode: 'auto' } })
    const violations = findFixtureRequirementViolations(
      [auto],
      new Map([['okta', { name: 'Okta', requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET'] as const }]]),
      new Map([['wrokspace admin', 'okta']]),
    )
    expect(violations).toEqual([expect.objectContaining({ role: 'Workspace Admin', fixtureName: 'Okta' })])
  })
})

describe('one formula for setting names', () => {
  it('names run settings and built-in helper placeholders with the same untrimmed formula', () => {
    expect(loginSettingStem(' Admin ')).toBe('_ADMIN_')
    expect(getEnvKey(' Admin ', 'USERNAME')).toBe('AUTH__ADMIN__USERNAME')
    expect(substituteRolePlaceholders('{{ROLE_UPPER}}', 'Admin!')).toBe(loginSettingStem('Admin!'))
  })

  it('trims an older padded key before checking a new login against it', () => {
    const before = [login({ id: 'a', role: 'Admin!', key: ' Admin! ' })]
    const result = assignLoginKeys(before, [before[0]!, login({ id: 'n', role: 'Admin?' })])
    if ('error' in result) throw new Error(result.error)
    expect(result.credentials.find(c => c.id === 'n')!.key).toBe('Admin? 2')
  })
})
