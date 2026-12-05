/**
 * Login.gov system-fixture template content.
 *
 * The template is a curated, version-controlled login recipe copied into
 * variants on select. Two defects shaped it, and they are now answered by
 * one thing:
 *
 *   - Saving the session the moment we leave the IdP host captured a
 *     logged-out page, because the app's own OAuth callback URL
 *     (`.../auth/callback?code=...&state=...`) is ALSO off the IdP host and
 *     lands before the session cookie is set.
 *   - Waiting for the one-time-code field unconditionally reported a
 *     successful sign-in as a failure whenever Login.gov trusted the browser
 *     and never asked for a code.
 *
 * Both are answered by the shared signed-in oracle, so these tests pin that
 * the recipe decides "signed in" by the callback having cleared — not by
 * having filled a code, and not merely by having left the provider.
 */
import { describe, it, expect } from 'vitest'
import { loginGovTemplate } from '@server/application/fixtures/library/loginGov.js'

describe('loginGov system-fixture template', () => {
  const spec = loginGovTemplate.specTemplate

  it('requires the OAuth callback params to have cleared before saving storageState', () => {
    // The oracle's definition of signed-in includes the callback check, and
    // the recipe waits on that oracle before saving. Saving while the URL
    // still carries code=/state= captures the logged-out mid-redirect page.
    expect(spec).toContain('CALLBACK_PARAM_PATTERN = /[?&](?:code|state)=/')
    expect(spec).toContain('!CALLBACK_PARAM_PATTERN.test(url)')

    const reachedCheckIdx = spec.indexOf('await waitForSignedIn(page,')
    const saveIdx = spec.lastIndexOf('storageState({ path: statePath })')
    expect(reachedCheckIdx, 'reached-the-app wait present').toBeGreaterThan(-1)
    expect(saveIdx, 'storageState save present').toBeGreaterThan(-1)
    expect(reachedCheckIdx).toBeLessThan(saveIdx)
  })

  it('still proves it left the IdP host — as half of the oracle, not a separate bar', () => {
    // The IdP check was never dropped; it moved inside isSignedIn, where the
    // callback check sits beside it so the two cannot be applied separately.
    expect(spec).toContain('!IDP_HOST_PATTERN.test(url)')
    expect(spec).toMatch(/function isSignedIn\(page\)[\s\S]*IDP_HOST_PATTERN[\s\S]*CALLBACK_PARAM_PATTERN/)
  })

  it('uses that same oracle for the session-reuse short-circuit', () => {
    // Two answers to "are we signed in" is the drift the shared oracle
    // exists to remove — the reuse probe must not keep a weaker one.
    expect(spec).toMatch(/tryReuseSavedSession[\s\S]*if \(isSignedIn\(page\)\)/)
    expect(spec).not.toMatch(/if \(!IDP_HOST_PATTERN\.test\(page\.url\(\)\)\)/)
  })

  it('treats the one-time code as one possible outcome, never a requirement', () => {
    // The old shape waited for the code field unconditionally, so a trusted
    // browser (no code asked for) timed out on a sign-in that had worked.
    expect(spec).toContain("if (afterPassword === 'code-requested')")
    expect(spec).not.toMatch(/await expect\(mfaInput\)\.toBeVisible/)
  })

  it('keeps the curated robustness — session reuse + bounded TOTP retries', () => {
    expect(spec).toContain('tryReuseSavedSession')
    // The lockout-safe retry loop (never retry blindly).
    expect(spec).toMatch(/attempt <= 3/)
  })

  it('bumps version on the material specTemplate edit (drives copy "update available")', () => {
    expect(loginGovTemplate.version).toBe(16)
  })
})
