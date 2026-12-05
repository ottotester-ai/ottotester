/**
 * Preflight unit test for `findMissingCredentialsForRoles`. The
 * function is pure — it takes test cases + the
 * agent-phase authEnv map and reports which test cases reference a
 * role without credentials in that env. Catches the bug class where
 * a regular test points at a role whose credential row never made it
 * into `composeCredentialEnv`'s output — without the preflight, the
 * generator agent invokes the MCP server, the fixture spec runs, and
 * `assertCredentialEnv` fails with "Visible AUTH_* keys: (none)".
 */
import { describe, it, expect } from 'vitest'
import { findMissingCredentialsForRoles, getEnvKey } from '../runtime.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

function makeRegularTest(overrides: Partial<TestCaseRow> & { _id: string; name: string; role?: string }): TestCaseRow {
  return {
    type: 'test',
    dependencies: [],
    ...overrides,
  } as TestCaseRow
}

const subscriberAuthEnv: Record<string, string> = {
  [getEnvKey('Subscriber', 'USERNAME')]: 'sub@example.com',
  [getEnvKey('Subscriber', 'PASSWORD')]: 'redacted',
}
const adminAuthEnv: Record<string, string> = {
  [getEnvKey('Admin', 'TOKEN')]: 'redacted',
}
const bothRolesAuthEnv = { ...subscriberAuthEnv, ...adminAuthEnv }

describe('findMissingCredentialsForRoles', () => {
  it('returns empty when every regular test\'s role has credentials in authEnv', () => {
    const tc = makeRegularTest({
      _id: 'tc-filter',
      name: 'Subscriber filter',
      role: 'Subscriber',
    })
    const missing = findMissingCredentialsForRoles([tc], subscriberAuthEnv)
    expect(missing).toEqual([])
  })

  it('reports a test case whose role lacks credentials (the regression case)', () => {
    const tc = makeRegularTest({
      _id: 'tc-filter',
      name: 'Subscriber filter',
      role: 'Subscriber',
    })
    // authEnv has admin keys but not subscriber.
    const missing = findMissingCredentialsForRoles([tc], adminAuthEnv)
    expect(missing).toEqual([
      { testCaseId: 'tc-filter', testCaseName: 'Subscriber filter', role: 'Subscriber' },
    ])
  })

  it('accepts a role with only TOKEN populated (API-key auth shape)', () => {
    const tc = makeRegularTest({
      _id: 'tc-api',
      name: 'Admin API behavior',
      role: 'Admin',
    })
    // Admin authEnv has only TOKEN, no USERNAME — should still pass.
    const missing = findMissingCredentialsForRoles([tc], adminAuthEnv)
    expect(missing).toEqual([])
  })

  it('reports missing when authEnv has unrelated AUTH_* keys but not the test case\'s role', () => {
    const tc = makeRegularTest({
      _id: 'tc-vendor',
      name: 'Vendor flow',
      role: 'Vendor',
    })
    const missing = findMissingCredentialsForRoles([tc], bothRolesAuthEnv)
    expect(missing).toEqual([
      { testCaseId: 'tc-vendor', testCaseName: 'Vendor flow', role: 'Vendor' },
    ])
  })

  it('skips fixture-typed test cases (defensive — the planner already gates fixture creation on credentials)', () => {
    const fixtureTc = {
      _id: 'fixture-login',
      name: 'Login as Subscriber',
      type: 'fixture',
      role: 'Subscriber',
    } as TestCaseRow
    // Even with an empty authEnv, the fixture itself isn't reported.
    const missing = findMissingCredentialsForRoles([fixtureTc], {})
    expect(missing).toEqual([])
  })

  it('skips test cases with no role (unauthenticated tests don\'t need credentials)', () => {
    const tc = makeRegularTest({
      _id: 'tc-public',
      name: 'Public landing renders',
    })
    const missing = findMissingCredentialsForRoles([tc], {})
    expect(missing).toEqual([])
  })

  it('returns one entry per problem test case (multiple roles, mixed)', () => {
    const tc1 = makeRegularTest({ _id: 'a', name: 'A', role: 'Subscriber' })
    const tc2 = makeRegularTest({ _id: 'b', name: 'B', role: 'Vendor' })
    const tc3 = makeRegularTest({ _id: 'c', name: 'C', role: 'Subscriber' })
    const missing = findMissingCredentialsForRoles([tc1, tc2, tc3], subscriberAuthEnv)
    // Only the Vendor case is reported.
    expect(missing).toEqual([
      { testCaseId: 'b', testCaseName: 'B', role: 'Vendor' },
    ])
  })

  it('honors envSafe role normalization (case-folding, non-alphanumeric → underscore)', () => {
    // Role with mixed case + non-alphanumerics should look up via the
    // same getEnvKey transform as composeCredentialEnv used to emit it.
    const tc = makeRegularTest({
      _id: 'tc-pro',
      name: 'Pro user flow',
      role: 'pro-user',
    })
    const env = { [getEnvKey('pro-user', 'USERNAME')]: 'pro@example.com' }
    const missing = findMissingCredentialsForRoles([tc], env)
    expect(missing).toEqual([])
  })

  // A safety net: a "no login" word with no saved credential is a signed-out
  // test, not a missing sign-in. This un-ensnares rows stored before the
  // shred-seam guard (e.g. a test already blocked as role="anonymous").
  describe('no-login role belt', () => {
    it('does NOT report a credential-less no-login role (would have blocked before)', () => {
      for (const word of ['anonymous', 'Guest', 'public', 'signed-out', 'no auth']) {
        const tc = makeRegularTest({ _id: `tc-${word}`, name: `Public ${word}`, role: word })
        expect(findMissingCredentialsForRoles([tc], {}), `role=${word}`).toEqual([])
      }
    })

    it('STILL reports a real role with no credential (the guard stays intact)', () => {
      const tc = makeRegularTest({ _id: 'tc-vendor', name: 'Vendor flow', role: 'Vendor' })
      expect(findMissingCredentialsForRoles([tc], {})).toEqual([
        { testCaseId: 'tc-vendor', testCaseName: 'Vendor flow', role: 'Vendor' },
      ])
    })

    it('STILL reports the deliberately-excluded words (user/default are not no-login)', () => {
      const tc = makeRegularTest({ _id: 'tc-user', name: 'User flow', role: 'user' })
      expect(findMissingCredentialsForRoles([tc], {})).toEqual([
        { testCaseId: 'tc-user', testCaseName: 'User flow', role: 'user' },
      ])
    })
  })
})
