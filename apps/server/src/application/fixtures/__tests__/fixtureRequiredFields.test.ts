/**
 * Save-time fixture-requirement guard. A `mode='library'`
 * credential must supply every field its bound sign-in helper declares in
 * `requiredFields`, so a credential can't be saved missing a field the
 * curated setup spec asserts on at run time (`AUTH_<ROLE>_<FIELD>`, no
 * fallback). These lock the pure decision logic — the metadata-driven,
 * provider-agnostic rule — without a live catalog or HTTP:
 *   - `findMissingRequiredCredentialFields` — the field → step mapping and
 *     the "blank counts as missing" presence check.
 *   - `findFixtureRequirementViolations` — the per-credential guard,
 *     including auto/none pass-through, stale/deleted bindings, and
 *     validating against the fixture's CURRENT `requiredFields`.
 */
import { describe, it, expect } from 'vitest'
import {
  findMissingRequiredCredentialFields,
  findFixtureRequirementViolations,
  resolveEffectiveFixtureId,
  type AuthCredentialField,
} from '../runtime.js'
import type { ICredential, ICredentialStep } from '@server/db/models/TestData.js'

function step(overrides: Partial<ICredentialStep> = {}): ICredentialStep {
  return { name: 'step-1', method: 'basic', ...overrides }
}

function libraryCred(libraryId: string, s: ICredentialStep, role = 'grantee'): ICredential {
  return {
    id: `cred-${role}`,
    roles: [role],
    steps: [s],
    loginFixtureBinding: { mode: 'library', libraryId, libraryVersion: 1 },
  }
}

describe('findMissingRequiredCredentialFields — field mapping + presence', () => {
  it('maps LOGIN_URL to the step loginUrl property and flags it when blank', () => {
    expect(findMissingRequiredCredentialFields(step({ username: 'a', password: 'b' }), ['LOGIN_URL']))
      .toEqual(['LOGIN_URL'])
  })

  it('clears LOGIN_URL once the loginUrl property is populated', () => {
    expect(
      findMissingRequiredCredentialFields(
        step({ username: 'a', password: 'b', loginUrl: 'https://idp.example.com/' }),
        ['LOGIN_URL'],
      ),
    ).toEqual([])
  })

  it('maps every field token to its step property', () => {
    const all: AuthCredentialField[] = ['USERNAME', 'PASSWORD', 'TOKEN', 'TOTP_SECRET', 'LOGIN_URL']
    expect(findMissingRequiredCredentialFields(step(), all)).toEqual(all)
    const filled = step({
      username: 'u', password: 'p', token: 't', totpSecret: 's', loginUrl: 'https://x/',
    })
    expect(findMissingRequiredCredentialFields(filled, all)).toEqual([])
  })

  it('treats whitespace-only values as blank', () => {
    expect(findMissingRequiredCredentialFields(step({ username: '   ', loginUrl: '  ' }), ['USERNAME', 'LOGIN_URL']))
      .toEqual(['USERNAME', 'LOGIN_URL'])
  })

  it('treats a missing step as every required field missing', () => {
    expect(findMissingRequiredCredentialFields(undefined, ['USERNAME', 'PASSWORD']))
      .toEqual(['USERNAME', 'PASSWORD'])
  })

  it('detects presence on already-encrypted bearer values (non-empty string)', () => {
    // The route validates the post-encryption payload; an encrypted secret
    // is a non-empty string, so "has a value" survives encryption.
    expect(
      findMissingRequiredCredentialFields(
        step({ username: 'u', password: 'enc:v1:Zm9vYmFy' }),
        ['USERNAME', 'PASSWORD'],
      ),
    ).toEqual([])
  })
})

describe('findFixtureRequirementViolations — per-credential save guard', () => {
  // A curated Login.gov-shaped fixture and a DIFFERENT (Okta-shaped) one,
  // both requiring LOGIN_URL — proving the rule keys off the fixture's own
  // metadata, not a hard-coded provider.
  const catalog = new Map<string, { name: string; requiredFields: readonly AuthCredentialField[] }>([
    ['loginGov', { name: 'Login.gov', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] }],
    ['okta', { name: 'Okta', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] }],
    ['basicIdp', { name: 'Basic IdP', requiredFields: ['USERNAME', 'PASSWORD'] }],
  ])

  it('flags a library credential missing LOGIN_URL', () => {
    const v = findFixtureRequirementViolations(
      [libraryCred('loginGov', step({ username: 'u', password: 'p' }))],
      catalog,
    )
    expect(v).toEqual([{ role: 'grantee', fixtureName: 'Login.gov', missing: ['LOGIN_URL'] }])
  })

  it('flags a DIFFERENT fixture that also requires LOGIN_URL (metadata-driven, not provider-special)', () => {
    const v = findFixtureRequirementViolations(
      [libraryCred('okta', step({ username: 'u', password: 'p' }), 'admin')],
      catalog,
    )
    expect(v).toEqual([{ role: 'admin', fixtureName: 'Okta', missing: ['LOGIN_URL'] }])
  })

  it('passes a fixture whose requiredFields omit LOGIN_URL when its fields are filled', () => {
    const v = findFixtureRequirementViolations(
      [libraryCred('basicIdp', step({ username: 'u', password: 'p' }))],
      catalog,
    )
    expect(v).toEqual([])
  })

  it('passes when the required LOGIN_URL is supplied', () => {
    const v = findFixtureRequirementViolations(
      [libraryCred('loginGov', step({ username: 'u', password: 'p', loginUrl: 'https://secure.login.gov/' }))],
      catalog,
    )
    expect(v).toEqual([])
  })

  it('ignores auto and none bindings (no fixture is chosen at edit time)', () => {
    const auto: ICredential = { id: 'a', roles: ['r'], steps: [step()], loginFixtureBinding: { mode: 'auto' } }
    const none: ICredential = { id: 'b', roles: ['r2'], steps: [step()], loginFixtureBinding: { mode: 'none' } }
    const unbound: ICredential = { id: 'c', roles: ['r3'], steps: [step()] }
    expect(findFixtureRequirementViolations([auto, none, unbound], catalog)).toEqual([])
  })

  it('skips a stale binding whose fixture is no longer in the catalog', () => {
    const v = findFixtureRequirementViolations(
      [libraryCred('deletedFixture', step({}))],
      catalog,
    )
    expect(v).toEqual([])
  })

  it('validates against the CURRENT catalog requiredFields — a bumped requirement is enforced', () => {
    // Stale-fixture criterion: the binding was stamped before LOGIN_URL was
    // required; the catalog now requires it. Editing the credential must
    // enforce today's requirement (a fresh run-time copy uses today's).
    const bumped = new Map(catalog)
    bumped.set('basicIdp', { name: 'Basic IdP', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] })
    const v = findFixtureRequirementViolations(
      [libraryCred('basicIdp', step({ username: 'u', password: 'p' }))],
      bumped,
    )
    expect(v).toEqual([{ role: 'grantee', fixtureName: 'Basic IdP', missing: ['LOGIN_URL'] }])
  })

  it('reports one violation per offending credential', () => {
    const v = findFixtureRequirementViolations(
      [
        libraryCred('loginGov', step({ username: 'u', password: 'p' }), 'grantee'),
        libraryCred('okta', step({ username: 'u', password: 'p', loginUrl: 'https://x/' }), 'admin'),
        libraryCred('okta', step({ username: 'u', password: 'p' }), 'reviewer'),
      ],
      catalog,
    )
    expect(v.map((x) => x.role)).toEqual(['grantee', 'reviewer'])
  })
})

describe('resolveEffectiveFixtureId — the helper that will actually run', () => {
  const installed = new Map([['grantee', 'loginGov']])

  it('uses the curated helper installed for the role when the credential is on auto', () => {
    // The real failure: `auto` + an installed Login.gov helper read as
    // "no requirements", so the sign-in address showed optional and the run
    // died on assertCredentialEnv.
    expect(resolveEffectiveFixtureId({ mode: 'auto' }, 'grantee', installed)).toBe('loginGov')
  })

  it('resolves regardless of role capitalization', () => {
    expect(resolveEffectiveFixtureId({ mode: 'auto' }, 'Grantee', installed)).toBe('loginGov')
  })

  it('treats an absent binding like auto', () => {
    expect(resolveEffectiveFixtureId(undefined, 'grantee', installed)).toBe('loginGov')
  })

  it('honors an explicit library choice over what is installed', () => {
    expect(resolveEffectiveFixtureId({ mode: 'library', libraryId: 'okta' }, 'grantee', installed)).toBe('okta')
  })

  it('resolves nothing when the operator opted out', () => {
    expect(resolveEffectiveFixtureId({ mode: 'none' }, 'grantee', installed)).toBeUndefined()
  })

  it('resolves nothing when no helper is installed for the role', () => {
    expect(resolveEffectiveFixtureId({ mode: 'auto' }, 'reviewer', installed)).toBeUndefined()
    expect(resolveEffectiveFixtureId({ mode: 'auto' }, undefined, installed)).toBeUndefined()
  })
})

describe('findFixtureRequirementViolations — auto credential with an installed helper', () => {
  const catalog2 = new Map<string, { name: string; requiredFields: readonly AuthCredentialField[] }>([
    ['loginGov', { name: 'Login.gov', requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] }],
  ])
  const autoCred = (s: ICredentialStep): ICredential => ({
    id: 'cred-grantee',
    roles: ['grantee'],
    steps: [s],
    loginFixtureBinding: { mode: 'auto' },
  })

  it('flags the missing sign-in address (the grantee replay failure)', () => {
    const v = findFixtureRequirementViolations(
      [autoCred(step({ username: 'u', password: 'p', totpSecret: 't' }))],
      catalog2,
      new Map([['grantee', 'loginGov']]),
    )
    expect(v).toEqual([{ role: 'grantee', fixtureName: 'Login.gov', missing: ['LOGIN_URL'] }])
  })

  it('passes once the sign-in address is supplied', () => {
    const v = findFixtureRequirementViolations(
      [autoCred(step({ username: 'u', password: 'p', totpSecret: 't', loginUrl: 'https://app.example/login' }))],
      catalog2,
      new Map([['grantee', 'loginGov']]),
    )
    expect(v).toEqual([])
  })

  it('stays silent when no helper is installed for the role (nothing to require yet)', () => {
    const v = findFixtureRequirementViolations(
      [autoCred(step({ username: 'u', password: 'p' }))],
      catalog2,
      new Map(),
    )
    expect(v).toEqual([])
  })
})

/**
 * A helper that can find its own sign-in address must not
 * demand one from the operator.
 *
 * The demand was self-defeating: discovery only writes an address it is
 * allowed to write, so forcing a value in meant that value then outranked the
 * correct one discovery would have found. It also asked the tester for a path
 * nobody can guess (`/api/auth/login`), which testers were promised they would
 * never have to find. Worse, once a helper was installed for a role the field
 * could not be cleared again — the state was unrecoverable without deleting
 * the credential.
 */
describe('findFixtureRequirementViolations — discoverable sign-in address', () => {
  const withHints = new Map([
    ['loginGov', {
      name: 'Login.gov',
      requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] as AuthCredentialField[],
      authEntryPathHints: ['/api/auth/login', '/login'],
    }],
  ])
  const withoutHints = new Map([
    ['bespoke', {
      name: 'Bespoke IdP',
      requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] as AuthCredentialField[],
    }],
  ])

  it('accepts a blank sign-in address when the helper ships path hints', () => {
    const cred = libraryCred('loginGov', step({ username: 'u', password: 'p' }))
    expect(findFixtureRequirementViolations([cred], withHints)).toEqual([])
  })

  it('still requires the other fields', () => {
    const cred = libraryCred('loginGov', step({ username: 'u' }))
    const [violation] = findFixtureRequirementViolations([cred], withHints)
    expect(violation?.missing).toEqual(['PASSWORD'])
  })

  it('still requires the address when the helper has no hints to probe', () => {
    // Nothing can work the address out, so asking is the only option.
    const cred = libraryCred('bespoke', step({ username: 'u', password: 'p' }))
    const [violation] = findFixtureRequirementViolations([cred], withoutHints)
    expect(violation?.missing).toEqual(['LOGIN_URL'])
  })

  it('applies to a credential on auto whose helper is already installed', () => {
    // The case the operator actually hits: the observer installed a helper for
    // the role, which is what made the address mandatory and unclearable.
    const cred: ICredential = {
      id: 'cred-grantee',
      roles: ['grantee'],
      steps: [step({ username: 'u', password: 'p' })],
      loginFixtureBinding: { mode: 'auto' },
    }
    const installed = new Map([['grantee', 'loginGov']])
    expect(findFixtureRequirementViolations([cred], withHints, installed)).toEqual([])
  })
})

/**
 * A role with a usable recorded sign-in path reaches the form on its
 * own, so the operator no longer has to supply a sign-in address, even for a
 * helper with no discovery hints.
 */
describe('findFixtureRequirementViolations — usable recording drops the address', () => {
  const withoutHints = new Map([
    ['bespoke', {
      name: 'Bespoke IdP',
      requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'] as AuthCredentialField[],
    }],
  ])

  it('accepts a blank sign-in address when the role has a usable recording', () => {
    const cred = libraryCred('bespoke', step({ username: 'u', password: 'p' }))
    expect(
      findFixtureRequirementViolations([cred], withoutHints, new Map(), new Set(['grantee'])),
    ).toEqual([])
  })

  it('still requires the address for a role WITHOUT a recording', () => {
    const cred = libraryCred('bespoke', step({ username: 'u', password: 'p' }), 'admin')
    const [violation] = findFixtureRequirementViolations([cred], withoutHints, new Map(), new Set(['grantee']))
    expect(violation?.missing).toEqual(['LOGIN_URL'])
  })

  it('still requires the other fields even with a recording', () => {
    const cred = libraryCred('bespoke', step({ username: 'u' }))
    const [violation] = findFixtureRequirementViolations([cred], withoutHints, new Map(), new Set(['grantee']))
    expect(violation?.missing).toEqual(['PASSWORD'])
  })
})
