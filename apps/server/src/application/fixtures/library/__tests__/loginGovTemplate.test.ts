/**
 * Locks the contract on the restored v4-shaped Login.gov template:
 *   - the script is self-contained (the form-fill recipe lives here, not
 *     behind an extracted `signInGov`/`loginGovAuthContext`),
 *   - `LOGIN_URL` is required (no silent prod fallback — that trap submitted
 *     sandbox credentials against prod with no usable signal),
 *   - the once-per-run reuse short-circuit is inlined so the operator sees it
 *     alongside the rest of the sign-in flow in the admin viewer.
 */
import { describe, it, expect } from 'vitest'
import { loginGovTemplate } from '@server/application/fixtures/library/loginGov.js'

describe('loginGov template — restored v4 shape', () => {
  it('asserts USERNAME / PASSWORD / TOTP_SECRET, and the sign-in address only when there is no recording', () => {
    // Fail loud if a credential is missing. The sign-in address is required
    // only when no recorded sign-in path exists to replay — a recording
    // reaches the form on its own, so demanding the address too would block it.
    const spec = loginGovTemplate.specTemplate
    expect(spec).toContain('hasRecordingRoute')
    expect(spec).toContain("['USERNAME', 'PASSWORD', 'TOTP_SECRET']")
    expect(spec).toContain("['USERNAME', 'PASSWORD', 'TOTP_SECRET', 'LOGIN_URL']")
  })

  it('has no hard-coded production Login.gov host fallback', () => {
    // No `|| 'https://secure.login.gov/'` (or any secure.login.gov literal)
    // — the URL comes only from AUTH_<ROLE>_LOGIN_URL.
    expect(loginGovTemplate.specTemplate).not.toContain('secure.login.gov')
    expect(loginGovTemplate.specTemplate).not.toMatch(/\|\|\s*['"]https:\/\//)
  })

  it('reaches the form by walking the server-built sign-in route plan (self-contained recipe)', () => {
    // The form-fill recipe is still inline in this template — no extracted
    // factory call (signInGov / loginGovAuthContext are deleted) — but the
    // single hard-coded goto is replaced by a walk of the ordered route plan.
    expect(loginGovTemplate.specTemplate).toContain("reachSignInForm(page, '{{ROLE}}', process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)")
    expect(loginGovTemplate.specTemplate).not.toContain('loginGovAuthContext')
    expect(loginGovTemplate.specTemplate).not.toContain('signInGov(')
  })

  it('inlines the once-per-run session-reuse short-circuit', () => {
    // The reuse helper is part of the visible script (not hidden behind a
    // `reuseSavedSessionIfValid` import). Lockout-safety: at most one real
    // sign-in per run across planner/generator/execute.
    expect(loginGovTemplate.specTemplate).toContain('tryReuseSavedSession')
    expect(loginGovTemplate.specTemplate).toContain('addCookies')
    expect(loginGovTemplate.specTemplate).not.toContain('reuseSavedSessionIfValid')
    // The strengthened reuse (landing-page positive evidence) is spliced.
    expect(loginGovTemplate.specTemplate).toContain('signInPlanLandingUrl')
    expect(loginGovTemplate.specTemplate).toContain('samePageUrl')
  })

  it('keeps the v4 selector hardening (`:not([type="hidden"])` on every OR branch)', () => {
    // The :not([type="hidden"]) guards on the MFA-input and submit selectors
    // are what kept Login.gov's hidden CSRF inputs from poisoning .first().
    expect(loginGovTemplate.specTemplate).toMatch(/input\[name="code"\]:not\(\[type="hidden"\]\)/)
    expect(loginGovTemplate.specTemplate).toMatch(/button\[type="submit"\]:not\(:has-text\("Cancel"\)\):not\(\[type="hidden"\]\)/)
  })

  it('catches a "passing" spec that did not actually reach the app', () => {
    // The final gate before saving storageState verifies we are signed in —
    // off the IdP host AND past the app's OAuth callback. Without it a spec
    // could phantom-pass. The shared oracle replaced the bare `not.toHaveURL`
    // assertion so both providers apply the same bar and the
    // failure message names what the page showed.
    expect(loginGovTemplate.specTemplate).toMatch(/if \(!\(await waitForSignedIn\(page, \d+\)\)\) \{/)
    expect(loginGovTemplate.specTemplate).toContain('did not reach the app')
    expect(loginGovTemplate.specTemplate).toContain("await page.context().storageState({ path: statePath })")
  })

  it('bumped its version past the v9 extraction shape', () => {
    // A material specTemplate edit must bump version so variant copies can
    // surface "new version available".
    expect(loginGovTemplate.version).toBeGreaterThanOrEqual(10)
  })

  it('declares LOGIN_URL among its required fields (no silent default)', () => {
    expect(loginGovTemplate.requiredFields).toContain('LOGIN_URL')
  })
})
