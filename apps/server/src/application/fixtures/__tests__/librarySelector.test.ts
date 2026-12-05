/**
 * Unit tests for the placeholder-substitution and filename rules used
 * by copy-on-select. The DB-touching parts of applyExplicitLibraryBindings
 * are exercised end-to-end in Inc 6 against the noopSmoke fixture; this
 * file covers the deterministic pure functions where mistakes would
 * silently corrupt every variant copy.
 *
 * Plus a per-credential binding read for `applyExplicitLibraryBindings`
 * — confirms the function reads bindings from
 * `TestData.credentials[i].loginFixtureBinding` directly, not from
 * the deleted variant-level resolver.
 */
import { describe, it, expect } from 'vitest'
import {
  substituteRolePlaceholders,
  fixtureFilename,
  pickLibraryBoundCredentials,
  planCredentialUrlAttempts,
  detectSignInMethod,
} from '@server/application/fixtures/librarySelector.js'
import type { FixtureMatchInput } from '@server/application/fixtures/urlMatcher.js'

describe('substituteRolePlaceholders', () => {
  it('replaces {{ROLE}} with the role verbatim', () => {
    expect(substituteRolePlaceholders('hello {{ROLE}}', 'applicant')).toBe('hello applicant')
  })

  it('replaces {{ROLE_UPPER}} with uppercased + non-alnum→_', () => {
    expect(substituteRolePlaceholders('AUTH_{{ROLE_UPPER}}_USERNAME', 'applicant')).toBe('AUTH_APPLICANT_USERNAME')
    expect(substituteRolePlaceholders('AUTH_{{ROLE_UPPER}}_USERNAME', 'admin user'))
      .toBe('AUTH_ADMIN_USER_USERNAME')
    expect(substituteRolePlaceholders('AUTH_{{ROLE_UPPER}}_USERNAME', 'pm-lead'))
      .toBe('AUTH_PM_LEAD_USERNAME')
  })

  it('replaces all occurrences', () => {
    const input = '{{ROLE}} → {{ROLE_UPPER}} → {{ROLE}}'
    expect(substituteRolePlaceholders(input, 'reviewer'))
      .toBe('reviewer → REVIEWER → reviewer')
  })

  it('handles roles with mixed case and special characters', () => {
    expect(substituteRolePlaceholders('Login as {{ROLE}}', 'Admin'))
      .toBe('Login as Admin')
    expect(substituteRolePlaceholders('AUTH_{{ROLE_UPPER}}_X', 'Admin')).toBe('AUTH_ADMIN_X')
  })

  it('substitutes {{ROLE_UPPER}} before {{ROLE}} so longer placeholder wins', () => {
    // A naive ordering would replace {{ROLE}} first, leaving {{_UPPER}}
    // dangling. Verify the implementation handles overlapping prefixes.
    expect(substituteRolePlaceholders('{{ROLE_UPPER}}', 'x')).toBe('X')
  })

  it('leaves non-matching content untouched', () => {
    expect(substituteRolePlaceholders('{{NOT_ROLE}}', 'x')).toBe('{{NOT_ROLE}}')
  })

  it('matches the canonical AUTH env-key format used by composeCredentialEnv', () => {
    // composeCredentialEnv produces AUTH_<envSafe(role)>_<FIELD>; the
    // template uses {{ROLE_UPPER}} for the same envSafe transform. They
    // must agree or fixture specs read the wrong env vars.
    const role = 'admin-user'
    const inSpec = substituteRolePlaceholders(
      'process.env.AUTH_{{ROLE_UPPER}}_USERNAME',
      role,
    )
    expect(inSpec).toBe('process.env.AUTH_ADMIN_USER_USERNAME')
  })
})

describe('fixtureFilename', () => {
  it('writes under tests/_fixtures with sanitized role', () => {
    expect(fixtureFilename('applicant')).toBe('tests/_fixtures/applicant.spec.ts')
    expect(fixtureFilename('Admin User')).toBe('tests/_fixtures/admin-user.spec.ts')
    expect(fixtureFilename('pm-lead')).toBe('tests/_fixtures/pm-lead.spec.ts')
  })

  it('strips leading/trailing dashes from sanitized form', () => {
    expect(fixtureFilename('--admin--')).toBe('tests/_fixtures/admin.spec.ts')
  })

  it('falls back to "fixture" when role sanitizes to empty', () => {
    expect(fixtureFilename('!!!')).toBe('tests/_fixtures/fixture.spec.ts')
    expect(fixtureFilename('')).toBe('tests/_fixtures/fixture.spec.ts')
  })
})

describe('pickLibraryBoundCredentials — per-credential binding filter', () => {
  it('returns [] when no credential has a library binding', () => {
    expect(pickLibraryBoundCredentials([
      { roles: ['applicant'] },  // no binding at all
      { roles: ['reviewer'], loginFixtureBinding: { mode: 'auto' } },
      { roles: ['admin'], loginFixtureBinding: { mode: 'none' } },
    ])).toEqual([])
  })

  it('picks every credential whose mode is "library" with a libraryId, threading libraryVersion through', () => {
    expect(pickLibraryBoundCredentials([
      { roles: ['applicant'], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 } },
      { roles: ['reviewer'], loginFixtureBinding: { mode: 'auto' } },
      { roles: ['admin'], loginFixtureBinding: { mode: 'library', libraryId: 'okta', libraryVersion: 1 } },
    ])).toEqual([
      { role: 'applicant', libraryId: 'loginGov', libraryVersion: 3 },
      { role: 'admin', libraryId: 'okta', libraryVersion: 1 },
    ])
  })

  it('threads libraryVersion through verbatim — including undefined for older bindings', () => {
    // Older bindings carry no `libraryVersion`. The downstream copy
    // distinguishes "pinned to v3" from "no pin recorded" — the former
    // skips the re-copy when matching, the latter always re-copies
    // from current catalog. Threading `undefined` through is
    // load-bearing for that distinction.
    expect(pickLibraryBoundCredentials([
      { roles: ['applicant'], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' } },
      { roles: ['admin'], loginFixtureBinding: { mode: 'library', libraryId: 'okta', libraryVersion: 7 } },
    ])).toEqual([
      { role: 'applicant', libraryId: 'loginGov', libraryVersion: undefined },
      { role: 'admin', libraryId: 'okta', libraryVersion: 7 },
    ])
  })

  it('skips credentials with an empty role (binding on an unnamed credential is meaningless)', () => {
    expect(pickLibraryBoundCredentials([
      { roles: [''], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' } },
      { roles: ['   '], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' } },
      { roles: [], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' } },
    ])).toEqual([])
  })

  it('skips mode=library credentials with no libraryId (defensive — incomplete binding)', () => {
    expect(pickLibraryBoundCredentials([
      { roles: ['applicant'], loginFixtureBinding: { mode: 'library' } },
      { roles: ['reviewer'], loginFixtureBinding: { mode: 'library', libraryId: '' } },
    ])).toEqual([])
  })

  it('trims whitespace from the role on output', () => {
    expect(pickLibraryBoundCredentials([
      { roles: ['  applicant  '], loginFixtureBinding: { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 } },
    ])).toEqual([{ role: 'applicant', libraryId: 'loginGov', libraryVersion: 3 }])
  })
})

describe('planCredentialUrlAttempts — run-start URL priority + skip (L2)', () => {
  const candidates = [
    { url: 'https://secure.login.gov/', source: 'redirect' as const },
    { url: 'https://idp.login.gov/openid', source: 'href' as const },
  ]

  it('orders credential loginUrl → scan candidates → baseUrl', () => {
    const cred = { steps: [{ loginUrl: 'https://my.login.gov/' }] }
    expect(planCredentialUrlAttempts(cred, candidates, 'https://app.gov/')).toEqual([
      { url: 'https://my.login.gov/', via: 'credential' },
      { url: 'https://secure.login.gov/', via: 'redirect' },
      { url: 'https://idp.login.gov/openid', via: 'href' },
      { url: 'https://app.gov/', via: 'baseUrl' },
    ])
  })

  it('omits the credential signal when no step carries a loginUrl', () => {
    expect(planCredentialUrlAttempts({ steps: [{}] }, candidates, 'https://app.gov/')).toEqual([
      { url: 'https://secure.login.gov/', via: 'redirect' },
      { url: 'https://idp.login.gov/openid', via: 'href' },
      { url: 'https://app.gov/', via: 'baseUrl' },
    ])
  })

  it('falls back to baseUrl alone when there are no other signals', () => {
    expect(planCredentialUrlAttempts({}, undefined, 'https://app.gov/')).toEqual([
      { url: 'https://app.gov/', via: 'baseUrl' },
    ])
  })

  it('returns [] for mode="none" (user opted out) — never attempts a match', () => {
    expect(planCredentialUrlAttempts(
      { loginFixtureBinding: { mode: 'none' }, steps: [{ loginUrl: 'https://secure.login.gov/' }] },
      candidates,
      'https://app.gov/',
    )).toEqual([])
  })

  it('returns [] for mode="library" — owned by the explicit-binding path, not URL auto-match', () => {
    expect(planCredentialUrlAttempts(
      { loginFixtureBinding: { mode: 'library' } },
      candidates,
      'https://app.gov/',
    )).toEqual([])
  })

  it('attempts on mode="auto" and on absent binding (the default that a redirect IdP needs)', () => {
    expect(planCredentialUrlAttempts({ loginFixtureBinding: { mode: 'auto' } }, undefined, 'https://app.gov/'))
      .toEqual([{ url: 'https://app.gov/', via: 'baseUrl' }])
    expect(planCredentialUrlAttempts({}, undefined, 'https://app.gov/'))
      .toEqual([{ url: 'https://app.gov/', via: 'baseUrl' }])
  })

  it('trims a whitespace-padded credential loginUrl', () => {
    expect(planCredentialUrlAttempts({ steps: [{ loginUrl: '  https://x.login.gov/  ' }] }, undefined, 'https://app.gov/'))
      .toEqual([
        { url: 'https://x.login.gov/', via: 'credential' },
        { url: 'https://app.gov/', via: 'baseUrl' },
      ])
  })
})

describe('detectSignInMethod — authoring-time sign-in preview', () => {
  // A real catalog (no mocks): the same { id, urlPatterns, negativePatterns }
  // shape `listCatalogForMatch` produces. Detection runs the REAL
  // `planCredentialUrlAttempts` + `pickMatchingFixture` primitives over it,
  // so a regression in either surfaces here.
  const catalog: FixtureMatchInput[] = [
    { id: 'loginGov', urlPatterns: ['login.gov'], negativePatterns: ['logout'] },
    { id: 'okta', urlPatterns: ['okta.com'] },
  ]
  const nameById = new Map<string, string>([
    ['loginGov', 'Login.gov'],
    ['okta', 'Okta'],
  ])

  it('matches the credential-entered sign-in address first (highest priority)', () => {
    const cred = { steps: [{ loginUrl: 'https://secure.login.gov/openid' }] }
    expect(detectSignInMethod(cred, undefined, 'https://app.example.com/', catalog, nameById))
      .toEqual({ libraryId: 'loginGov', name: 'Login.gov', confidence: 'high' })
  })

  it('falls through to a discovered address when no address was entered', () => {
    const cred = { steps: [{}] }
    const discovered = [{ url: 'https://idp.okta.com/sso', source: 'redirect' as const }]
    expect(detectSignInMethod(cred, discovered, 'https://app.example.com/', catalog, nameById))
      .toEqual({ libraryId: 'okta', name: 'Okta', confidence: 'high' })
  })

  it('falls through to the app address as a last resort', () => {
    const cred = { steps: [{}] }
    expect(detectSignInMethod(cred, [], 'https://tenant.okta.com/', catalog, nameById))
      .toEqual({ libraryId: 'okta', name: 'Okta', confidence: 'high' })
  })

  it('honors the signal priority — entered address wins over a discovered one', () => {
    const cred = { steps: [{ loginUrl: 'https://tenant.okta.com/' }] }
    const discovered = [{ url: 'https://secure.login.gov/', source: 'redirect' as const }]
    expect(detectSignInMethod(cred, discovered, 'https://app.example.com/', catalog, nameById)?.libraryId)
      .toBe('okta')
  })

  it('returns null when the credential is pinned to a helper (mode=library, surfaced directly)', () => {
    const cred = {
      loginFixtureBinding: { mode: 'library' },
      steps: [{ loginUrl: 'https://secure.login.gov/' }],
    }
    expect(detectSignInMethod(cred, undefined, 'https://app.example.com/', catalog, nameById)).toBeNull()
  })

  it('returns null when the operator opted out (mode=none)', () => {
    const cred = {
      loginFixtureBinding: { mode: 'none' },
      steps: [{ loginUrl: 'https://secure.login.gov/' }],
    }
    expect(detectSignInMethod(cred, undefined, 'https://app.example.com/', catalog, nameById)).toBeNull()
  })

  it('returns null when no address matches any helper', () => {
    const cred = { steps: [{ loginUrl: 'https://accounts.example.org/' }] }
    expect(detectSignInMethod(cred, [], 'https://app.example.com/', catalog, nameById)).toBeNull()
  })

  it('respects a negative-pattern veto — a logout address on a matched host does not match', () => {
    const cred = { steps: [{ loginUrl: 'https://secure.login.gov/logout' }] }
    expect(detectSignInMethod(cred, [], 'https://app.example.com/', catalog, nameById)).toBeNull()
  })

  it('falls back to the libraryId for the name when the catalog name map is missing it', () => {
    const cred = { steps: [{ loginUrl: 'https://secure.login.gov/' }] }
    expect(detectSignInMethod(cred, undefined, 'https://app.example.com/', catalog, new Map())?.name)
      .toBe('loginGov')
  })
})
