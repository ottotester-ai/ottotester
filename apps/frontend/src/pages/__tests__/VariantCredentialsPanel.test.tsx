/**
 * VariantCredentialsPanel — credential auth dropdown behavior.
 *
 * Ported verbatim from the old `TestData.test.tsx` when the orphaned
 * `pages/TestData.tsx` was deleted (the Test Data redesign left it unrouted;
 * its credentials code was lifted into `VariantCredentialsPanel.tsx`).
 * These exercise the pure helpers + the picker/step-card UI, now imported
 * from their new home. The dead shared-data-set helper tests that lived
 * alongside these were dropped with the dead code they covered.
 *
 * Coverage:
 *   - `findMissingRequiredFields` pure-helper logic.
 *   - Dropdown option structure: three optgroup sections in order;
 *     plain-language custom-flow labels.
 *   - Selection → emitted (method, binding) pair for each group.
 *   - Migration mapping: the seven pre-selection cases.
 *   - Version stamping at bind time.
 *   - INTERNAL_FIXTURE_IDS — diagnostic-only catalog filtering.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import {
  findMissingRequiredFields,
  CredentialAuthPicker,
  StepCard,
  StepFieldGrid,
  SignInMethodSection,
  INTERNAL_FIXTURE_IDS,
  displaySignInUrl,
  isLikelyHttpUrl,
  findSignInProviderForAddress,
  describeSignInMethod,
  hasSignInSignal,
  applyFoundAddress,
  shouldShowFoundSuggestion,
} from '../VariantCredentialsPanel.js'
import type { SystemFixtureSummary, DetectedSignInMethod } from '@/lib/api'

describe('displaySignInUrl — strip query/fragment for display', () => {
  it('keeps origin + path, drops state/nonce query and fragment', () => {
    expect(displaySignInUrl('https://secure.login.gov/openid_connect/authorize?state=abc&nonce=xyz#frag'))
      .toBe('https://secure.login.gov/openid_connect/authorize')
  })

  it('returns origin + "/" when there is no path', () => {
    expect(displaySignInUrl('https://secure.login.gov/?foo=bar')).toBe('https://secure.login.gov/')
  })

  it('falls back to the raw string when the URL does not parse', () => {
    expect(displaySignInUrl('not a url')).toBe('not a url')
  })
})

const loginGov: SystemFixtureSummary = {
  id: 'loginGov',
  name: 'Login.gov',
  description: 'GSA federal identity provider',
  urlPatterns: ['*.identitysandbox.gov'],
  // LOGIN_URL dropped from the catalog — Login.gov hosts are
  // stable and discovered by the fixture spec itself.
  requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET'],
  version: 3,
}

const okta: SystemFixtureSummary = {
  id: 'okta',
  name: 'Okta',
  urlPatterns: ['*.okta.com'],
  requiredFields: ['USERNAME', 'PASSWORD'],
  version: 1,
}

// Synthetic fixture used only to keep test coverage on the LOGIN_URL →
// step.loginUrl field mapping. No real catalog entry requires LOGIN_URL
// today, but the mapping is still load-bearing for any future IdP whose
// host the customer must configure.
const customIdpWithLoginUrl: SystemFixtureSummary = {
  id: 'customIdpWithLoginUrl',
  name: 'Custom IdP',
  urlPatterns: [],
  requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'],
  version: 1,
}

const fixtures = [loginGov, okta, customIdpWithLoginUrl]

describe('findMissingRequiredFields — no warning when no library binding', () => {
  it('returns [] when the binding is undefined (backward compat)', () => {
    // Older credentials carry no per-credential binding; the
    // picker treats absent === custom-flow row pre-select. No fixture
    // is bound => no required fields to validate => no warning to
    // surface.
    expect(findMissingRequiredFields(undefined, fixtures, {
      name: 'step-1',
      method: 'basic',
    })).toEqual([])
  })

  it('returns [] when mode is "auto" (planner will detect at runtime)', () => {
    expect(findMissingRequiredFields(
      { mode: 'auto' },
      fixtures,
      { name: 'step-1', method: 'basic' },
    )).toEqual([])
  })

  it('returns [] when mode is "none" (custom-flow selected)', () => {
    expect(findMissingRequiredFields(
      { mode: 'none' },
      fixtures,
      { name: 'step-1', method: 'basic' },
    )).toEqual([])
  })

  it('returns [] when the bound library id is not in the catalog (stale binding)', () => {
    // A binding to a removed fixture is honored at run time as
    // matched=false (the library copy fails harmlessly); we should
    // never warn about a fixture we can't validate against — that
    // would be a false positive that disorients the user.
    expect(findMissingRequiredFields(
      { mode: 'library', libraryId: 'deletedFixture', libraryVersion: 2 },
      fixtures,
      { name: 'step-1', method: 'basic' },
    )).toEqual([])
  })
})

describe('findMissingRequiredFields — surfaces missing fields when library is bound', () => {
  it('returns the full list when the step has no values', () => {
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 },
      fixtures,
      { name: 'step-1', method: 'mfa' },
    )
    expect(missing).toEqual(['USERNAME', 'PASSWORD', 'TOTP_SECRET'])
  })

  it('drops fields that the step has populated', () => {
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 },
      fixtures,
      {
        name: 'step-1',
        method: 'mfa',
        username: 'applicant@example.com',
        password: 'p@ss',
      },
    )
    expect(missing).toEqual(['TOTP_SECRET'])
  })

  it('treats whitespace-only values as empty', () => {
    // "  " is not a real value — the agent would fail at run time.
    // Surface the warning so the user fixes it before submitting.
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'okta', libraryVersion: 1 },
      fixtures,
      {
        name: 'step-1',
        method: 'basic',
        username: '   ',
        password: '',
      },
    )
    expect(missing).toEqual(['USERNAME', 'PASSWORD'])
  })

  it('returns [] when every required field has a value', () => {
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'okta', libraryVersion: 1 },
      fixtures,
      {
        name: 'step-1',
        method: 'basic',
        username: 'admin',
        password: 'p@ss',
      },
    )
    expect(missing).toEqual([])
  })

  it('honors LOGIN_URL by reading the loginUrl property', () => {
    // The agent's `fill_login_step` writes loginUrl on the step after
    // observing the auth wall — there is no user-editable UI input for
    // it; agent capture is the path that populates the field. Once
    // populated, the LOGIN_URL requirement is satisfied. (Login.gov
    // itself no longer requires LOGIN_URL. The mapping coverage
    // uses the synthetic customIdpWithLoginUrl fixture instead.)
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'customIdpWithLoginUrl', libraryVersion: 1 },
      fixtures,
      {
        name: 'step-1',
        method: 'basic',
        username: 'admin',
        password: 'p@ss',
        loginUrl: 'https://idp.example.com/',
      },
    )
    expect(missing).toEqual([])
  })

  it('flags LOGIN_URL as missing when the loginUrl property is empty (mapping coverage)', () => {
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'customIdpWithLoginUrl', libraryVersion: 1 },
      fixtures,
      {
        name: 'step-1',
        method: 'basic',
        username: 'admin',
        password: 'p@ss',
      },
    )
    expect(missing).toEqual(['LOGIN_URL'])
  })

  it('drops LOGIN_URL when the role has a usable recording to replay', () => {
    // A recorded sign-in path reaches the form on its own, so the operator no
    // longer has to supply a sign-in address — even for a helper with no
    // discovery hints. USERNAME/PASSWORD are still required.
    const missing = findMissingRequiredFields(
      { mode: 'library', libraryId: 'customIdpWithLoginUrl', libraryVersion: 1 },
      fixtures,
      { name: 'step-1', method: 'basic', username: 'admin', password: 'p@ss' },
      'customIdpWithLoginUrl',
      true, // hasUsableRecording
    )
    expect(missing).toEqual([])
  })
})

describe('CredentialAuthPicker — dropdown structure', () => {
  it('renders three optgroup sections in the prescribed order: custom flows, library, auto-detect', () => {
    const { container } = render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    const groups = container.querySelectorAll('optgroup')
    expect(groups.length).toBe(3)
    // Order matters — custom flows on top so familiar customers see
    // their existing choice first; library section visibly labeled
    // below preserves discoverability; auto-detect last as a fallback.
    expect(groups[0].getAttribute('label')).toMatch(/own login form/i)
    expect(groups[1].getAttribute('label')).toMatch(/pre-built/i)
    expect(groups[2].getAttribute('label')).toMatch(/^Or$/i)
  })

  it('renders one custom-flow row per AuthMethod with plain-language labels', () => {
    // Plain-language label assertions use stable substrings so future
    // copy tweaks don't break the test as long as the customer-voice
    // intent holds. No env-var tokens (MFA, OAUTH) in any label.
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    // The custom-flow rows: each MUST read as a plain-language phrase.
    expect(screen.getByRole('option', { name: /username \+ password\)/ })).toBeTruthy() // basic
    expect(screen.getByRole('option', { name: /username \+ password \+ authenticator code/ })).toBeTruthy() // mfa
    expect(screen.getByRole('option', { name: /OAuth client credentials/ })).toBeTruthy() // oauth
    expect(screen.getByRole('option', { name: /Bearer token \/ API key/ })).toBeTruthy() // bearer
    expect(screen.getByRole('option', { name: /Certificate\)/ })).toBeTruthy() // certificate
    // No env-var-shaped acronyms in customer-facing strings.
    expect(screen.queryByRole('option', { name: /\(MFA\)/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /TOTP_SECRET/ })).toBeNull()
  })

  it('renders one library row per fixture, showing name + version', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect(screen.getByRole('option', { name: /Login\.gov\s+v3/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Okta\s+v1/ })).toBeTruthy()
  })

  it('renders a single auto-detect row at the bottom of the list', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect(screen.getByRole('option', { name: /Let OttoTester figure it out/ })).toBeTruthy()
  })

  it('keeps the three-optgroup structure stable when the catalog is empty (mid-fetch or empty endpoint)', () => {
    // During the initial catalog fetch the
    // library list is briefly []. The picker MUST still render three
    // sections so the auto-detect row doesn't slide up to position 2
    // mid-render. An empty library section surfaces a disabled
    // placeholder so it's still visibly labeled.
    const { container } = render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={[]}
        onChange={() => {}}
      />,
    )
    const groups = container.querySelectorAll('optgroup')
    expect(groups.length).toBe(3)
    expect(groups[1].getAttribute('label')).toMatch(/pre-built/i)
    // Disabled placeholder option inside the empty library group
    const placeholder = groups[1].querySelector('option[disabled]')
    expect(placeholder).not.toBeNull()
    expect(placeholder?.textContent).toMatch(/no pre-built/i)
  })
})

describe('CredentialAuthPicker — selection emits the right (method, binding) pair', () => {
  it('custom-flow row selected → emits (method=<chosen>, binding={mode:"none"})', () => {
    const onChange = vi.fn()
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'custom:mfa' } })
    expect(onChange).toHaveBeenCalledWith({ method: 'mfa', binding: { mode: 'none' } })
  })

  it('library row selected → emits (method=<inferred>, binding={mode:"library", id, version})', () => {
    // Login.gov requires TOTP_SECRET, so the inferred method is mfa
    // (the AuthMethod whose StepCard renders username + password +
    // TOTP fields).
    const onChange = vi.fn()
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'library:loginGov' } })
    expect(onChange).toHaveBeenCalledWith({
      method: 'mfa',
      binding: { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 },
    })
  })

  it('Okta library row selected → emits inferred method=basic (no TOTP in required fields)', () => {
    // Okta in this test catalog requires only USERNAME + PASSWORD, so
    // the inference lands on basic. Keeps the inference rule honest
    // — not every library fixture is mfa.
    const onChange = vi.fn()
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'library:okta' } })
    expect(onChange).toHaveBeenCalledWith({
      method: 'basic',
      binding: { mode: 'library', libraryId: 'okta', libraryVersion: 1 },
    })
  })

  it('auto-detect row selected → emits (method=<unchanged>, binding={mode:"auto"})', () => {
    // Auto-detect leaves the method as-is — the planner determines
    // the field set at runtime, so we don't gratuitously rewrite the
    // method on the credential.
    const onChange = vi.fn()
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="oauth"
        binding={{ mode: 'library', libraryId: 'loginGov', libraryVersion: 3 }}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'auto' } })
    expect(onChange).toHaveBeenCalledWith({ method: 'oauth', binding: { mode: 'auto' } })
  })

  it('library row selection stamps the catalog row\'s own current version (not hard-coded)', () => {
    // Carries over the Slice 1 contract: future seeder bumps stay
    // invisible to existing bindings only if the version is read off
    // the catalog row, not hard-coded in the picker.
    const onChange = vi.fn()
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'library:okta' } })
    // okta's version is 1 in this catalog — different from loginGov's 3
    // so we know the stamp came from the chosen row, not a literal.
    const call = onChange.mock.calls[0][0]
    expect(call.binding.libraryVersion).toBe(1)
  })
})

describe('CredentialAuthPicker — migration: silent pre-selection on open', () => {
  // The seven cases the issue's migration table lists. On a
  // credential's first open after the dropdown ships, the matching
  // row must already be selected — no banner, no confirmation, no
  // demanded action.
  it('method=basic + no binding → "username + password" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:basic')
  })

  it('method=mfa + no binding → "username + password + TOTP" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="mfa"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:mfa')
  })

  it('method=oauth + no binding → "OAuth client credentials" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="oauth"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:oauth')
  })

  it('method=bearer + no binding → "Bearer token / API key" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="bearer"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:bearer')
  })

  it('method=certificate + no binding → "Certificate" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="certificate"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:certificate')
  })

  it('mode="library" + libraryId=X → matching library row pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="mfa"
        binding={{ mode: 'library', libraryId: 'loginGov', libraryVersion: 3 }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('library:loginGov')
  })

  it('mode="auto" → "Let OttoTester figure it out" pre-selected', () => {
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={{ mode: 'auto' }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('auto')
  })

  it('mode="none" + method=X → matching custom-flow row pre-selected (explicit opt-out)', () => {
    // Slice 1 wrote mode='none' when the user picked the "None of
    // these" radio. The new dropdown treats both undefined and 'none'
    // as the same custom-flow state — explicit opt-out maps to the
    // method-matching custom-flow row.
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="bearer"
        binding={{ mode: 'none' }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:bearer')
  })

  it('stale library binding (id no longer in catalog) → falls back to the custom-flow row for step.method', () => {
    // Defensive: showing a phantom library entry as "selected" — for a
    // library row that no longer exists — would mislead the user. The
    // picker falls through to the custom-flow row for the credential's
    // step.method instead. (The parent's missing-field warning is
    // already suppressed in this case by findMissingRequiredFields.)
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="mfa"
        binding={{ mode: 'library', libraryId: 'deletedFixture', libraryVersion: 99 }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('custom:mfa')
  })
})

describe('CredentialAuthPicker — hint sentence stays plain-language', () => {
  it('renders the library hint in customer voice when a library row is selected', () => {
    // The hint that names the bound fixture's required fields stays
    // word-for-word in customer voice. Stable-substring assertions
    // ('authenticator code', 'Login.gov needs') so future copy tweaks
    // don't break the test as long as the plain-language intent holds.
    // The TOTP_SECRET label was renamed to the plainer
    // "authenticator code".
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="mfa"
        binding={{ mode: 'library', libraryId: 'loginGov', libraryVersion: 3 }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    const hint = screen.getByText(/Login\.gov needs/)
    expect(hint.textContent).toContain('authenticator code')
    expect(hint.textContent).toContain('username')
    expect(hint.textContent).toContain('password')
    // Env-var tokens must NOT appear in the customer-facing string.
    expect(hint.textContent).not.toContain('TOTP_SECRET')
    expect(hint.textContent).not.toContain('USERNAME')
    expect(hint.textContent).not.toContain('LOGIN_URL')
  })

  it('does NOT render the library hint when a custom-flow row is selected', () => {
    // The hint is fixture-specific; only show it when a library row
    // is the current selection. A custom flow has no fixture, so no
    // requiredFields to spell out.
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect(screen.queryByText(/Login\.gov needs/)).toBeNull()
  })
})

describe('CredentialAuthPicker — accessibility scoping per credential id', () => {
  it('threads credentialId into the <select> id so sibling cards have unique controls', () => {
    // Without per-credential ids, an accessibility tool's "Sign-in
    // provider" label would point at the first picker on the page
    // for every credential card.
    const { container: a } = render(
      <CredentialAuthPicker
        credentialId="cred-A"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    const { container: b } = render(
      <CredentialAuthPicker
        credentialId="cred-B"
        step1Method="basic"
        binding={undefined}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    const aSelect = a.querySelector('select')
    const bSelect = b.querySelector('select')
    expect(aSelect?.id).toBeTruthy()
    expect(bSelect?.id).toBeTruthy()
    expect(aSelect?.id).not.toBe(bSelect?.id)
  })
})

describe('StepCard — Step-1 method dropdown is subsumed by the credential picker', () => {
  it('renders the per-step method dropdown when showMethodDropdown is true (Steps 2+)', () => {
    // Steps 2+ on cascading multi-step credentials (federated IdP →
    // app-internal login) keep the per-step dropdown — those are
    // still chosen one step at a time.
    const { container } = render(
      <StepCard
        step={{ name: 'step-2', method: 'basic' }}
        stepNumber={2}
        canRemove={true}
        showMethodDropdown={true}
        missingRequiredFields={[]}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    )
    const selects = container.querySelectorAll('select')
    expect(selects.length).toBe(1)
  })

  it('omits the per-step method dropdown when showMethodDropdown is false (Step 1)', () => {
    // Step 1's auth flow is governed by the credential-level picker.
    // Rendering a second method dropdown here would let two
    // controls disagree about the same value.
    const { container } = render(
      <StepCard
        step={{ name: 'step-1', method: 'basic' }}
        stepNumber={1}
        canRemove={false}
        showMethodDropdown={false}
        missingRequiredFields={[]}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    )
    const selects = container.querySelectorAll('select')
    expect(selects.length).toBe(0)
  })

  it('defaults to rendering the dropdown when showMethodDropdown is omitted (back-compat)', () => {
    // The prop defaults to true so any call site that pre-dates this prop
    // still gets a working method dropdown — only the credential
    // editor opted into the new behavior.
    const { container } = render(
      <StepCard
        step={{ name: 'step-1', method: 'basic' }}
        stepNumber={1}
        canRemove={false}
        missingRequiredFields={[]}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    )
    const selects = container.querySelectorAll('select')
    expect(selects.length).toBe(1)
  })
})

describe('INTERNAL_FIXTURE_IDS — diagnostic-only catalog entries', () => {
  it('contains noopSmoke (the env-var-plumbing diagnostic)', () => {
    // The Test Data picker reads systemFixturesAPI.list() and drops
    // any catalog row whose id appears in this set. noopSmoke is the
    // only entry today — adding more requires a deliberate decision
    // (and arguably a customerFacing field on the catalog row).
    expect(INTERNAL_FIXTURE_IDS.has('noopSmoke')).toBe(true)
  })

  it('does NOT contain real IdP entries (defensive — would hide them from the picker)', () => {
    expect(INTERNAL_FIXTURE_IDS.has('loginGov')).toBe(false)
    expect(INTERNAL_FIXTURE_IDS.has('okta')).toBe(false)
  })

  it('the picker does NOT render an option for any filtered fixture id', () => {
    // End-to-end check of the picker's contract: even if a caller
    // accidentally passes through an internal fixture, the picker
    // should not surface it. Mirror what the page does — apply the
    // filter at the data-source boundary — and assert the resulting
    // picker UI lacks any option for the diagnostic entry.
    const noopSmokeFixture: SystemFixtureSummary = {
      id: 'noopSmoke',
      name: 'Smoke check (no IdP traffic)',
      urlPatterns: [],
      requiredFields: ['USERNAME', 'PASSWORD'],
      version: 1,
    }
    const filtered = [...fixtures, noopSmokeFixture]
      .filter(f => !INTERNAL_FIXTURE_IDS.has(f.id))
    render(
      <CredentialAuthPicker
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        systemFixtures={filtered}
        onChange={() => {}}
      />,
    )
    // Real IdP entries still render
    expect(screen.queryByRole('option', { name: /Login\.gov/ })).not.toBeNull()
    expect(screen.queryByRole('option', { name: /Okta/ })).not.toBeNull()
    // Diagnostic entry must NOT appear in the picker
    expect(screen.queryByRole('option', { name: /Smoke check/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /noopSmoke/i })).toBeNull()
  })
})

// ── sign-in card ──────────────────────────────────────

describe('isLikelyHttpUrl — light validation for the Sign-in address field', () => {
  it('treats empty / whitespace as valid (the field is optional)', () => {
    expect(isLikelyHttpUrl('')).toBe(true)
    expect(isLikelyHttpUrl('   ')).toBe(true)
  })

  it('accepts http(s) URLs', () => {
    expect(isLikelyHttpUrl('https://secure.login.gov/')).toBe(true)
    expect(isLikelyHttpUrl('http://localhost:3000/login')).toBe(true)
    expect(isLikelyHttpUrl('  https://idp.okta.com/sso  ')).toBe(true)
  })

  it('rejects a non-URL or a non-web scheme', () => {
    expect(isLikelyHttpUrl('login.gov')).toBe(false)        // no scheme
    expect(isLikelyHttpUrl('not a url')).toBe(false)
    expect(isLikelyHttpUrl('ftp://files.example.com')).toBe(false)
    expect(isLikelyHttpUrl('javascript:alert(1)')).toBe(false)
  })
})

describe('findSignInProviderForAddress — spotting a provider address', () => {
  // Two providers, so the rule is proven catalog-driven rather than
  // Login.gov-special-cased. `urlPatterns` are plain host strings, matching
  // the SystemFixture contract.
  const catalog = [
    { id: 'loginGov', name: 'Login.gov', urlPatterns: ['login.gov', 'identitysandbox.gov'], requiredFields: [], version: 1 },
    { id: 'okta', name: 'Okta', urlPatterns: ['okta.com', 'oktapreview.com'], requiredFields: [], version: 1 },
    { id: 'noop', name: 'No-op', urlPatterns: [], requiredFields: [], version: 1 },
  ] as unknown as Parameters<typeof findSignInProviderForAddress>[1]

  it('names the provider when the address is the provider host itself', () => {
    expect(findSignInProviderForAddress('https://login.gov/', catalog)).toBe('Login.gov')
  })

  it('matches a subdomain of a provider host (the real failing value)', () => {
    expect(findSignInProviderForAddress('https://idp.int.identitysandbox.gov/', catalog)).toBe('Login.gov')
    expect(findSignInProviderForAddress('https://secure.login.gov/account', catalog)).toBe('Login.gov')
  })

  it('matches a DIFFERENT provider too (catalog-driven, not hard-coded)', () => {
    expect(findSignInProviderForAddress('https://acme.okta.com/', catalog)).toBe('Okta')
  })

  it('does NOT flag a look-alike host that merely contains the pattern', () => {
    // The subdomain-boundary rule: an app of our own could legitimately
    // live on either of these.
    expect(findSignInProviderForAddress('https://login.gov.example.com/sign-in', catalog)).toBeNull()
    expect(findSignInProviderForAddress('https://mylogin.govt.uk/', catalog)).toBeNull()
    expect(findSignInProviderForAddress('https://not-okta.com/', catalog)).toBeNull()
  })

  it('does not flag an ordinary app address', () => {
    expect(findSignInProviderForAddress('https://staging.simpler.grants.gov/api/auth/login', catalog)).toBeNull()
  })

  it('returns null for empty, whitespace, relative, or malformed input', () => {
    expect(findSignInProviderForAddress('', catalog)).toBeNull()
    expect(findSignInProviderForAddress('   ', catalog)).toBeNull()
    expect(findSignInProviderForAddress('/sign-in', catalog)).toBeNull()
    expect(findSignInProviderForAddress('not a url', catalog)).toBeNull()
  })

  it('trims surrounding whitespace before parsing', () => {
    expect(findSignInProviderForAddress('  https://secure.login.gov/  ', catalog)).toBe('Login.gov')
  })

  it('is case-insensitive on the host', () => {
    expect(findSignInProviderForAddress('https://SECURE.LOGIN.GOV/', catalog)).toBe('Login.gov')
  })

  it('never matches a fixture with an empty pattern list', () => {
    const onlyNoop = [{ id: 'noop', name: 'No-op', urlPatterns: [], requiredFields: [], version: 1 }] as unknown as Parameters<typeof findSignInProviderForAddress>[1]
    expect(findSignInProviderForAddress('https://anything.example.com/', onlyNoop)).toBeNull()
  })

  it('tolerates a wildcard-prefixed pattern, matching the domain and its apex', () => {
    // The seeded catalog stores plain hosts, but `*.okta.com` appears in
    // hand-written entries and means the same thing here.
    const wildcard = [
      { id: 'okta', name: 'Okta', urlPatterns: ['*.okta.com'], requiredFields: [], version: 1 },
    ] as unknown as Parameters<typeof findSignInProviderForAddress>[1]
    expect(findSignInProviderForAddress('https://acme.okta.com/', wildcard)).toBe('Okta')
    expect(findSignInProviderForAddress('https://okta.com/', wildcard)).toBe('Okta')
    expect(findSignInProviderForAddress('https://not-okta.com/', wildcard)).toBeNull()
  })

  it('ignores a malformed catalog pattern rather than guessing at it', () => {
    // Patterns are contractually plain hosts; a scheme/path entry is
    // skipped so a bad catalog row can't silently change what gets warned.
    const malformed = [
      { id: 'x', name: 'X', urlPatterns: ['https://login.gov/authorize', 'okta.com/sso', ' '], requiredFields: [], version: 1 },
    ] as unknown as Parameters<typeof findSignInProviderForAddress>[1]
    expect(findSignInProviderForAddress('https://secure.login.gov/', malformed)).toBeNull()
    expect(findSignInProviderForAddress('https://acme.okta.com/', malformed)).toBeNull()
  })
})

describe('describeSignInMethod — present detection by confidence', () => {
  const high: DetectedSignInMethod = { libraryId: 'loginGov', name: 'Login.gov', confidence: 'high' }
  const low: DetectedSignInMethod = { libraryId: 'loginGov', name: 'Login.gov', confidence: 'low' }

  it('commits on a strong (high) detected match — "Using <name>"', () => {
    const r = describeSignInMethod(undefined, high, fixtures)
    expect(r.text).toBe('Using Login.gov')
    expect(r.tone).toBe('active')
  })

  it('merely suggests on a weak (low) detected match — "Looks like <name>"', () => {
    const r = describeSignInMethod(undefined, low, fixtures)
    expect(r.text).toBe('Looks like Login.gov')
    expect(r.tone).toBe('suggested')
  })

  it('states a pinned helper as a settled fact, ignoring any detection', () => {
    const r = describeSignInMethod(
      { mode: 'library', libraryId: 'loginGov', libraryVersion: 3 },
      low,
      fixtures,
    )
    expect(r.text).toBe('Using Login.gov')
    expect(r.tone).toBe('active')
  })

  it('states "your own login form" when the operator opted out (mode=none)', () => {
    const r = describeSignInMethod({ mode: 'none' }, high, fixtures)
    expect(r.text).toBe('Using your own login form')
  })

  it('falls back to a plain "will work it out" line when nothing is detected', () => {
    const r = describeSignInMethod(undefined, null, fixtures)
    expect(r.text).toMatch(/work out how to sign in/i)
    expect(r.tone).toBe('suggested')
  })

  it('keeps the copy free of code vocabulary', () => {
    for (const r of [
      describeSignInMethod(undefined, high, fixtures),
      describeSignInMethod(undefined, low, fixtures),
      describeSignInMethod({ mode: 'none' }, null, fixtures),
      describeSignInMethod(undefined, null, fixtures),
    ]) {
      expect(`${r.text} ${r.hint ?? ''}`).not.toMatch(/fixture|binding|loginUrl|mode|pool/i)
    }
  })
})

describe('hasSignInSignal — the "no sign-in set up yet" warning logic', () => {
  const detectedHigh: DetectedSignInMethod = { libraryId: 'loginGov', name: 'Login.gov', confidence: 'high' }

  it('warns (false) for a bare auto/default credential with no signal at all', () => {
    expect(hasSignInSignal({ steps: [{ name: 'step-1', method: 'basic' }] }, null)).toBe(false)
  })

  it('is satisfied by a pinned helper', () => {
    expect(hasSignInSignal(
      { loginFixtureBinding: { mode: 'library', libraryId: 'loginGov' }, steps: [{ name: 'step-1', method: 'basic' }] },
      null,
    )).toBe(true)
  })

  it('is satisfied by an explicit "my own login form" choice (mode=none)', () => {
    expect(hasSignInSignal(
      { loginFixtureBinding: { mode: 'none' }, steps: [{ name: 'step-1', method: 'basic' }] },
      null,
    )).toBe(true)
  })

  it('is satisfied by a typed sign-in address', () => {
    expect(hasSignInSignal(
      { steps: [{ name: 'step-1', method: 'basic', loginUrl: 'https://secure.login.gov/' }] },
      null,
    )).toBe(true)
  })

  it('is satisfied by a detected helper (matched from a discovered address)', () => {
    expect(hasSignInSignal({ steps: [{ name: 'step-1', method: 'basic' }] }, detectedHigh)).toBe(true)
  })

  it('is satisfied by a usable recorded sign-in path, with no address at all', () => {
    expect(hasSignInSignal(
      { steps: [{ name: 'step-1', method: 'basic' }], hasUsableSignInRecording: true },
      null,
    )).toBe(true)
  })

  it('is satisfied when the first step already carries login details (own form, filled)', () => {
    expect(hasSignInSignal(
      { steps: [{ name: 'step-1', method: 'basic', username: 'admin', password: 'p@ss' }] },
      null,
    )).toBe(true)
  })

  it('still warns when only whitespace is typed (not a real value)', () => {
    expect(hasSignInSignal(
      { steps: [{ name: 'step-1', method: 'basic', loginUrl: '   ', username: '  ' }] },
      null,
    )).toBe(false)
  })
})

describe('shouldShowFoundSuggestion — when the found-address suggestion is shown', () => {
  const s = (over: Record<string, unknown>) => ({ loginUrl: 'https://app/login', ...over })
  it('shows when a found address differs from the saved one and is not dismissed', () => {
    expect(shouldShowFoundSuggestion(s({ suggestedLoginUrl: 'https://app/api/auth/login' }), false)).toBe(true)
  })
  it('hides when the found address equals the saved one', () => {
    expect(shouldShowFoundSuggestion(s({ suggestedLoginUrl: 'https://app/login' }), false)).toBe(false)
  })
  it('hides when there is no found address', () => {
    expect(shouldShowFoundSuggestion(s({}), false)).toBe(false)
  })
  it('hides when the tester dismissed it for the session', () => {
    expect(shouldShowFoundSuggestion(s({ suggestedLoginUrl: 'https://app/api/auth/login' }), true)).toBe(false)
  })
})

describe('applyFoundAddress — accepting the address OttoTester found', () => {
  it('moves the suggestion into loginUrl as the tester choice and clears the suggestion', () => {
    const out = applyFoundAddress({
      id: 'c1', roles: ['Applicant'],
      steps: [{
        name: 'step-1', method: 'basic',
        loginUrl: 'https://app.example.gov/login',
        suggestedLoginUrl: 'https://app.example.gov/api/auth/login',
        suggestedLoginUrlAt: '2026-08-20T00:00:00.000Z',
      }],
    })
    expect(out.steps[0].loginUrl).toBe('https://app.example.gov/api/auth/login')
    expect(out.steps[0].loginUrlSource).toBe('operator')
    expect(out.steps[0].suggestedLoginUrl).toBeUndefined()
    expect(out.steps[0].suggestedLoginUrlAt).toBeUndefined()
  })

  it('returns the credential unchanged when there is no suggestion', () => {
    const cred = { id: 'c1', roles: [], steps: [{ name: 'step-1', method: 'basic' as const, loginUrl: 'https://app/login' }] }
    expect(applyFoundAddress(cred)).toEqual(cred)
  })
})

describe('SignInMethodSection — read-out + Change opt-out', () => {
  it('shows the auto-detected helper by confidence and a Change control', () => {
    render(
      <SignInMethodSection
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        detected={{ libraryId: 'loginGov', name: 'Login.gov', confidence: 'high' }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect(screen.getByText('Using Login.gov')).toBeTruthy()
    expect(screen.getByRole('button', { name: /change/i })).toBeTruthy()
    // The raw picker is hidden until the operator clicks Change.
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('reveals the picker when Change is clicked (visible opt-out)', () => {
    render(
      <SignInMethodSection
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        detected={{ libraryId: 'loginGov', name: 'Login.gov', confidence: 'low' }}
        systemFixtures={fixtures}
        onChange={() => {}}
      />,
    )
    expect(screen.getByText('Looks like Login.gov')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /change/i }))
    expect(screen.getByRole('combobox')).toBeTruthy()
    // The opt-out paths are all reachable in the revealed picker.
    expect(screen.getByRole('option', { name: /Let OttoTester figure it out/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /My own login form \(username \+ password\)/ })).toBeTruthy()
  })

  it('emits the picker selection through onChange (opt-out to a built-in helper)', () => {
    const onChange = vi.fn()
    render(
      <SignInMethodSection
        credentialId="cred-1"
        step1Method="basic"
        binding={undefined}
        detected={null}
        systemFixtures={fixtures}
        onChange={onChange}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /change/i }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'library:okta' } })
    expect(onChange).toHaveBeenCalledWith({
      method: 'basic',
      binding: { mode: 'library', libraryId: 'okta', libraryVersion: 1 },
    })
  })
})

describe('StepFieldGrid — login fields switch on the step method', () => {
  it('renders username + password for a basic step (and no method dropdown)', () => {
    const { container } = render(
      <StepFieldGrid step={{ name: 'step-1', method: 'basic' }} onChange={() => {}} />,
    )
    // Every field carries a visible label — assert the labels, not
    // the placeholders (which vanish once a field is filled).
    expect(screen.getByText('Username or email')).toBeTruthy()
    expect(screen.getByText('Password')).toBeTruthy()
    // The extracted grid never renders a method dropdown — that lives on
    // the sign-in picker (step 1) or the StepCard header (steps 2+).
    expect(container.querySelectorAll('select').length).toBe(0)
  })

  it('adds the authenticator-code field for an mfa step, in plain language', () => {
    render(<StepFieldGrid step={{ name: 'step-1', method: 'mfa' }} onChange={() => {}} />)
    expect(screen.getByText('Authenticator code (TOTP secret)')).toBeTruthy()
  })

  it('writes the typed value back through onChange', () => {
    const onChange = vi.fn()
    render(<StepFieldGrid step={{ name: 'step-1', method: 'basic' }} onChange={onChange} />)
    fireEvent.change(screen.getByPlaceholderText('e.g. jane@example.gov'), { target: { value: 'admin@example.com' } })
    expect(onChange).toHaveBeenCalledWith({ username: 'admin@example.com' })
  })
})

describe('StepFieldGrid — whitespace warning on bearer fields', () => {
  it('warns when a password has trailing whitespace, and its button trims it (AC 5, 6)', () => {
    const onChange = vi.fn()
    render(<StepFieldGrid step={{ name: 'step-1', method: 'basic', password: 'hunter2 ' }} onChange={onChange} />)
    expect(screen.getByText(/ends with a space/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /remove the space from the password/i }))
    expect(onChange).toHaveBeenCalledWith({ password: 'hunter2' })
  })

  it('names a leading line break in a bearer token, and does not touch the value on its own (AC 6)', () => {
    const onChange = vi.fn()
    render(<StepFieldGrid step={{ name: 'step-1', method: 'bearer', token: '\ntok' }} onChange={onChange} />)
    expect(screen.getByText(/starts with a line break/i)).toBeTruthy()
    // Presentation only — nothing blocks saving, and ignoring it (not clicking
    // the button) leaves the value byte-for-byte unchanged.
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows no warning for a clean value or internal spaces (AC 7)', () => {
    render(<StepFieldGrid step={{ name: 'step-1', method: 'basic', password: 'correct horse battery' }} onChange={() => {}} />)
    expect(screen.queryByRole('button', { name: /remove the/i })).toBeNull()
  })

  it('warns on a client secret with surrounding whitespace, and its button trims it (AC 5)', () => {
    const onChange = vi.fn()
    render(<StepFieldGrid step={{ name: 'step-1', method: 'oauth', clientSecret: 'sec ' }} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /remove the space from the client secret/i }))
    expect(onChange).toHaveBeenCalledWith({ clientSecret: 'sec' })
  })
})
