/**
 * Locks the contract on the Okta system-fixture template, the
 * second curated provider after Login.gov. What matters here:
 *   - USERNAME / PASSWORD / LOGIN_URL are required; TOTP_SECRET is OPTIONAL
 *     (a password-only Okta account is valid),
 *   - the recipe adapts to BOTH widget generations (Classic single-form and
 *     OIE identifier-first) at run time,
 *   - the one-time-code step runs only when a secret is configured,
 *   - no silent host fallback, self-contained recipe, reach-the-app gate,
 *   - the structured selector + IdP-pattern exports the resolver shares.
 */
import { describe, it, expect } from 'vitest'
import { oktaTemplate, OKTA_SELECTORS, OKTA_IDP_PATTERN } from '@server/application/fixtures/library/okta.js'

describe('okta template', () => {
  it('requires USERNAME / PASSWORD, and the sign-in address only when there is no recording — never TOTP_SECRET', () => {
    // The sign-in address is required only when no recorded sign-in
    // path exists to replay; a recording reaches the form on its own.
    const spec = oktaTemplate.specTemplate
    expect(spec).toContain('hasRecordingRoute')
    expect(spec).toContain("['USERNAME', 'PASSWORD']")
    expect(spec).toContain("['USERNAME', 'PASSWORD', 'LOGIN_URL']")
    // TOTP must not be a required env var — a password-only account is valid.
    expect(spec).not.toMatch(/assertCredentialEnv\([^)]*TOTP_SECRET/)
  })

  it('declares USERNAME / PASSWORD / LOGIN_URL as required fields, omitting TOTP_SECRET', () => {
    expect(oktaTemplate.requiredFields).toEqual(['USERNAME', 'PASSWORD', 'LOGIN_URL'])
    expect(oktaTemplate.requiredFields).not.toContain('TOTP_SECRET')
  })

  it('runs the one-time-code step only when Okta actually asks for a code', () => {
    // Whether a code is needed is decided by what the provider does,
    // not by whether a secret happens to be configured. Okta signs a trusted
    // browser straight in even on an enrolled account.
    expect(oktaTemplate.specTemplate).toContain("if (afterPassword === 'code-requested') {")
    expect(oktaTemplate.specTemplate).toContain('const totpSecret = process.env.AUTH_{{ROLE_UPPER}}_TOTP_SECRET')
  })

  it('says so plainly when Okta asks for a code and no secret is saved', () => {
    // The one new failure mode the race introduces: a password-only role that
    // Okta challenges anyway. Stalling on a field we can never fill tells the
    // operator nothing.
    expect(oktaTemplate.specTemplate).toContain('no one-time-code secret is saved for this role')
  })

  it('adapts to BOTH Classic (single-form) and OIE (identifier-first) layouts', () => {
    // The layout probe: after filling the username, wait briefly for a same-
    // screen password (Classic) before falling back to the OIE second screen.
    expect(oktaTemplate.specTemplate).toContain('passwordOnThisScreen')
    expect(oktaTemplate.specTemplate).toMatch(/if \(passwordOnThisScreen\)[\s\S]*else/)
  })

  it('reaches the form by walking the server-built sign-in route plan, with no hard-coded Okta host fallback', () => {
    // The single hard-coded goto to AUTH_<ROLE>_LOGIN_URL is gone; the recipe
    // now walks the ordered route plan (address → recording) the server built.
    expect(oktaTemplate.specTemplate).toContain("reachSignInForm(page, '{{ROLE}}', process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)")
    expect(oktaTemplate.specTemplate).not.toMatch(/\|\|\s*['"]https:\/\//)
  })

  it('keeps the once-per-run session-reuse short-circuit (now plan-driven)', () => {
    expect(oktaTemplate.specTemplate).toContain('tryReuseSavedSession')
    expect(oktaTemplate.specTemplate).toContain('addCookies')
    // The strengthened reuse (landing-page positive evidence) is spliced.
    expect(oktaTemplate.specTemplate).toContain('signInPlanLandingUrl')
    expect(oktaTemplate.specTemplate).toContain('samePageUrl')
  })

  it('catches a "passing" spec that did not actually reach the app, then saves the session', () => {
    expect(oktaTemplate.specTemplate).toMatch(/if \(!\(await waitForSignedIn\(page, \d+\)\)\) \{/)
    expect(oktaTemplate.specTemplate).toContain('await page.context().storageState({ path: statePath })')
  })

  it('waits for the app OAuth callback to finish before saving the session', () => {
    // Leaving Okta is reached mid-redirect: the app's own callback URL is
    // already off the Okta host while the session cookie is still unset, so
    // this template used to save a logged-out session. Login.gov gained this
    // wait earlier; Okta inherits it from the shared oracle.
    expect(oktaTemplate.specTemplate).toContain('CALLBACK_PARAM_PATTERN = /[?&](?:code|state)=/')
    expect(oktaTemplate.specTemplate).toContain('!CALLBACK_PARAM_PATTERN.test(url)')
    const reachedIdx = oktaTemplate.specTemplate.indexOf('await waitForSignedIn(page,')
    const saveIdx = oktaTemplate.specTemplate.lastIndexOf('storageState({ path: statePath })')
    expect(reachedIdx).toBeGreaterThan(-1)
    expect(reachedIdx).toBeLessThan(saveIdx)
  })

  it('uses that same oracle for the session-reuse short-circuit', () => {
    expect(oktaTemplate.specTemplate).toMatch(/tryReuseSavedSession[\s\S]*if \(isSignedIn\(page\)\)/)
    expect(oktaTemplate.specTemplate).not.toMatch(/if \(!IDP_HOST_PATTERN\.test\(page\.url\(\)\)\)/)
  })

  it('keeps the v4-style selector hardening (:not([type="hidden"]) on every OR branch)', () => {
    // Each FIELD selector's OR branch excludes hidden inputs — the same guard
    // that stopped Login.gov's hidden CSRF input from poisoning .first(). The
    // rejection (text= engine) and chooser (anchor link) selectors are not
    // field inputs, so the guard doesn't apply to them.
    for (const sel of [OKTA_SELECTORS.username, OKTA_SELECTORS.password, OKTA_SELECTORS.submit, OKTA_SELECTORS.mfa]) {
      for (const branch of sel.split(',')) {
        expect(branch).toContain(':not([type="hidden"])')
      }
    }
  })

  it('exposes chooser selectors that target the OIE authenticator options by aria-label', () => {
    // OIE's "select an authenticator" options are <a class="select-factor">
    // distinguished only by aria-label, so the chooser selectors key off it.
    expect(OKTA_SELECTORS.choosePassword).toBe('a.select-factor[aria-label*="Password" i]')
    expect(OKTA_SELECTORS.chooseGoogleAuth).toBe('a.select-factor[aria-label*="Google Authenticator" i]')
  })

  it('clicks through the OIE authenticator chooser when it appears (v2)', () => {
    // A fresh browser context (no remembered method) hits the chooser; the
    // recipe picks Password before the password field and Google Authenticator
    // before the code field, and no-ops when no chooser shows.
    expect(oktaTemplate.specTemplate).toContain('chooseAuthenticatorIfPresent')
    expect(oktaTemplate.specTemplate).toContain(OKTA_SELECTORS.choosePassword)
    expect(oktaTemplate.specTemplate).toContain(OKTA_SELECTORS.chooseGoogleAuth)
  })

  it('keeps the OIE password and one-time-code fields apart (shared name=credentials.passcode)', () => {
    // Password pins [type="password"]; the code selector excludes it, so the
    // two never cross-match on their respective OIE screens.
    expect(OKTA_SELECTORS.password).toContain('input[name="credentials.passcode"][type="password"]')
    expect(OKTA_SELECTORS.mfa).toContain('input[name="credentials.passcode"]:not([type="password"])')
  })

  it('matches standard Okta hosts but not Login.gov or a custom domain', () => {
    expect(OKTA_IDP_PATTERN.test('https://dev-12345.okta.com/oauth2/v1/authorize')).toBe(true)
    expect(OKTA_IDP_PATTERN.test('https://acme.oktapreview.com/')).toBe(true)
    expect(OKTA_IDP_PATTERN.test('https://acme.okta-emea.com/')).toBe(true)
    expect(OKTA_IDP_PATTERN.test('https://dev-1.okta.com:443/login')).toBe(true) // explicit port
    // Custom domains are the documented out-of-scope case (auto-detect won't
    // fire) and Login.gov must never match the Okta pattern.
    expect(OKTA_IDP_PATTERN.test('https://login.acme.com/')).toBe(false)
    expect(OKTA_IDP_PATTERN.test('https://secure.login.gov/')).toBe(false)
    // A lookalike host must not match (the dot before okta is load-bearing).
    expect(OKTA_IDP_PATTERN.test('https://evil-okta.com/')).toBe(false)
  })

  it('does NOT false-match an Okta address embedded in an app URL', () => {
    // The pattern is applied to FULL URLs (precondition, discovery, the
    // reached-the-app oracle), so an Okta host in a path/query must not match
    // — otherwise sign-in would be wrongly refused or wrongly called done.
    expect(OKTA_IDP_PATTERN.test('https://app.example.com/cb?returnTo=https://acme.okta.com/x')).toBe(false)
    expect(OKTA_IDP_PATTERN.test('https://app.example.com/okta.com/help')).toBe(false)
  })

  it('lists the standard Okta domains for host auto-detection', () => {
    expect(oktaTemplate.urlPatterns).toEqual(['okta.com', 'oktapreview.com', 'okta-emea.com'])
  })

  it('is at least version 3 (shared post-password race + callback wait)', () => {
    expect(oktaTemplate.version).toBeGreaterThanOrEqual(5)
  })
})
