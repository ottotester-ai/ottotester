/**
 * Auto-mode safety net for the fixture-required sign-in address.
 *
 * A `mode='auto'` credential can't pre-require fields at edit time (no
 * fixture is chosen until run time), so the guard for it is the existing
 * fail-fast preflight `findFixturesWithUnresolvableEntry`: a fixture-backed
 * role whose sign-in ENTRY url (`AUTH_<ROLE>_LOGIN_URL`) resolves from
 * neither the fixture plan's discovered `signInEntryUrl` nor the operator-
 * typed env is checkpointed BEFORE the agent runs — a plain message, not a
 * mid-run `assertCredentialEnv` failure. These lock that the preflight
 * covers the missing-LOGIN_URL case (no new parallel preflight).
 */
import { describe, it, expect } from 'vitest'
import { findFixturesWithUnresolvableEntry, getEnvKey } from '../runtime.js'
import type { TestCaseRow } from '@server/db/models/TestCase.js'

function fixtureCase(overrides: Partial<TestCaseRow> & { _id: string; name: string; role?: string }): TestCaseRow {
  return {
    type: 'fixture',
    sourceLibraryId: 'loginGov',
    dependencies: [],
    ...overrides,
  } as TestCaseRow
}

describe('findFixturesWithUnresolvableEntry — auto-mode LOGIN_URL guard', () => {
  it('flags a fixture-backed role whose LOGIN_URL resolves from neither source', () => {
    const tc = fixtureCase({ _id: 'fx-grantee', name: 'Sign in as grantee', role: 'grantee' })
    expect(findFixturesWithUnresolvableEntry([tc], {})).toEqual([
      { testCaseId: 'fx-grantee', testCaseName: 'Sign in as grantee', role: 'grantee' },
    ])
  })

  it('is satisfied by an operator-typed sign-in address in the env', () => {
    const tc = fixtureCase({ _id: 'fx-grantee', name: 'Sign in as grantee', role: 'grantee' })
    const env = { [getEnvKey('grantee', 'LOGIN_URL')]: 'https://secure.login.gov/' }
    expect(findFixturesWithUnresolvableEntry([tc], env)).toEqual([])
  })

  it('is satisfied by a discovered signInEntryUrl stamped on the fixture plan', () => {
    const tc = fixtureCase({
      _id: 'fx-grantee', name: 'Sign in as grantee', role: 'grantee',
      signInEntryUrl: 'https://app.example.gov/sign-in',
    })
    expect(findFixturesWithUnresolvableEntry([tc], {})).toEqual([])
  })

  it('only gates curated (sourceLibraryId) fixtures — a plain fixture is skipped', () => {
    const tc = fixtureCase({ _id: 'fx-plain', name: 'Plain login', role: 'grantee', sourceLibraryId: undefined })
    expect(findFixturesWithUnresolvableEntry([tc], {})).toEqual([])
  })

  it('is satisfied by a usable recording, with no address anywhere', () => {
    // AC 3 — a recorded sign-in path reaches the form on its own, so it stands
    // in for the sign-in address the preflight would otherwise demand.
    const tc = fixtureCase({
      _id: 'fx-grantee', name: 'Sign in as grantee', role: 'grantee',
      signInNavigation: {
        recordingId: 'rec-1',
        startUrl: 'https://app.example.gov/',
        steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
        providerKey: 'loginGov',
        capturedAt: new Date(),
        schemaVersion: 1,
      },
    })
    expect(findFixturesWithUnresolvableEntry([tc], {})).toEqual([])
  })

  it('still flags a role whose recording is stale (not usable) and has no address', () => {
    const tc = fixtureCase({
      _id: 'fx-grantee', name: 'Sign in as grantee', role: 'grantee',
      signInNavigation: {
        recordingId: 'rec-1',
        startUrl: 'https://app.example.gov/',
        steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
        providerKey: 'loginGov',
        capturedAt: new Date(),
        schemaVersion: 1,
        staleAt: new Date(), // marked stale by an earlier failed replay
      },
    })
    expect(findFixturesWithUnresolvableEntry([tc], {})).toEqual([
      { testCaseId: 'fx-grantee', testCaseName: 'Sign in as grantee', role: 'grantee' },
    ])
  })
})
