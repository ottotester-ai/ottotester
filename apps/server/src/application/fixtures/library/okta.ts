/**
 * Okta pre-canned fixture template.
 *
 * Okta is the dominant commercial identity provider, so a curated sign-in
 * helper for it opens far more customer apps than Login.gov. This mirrors
 * the Login.gov template (`loginGov.ts`) — the canonical model — and adds
 * the two things Okta needs that Login.gov doesn't:
 *
 *   1. **Two widget generations on one recipe.** Okta ships the default
 *      hosted Sign-In Widget in two shapes, and a customer org can be on
 *      either:
 *        - **Classic** — username AND password on one screen, one submit.
 *        - **Identity Engine (OIE)** — identifier-first: username, submit,
 *          THEN password on the next screen, submit again.
 *      The recipe doesn't branch on a config flag (it can't see one); it
 *      detects the layout at run time. After filling the username it waits
 *      briefly for a password field on the SAME screen. Present → Classic
 *      (fill it, submit once). Absent → OIE (submit the identifier, wait
 *      for the password screen, fill, submit). One recipe, both flows.
 *
 *      v2 also handles OIE's "select an authenticator" chooser, which a
 *      fresh browser context hits (the field-direct flow only happens for a
 *      returning user whose method Okta remembered). When several methods
 *      qualify, OIE shows a selection screen first — once after the identifier
 *      (pick Password) and again after the password (pick the MFA factor). The
 *      recipe clicks the right option when the chooser appears and no-ops when
 *      it doesn't, so remembered-method and single-factor flows are unaffected.
 *
 *   2. **Optional one-time code.** Unlike Login.gov (TOTP always), an Okta
 *      test account may be password-only OR enrolled in an authenticator-
 *      app code (TOTP). So `TOTP_SECRET` is NOT required: the recipe runs
 *      the one-time-code step only when a secret is configured AND Okta
 *      actually prompts for a code. A password-only account skips it
 *      entirely — no wasted wait. The TOTP step itself reuses Login.gov's
 *      exact lockout-aware path (fresh-window guard, MFA-visible gate,
 *      3-attempt rejection-aware retry).
 *
 * Supported (the honest 80/20):
 *   - Default Okta-hosted Sign-In Widget, Classic and OIE.
 *   - Password-only and password + authenticator-app code (TOTP) accounts.
 *   - Standard Okta hosts: *.okta.com, *.oktapreview.com, *.okta-emea.com.
 *
 * Out of scope (documented; falls through to the generic saved-sign-in path):
 *   - Okta Verify push, SMS/email one-time codes, security questions,
 *     WebAuthn/FIDO2 — not headlessly automatable.
 *   - Heavily restyled widgets with non-standard selectors.
 *   - Custom domains (login.acme.com): host auto-detection won't fire, so
 *     the operator points the credential's sign-in address at it by hand;
 *     the recipe still runs once on that page.
 *
 * As with Login.gov, `LOGIN_URL` is required — there is no universal Okta
 * host to fall back to (every tenant differs), and a silent default would
 * submit credentials against the wrong place with no usable signal.
 *
 * Selectors are read from the open-source `okta-signin-widget` DOM contract
 * (Classic + OIE), OR-unioned so one recipe covers both. Each branch carries
 * `:not([type="hidden"])` — the same v4 Login.gov hardening that stops a
 * hidden CSRF/state input from poisoning `.first()`. The OIE password and
 * one-time-code fields share `name="credentials.passcode"`, so the password
 * selector pins `[type="password"]` and the code selector excludes it
 * (`:not([type="password"])`) — that's what keeps the two apart on the two
 * different screens.
 *
 * v3 takes the post-password step and the signed-in oracle from the
 * shared emitted source in `signInSteps.ts`. Two things change here. Okta's
 * optional-code handling was the model the fix was built from, but it was
 * still the shape that turns a stalled provider page into a silent pass —
 * skipping the code step and carrying on having established nothing — so it
 * becomes an explicit race with an observed success. And the reached-the-app
 * bar now waits for the app's OAuth callback to finish rather than merely
 * for the browser to leave Okta: the callback URL is already off the Okta
 * host while the session cookie is still unset, so this template had been
 * saving a logged-out session. Login.gov gained that wait earlier;
 * Okta never did, which is the drift a shared source removes.
 *
 * Bump `version` on any material `specTemplate` edit so variant copies can
 * surface "new version available".
 */
import type { SystemFixtureTemplate } from './types.js'
import { emitSignedInOracle, emitPostPasswordRace, emitReachSignInForm, emitReuseSavedSession, indent, REACHED_APP_TIMEOUT_MS } from './signInSteps.js'

// Okta form-fill selectors. ONE source of truth — the spec template below
// interpolates them, and the planner-time `sign_in_resolver` tool imports
// them via `OKTA_SELECTORS` so editing a selector here updates both the
// emitted setup spec AND the in-place sign-in tool.
const USERNAME_SELECTOR =
  'input[name="identifier"]:not([type="hidden"]), input[name="username"]:not([type="hidden"]), input#okta-signin-username:not([type="hidden"])'
const PASSWORD_SELECTOR =
  'input[name="credentials.passcode"][type="password"]:not([type="hidden"]), input[name="password"]:not([type="hidden"]), input#okta-signin-password:not([type="hidden"]), input[type="password"]:not([type="hidden"])'
const SUBMIT_SELECTOR =
  'input[type="submit"]:not([type="hidden"]), button[type="submit"]:not([type="hidden"]), input#okta-signin-submit:not([type="hidden"])'
// The one-time-code field. Excludes [type="password"] so it never re-matches
// the OIE password input (which shares name="credentials.passcode").
const MFA_SELECTOR =
  'input[autocomplete="one-time-code"]:not([type="hidden"]), input[name="credentials.passcode"]:not([type="password"]):not([type="hidden"]), input[name="answer"]:not([type="hidden"])'
const REJECTION_SELECTOR = 'text=/incorrect|invalid|doesn.t match|try again|unable to sign in/i'
// What Okta says when it has REJECTED us — narrower than the selector
// above, and used only by the post-password race. "try again" is common
// furniture on a one-time-code screen, and an error branch that wins on
// furniture reports a working MFA page as a rejected sign-in. Losing a
// fast-fail costs thirty seconds; a false positive breaks the sign-in.
// Same split as Login.gov — fixing one provider and not the other is the
// drift the shared race exists to prevent.
const SIGN_IN_REJECTED_SELECTOR =
  'text=/incorrect|invalid|doesn.t match|unable to sign in|too many|locked/i'
// OIE authenticator chooser ("Verify with…" / "Select an authenticator").
// When several methods qualify, OIE interposes a selection screen BEFORE the
// field — once after the identifier (pick Password) and again after the
// password (pick the MFA factor). Each option is an `<a class="select-factor">`
// whose only distinguishing attribute is its `aria-label` (the `data-se` and
// `class` are identical across options). Confirmed against a live Okta OIE
// tenant. Caveat: the aria-label is English
// prose, so this matches English-locale orgs ONLY. On a localized org the host
// still matches `okta.com`, so the curated helper is still chosen — but these
// labels won't match, the chooser click no-ops, and the recipe then stalls and
// fails on the field that never appears. There is no automatic fallback;
// localized orgs aren't supported yet (a future enhancement could key off a
// locale-stable attribute or detect an unrecognized chooser and bail cleanly).
const CHOOSE_PASSWORD_SELECTOR = 'a.select-factor[aria-label*="Password" i]'
const CHOOSE_GOOGLE_AUTH_SELECTOR = 'a.select-factor[aria-label*="Google Authenticator" i]'

/** Structured selector export for the planner-time `sign_in_resolver` tool
 * handler. The same selectors are interpolated into `SPEC_TEMPLATE` below
 * (the script the admin viewer renders), so the operator editing this file
 * updates one place and both consumers (the setup spec at replay, the
 * in-place sign-in tool at planning) read the new selectors. */
export const OKTA_SELECTORS = {
  username: USERNAME_SELECTOR,
  password: PASSWORD_SELECTOR,
  submit: SUBMIT_SELECTOR,
  mfa: MFA_SELECTOR,
  rejection: REJECTION_SELECTOR,
  choosePassword: CHOOSE_PASSWORD_SELECTOR,
  chooseGoogleAuth: CHOOSE_GOOGLE_AUTH_SELECTOR,
} as const

/** Elements worth naming when a sign-in stops without an explanation.
 * Reported by the shared failure detail, so an operator can tell "the form
 * never submitted" from "it submitted and nothing came back" without a
 * whole-page dump. */
export const OKTA_LANDMARKS = [
  { label: 'username field', selector: USERNAME_SELECTOR },
  { label: 'password field', selector: PASSWORD_SELECTOR },
  { label: 'one-time-code field', selector: MFA_SELECTOR },
  { label: 'authenticator chooser', selector: CHOOSE_PASSWORD_SELECTOR + ', ' + CHOOSE_GOOGLE_AUTH_SELECTOR },
]

/** IdP host pattern. Standard Okta domains only (a custom domain is the
 * documented out-of-scope case — it falls through to the generic saved-
 * sign-in path). Anchored to the URL's scheme + host so it can't false-match
 * an Okta address embedded in an app URL's path or query (e.g. a `returnTo=`
 * param) — the precondition, discovery, and the reached-the-app oracle all
 * apply it to FULL URLs, so a substring match there would wrongly refuse a
 * sign-in or wrongly claim "still on the provider". Used by the spec
 * template's reuse short-circuit + the final
 * reached-the-app assertion, and exported so the sign-in resolver tool can
 * confirm it left the IdP host. */
export const OKTA_IDP_PATTERN =
  /^https?:\/\/([^\/?#@]*@)?[^\/?#:]*\.(okta\.com|oktapreview\.com|okta-emea\.com)(?=[:\/?#]|$)/i

const SPEC_TEMPLATE = `import { test, expect } from '@playwright/test'
import * as fs from 'node:fs'
import { claimFreshTotp, assertCredentialEnv } from '../totp.js'

const IDP_HOST_PATTERN = ${OKTA_IDP_PATTERN}

${emitSignedInOracle({
  idpPatternExpr: 'IDP_HOST_PATTERN',
  landmarks: OKTA_LANDMARKS,
})}

${emitReachSignInForm({ identifierSelector: USERNAME_SELECTOR })}

${emitReuseSavedSession()}

/**
 * OIE interposes a "select an authenticator" screen when several methods
 * qualify. If the named option is showing, click it to reach its field;
 * otherwise do nothing — a returning user (remembered method) or a single-
 * factor step goes straight to the field. Waits briefly so a slow-rendering
 * chooser is still caught, and swallows the timeout when no chooser appears.
 */
async function chooseAuthenticatorIfPresent(page, optionSelector) {
  const option = page.locator(optionSelector).first()
  let present = false
  try {
    await option.waitFor({ state: 'visible', timeout: 5000 })
    present = true
  } catch {
    // No chooser this step (waitFor timed out) — proceed to the field directly.
    return
  }
  // The chooser IS showing — let a click failure (overlay, detached element)
  // surface as the real error instead of masking it as a later field timeout.
  await option.click()
}

test('Login as {{ROLE}} via Okta', async ({ page }) => {
  // The ordered sign-in route plan the server prepared for this role
  // (typed address → recorded path → discovered address).
  const signInPlan = parseSignInPlan(process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)

  // Fail loud if a required env var is missing. USERNAME / PASSWORD are
  // required; TOTP_SECRET is OPTIONAL (a password-only Okta account is valid).
  // The sign-in address is required only when there is no recorded sign-in
  // path to replay — a recording reaches the form on its own.
  const hasRecordingRoute = signInPlan.routes.some((r) => r.type === 'recording')
  assertCredentialEnv('{{ROLE}}', hasRecordingRoute
    ? ['USERNAME', 'PASSWORD']
    : ['USERNAME', 'PASSWORD', 'LOGIN_URL'])

  const statePath = '.auth/{{ROLE}}.json'

  // Once-per-run reuse. If a saved session from earlier in this run still
  // works, skip the sign-in entirely.
  if (await tryReuseSavedSession(page, statePath, process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)) return

  // Fresh sign-in. Walk the sign-in routes in order until one reaches the
  // provider's form: an address route navigates straight to it; a recorded
  // route replays the captured path. A recorded route that no longer reaches
  // the form reports itself for re-capture and the chain tries the next route.
  await reachSignInForm(page, '{{ROLE}}', process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)

  // Identifier (username) step — same on both widget generations.
  await page.locator('${USERNAME_SELECTOR}').first().fill(process.env.AUTH_{{ROLE_UPPER}}_USERNAME)

  // Adapt to the widget layout. Classic shows the password on the SAME
  // screen as the username (fill it, one submit). OIE (identifier-first)
  // reveals the password only after submitting the identifier. We wait
  // briefly for a same-screen password field to decide which we're on.
  const passwordField = page.locator('${PASSWORD_SELECTOR}').first()
  let passwordOnThisScreen = false
  try {
    await passwordField.waitFor({ state: 'visible', timeout: 2000 })
    passwordOnThisScreen = true
  } catch {
    // No same-screen password → OIE identifier-first.
  }
  if (passwordOnThisScreen) {
    await passwordField.fill(process.env.AUTH_{{ROLE_UPPER}}_PASSWORD)
    await page.locator('${SUBMIT_SELECTOR}').first().click()
  } else {
    await page.locator('${SUBMIT_SELECTOR}').first().click()
    // OIE may interpose an authenticator chooser before the password. If a
    // "Password" option appears, pick it; otherwise OIE goes straight to the
    // password field (e.g. a returning user). No-op when absent.
    await chooseAuthenticatorIfPresent(page, '${CHOOSE_PASSWORD_SELECTOR}')
    await passwordField.waitFor({ state: 'visible', timeout: 30000 })
    await passwordField.fill(process.env.AUTH_{{ROLE_UPPER}}_PASSWORD)
    await page.locator('${SUBMIT_SELECTOR}').first().click()
  }

  // What happens after the password is not fixed. An Okta account may be
  // password-only, or enrolled in an authenticator-app code, and even an
  // enrolled account is signed straight in when Okta already trusts the
  // browser. So wait for whichever comes first rather than assuming.
${indent(emitPostPasswordRace({ mfaSelector: `${MFA_SELECTOR}, ${CHOOSE_GOOGLE_AUTH_SELECTOR}`, errorSelector: SIGN_IN_REJECTED_SELECTOR }), '  ')}

  if (afterPassword === 'code-requested') {
    const totpSecret = process.env.AUTH_{{ROLE_UPPER}}_TOTP_SECRET
    if (!totpSecret) {
      // Okta wants a code and this role has none saved. Saying so beats
      // stalling on a field we could never fill.
      throw new Error('Okta asked for a one-time code, but no one-time-code secret is saved for this role. Add one in Test Data, then run again.')
    }
    // OIE interposes a "which factor" chooser BEFORE the code field, so the
    // chooser counts as a code request too. Pick the authenticator if that
    // is what we are looking at, then wait for the field itself.
    await chooseAuthenticatorIfPresent(page, '${CHOOSE_GOOGLE_AUTH_SELECTOR}')
    const codeField = page.locator('${MFA_SELECTOR}').first()
    await codeField.waitFor({ state: 'visible', timeout: 15000 })

    let codeAccepted = false
    for (let attempt = 1; attempt <= 3 && !codeAccepted; attempt++) {
      // Claim a fresh, not-yet-used 30s code window for this secret —
      // skips the dying seconds of a window AND never re-submits a code a
      // recent sign-in already spent, which Okta would reject and count
      // against lockout.
      const code = await claimFreshTotp(totpSecret)
      await codeField.fill(code)
      await page.locator('${SUBMIT_SELECTOR}').first().click()

      // Race a rejection banner against a successful navigation. No banner
      // within 5s → the code was accepted; banner → wait a full window.
      const rejection = page.locator('${REJECTION_SELECTOR}').first()
      try {
        await expect(rejection).toBeVisible({ timeout: 5000 })
        await page.waitForTimeout(30000)
      } catch {
        codeAccepted = true
      }
    }
  } else if (afterPassword !== 'signed-in') {
    // Say which of the two failures this was, then what the page showed.
    const why = afterPassword === 'provider-error'
      ? 'Okta rejected the sign-in'
      : 'Okta neither asked for a one-time code nor returned to the app'
    throw new Error(why + ' — ' + (await signInFailureDetail(page, '${REJECTION_SELECTOR}')))
  }

  // Reached the app? Both paths answer to the same bar — the one that
  // catches a "passing" spec that never authenticated. Leaving the IdP is
  // not enough on its own: the app's own OAuth callback URL is already off
  // the IdP host while the session cookie is still unset, so saving there
  // snapshots a logged-out page and every dependent test runs
  // unauthenticated. This template had that bug until the shared oracle
  // closed it.
  if (!(await waitForSignedIn(page, ${REACHED_APP_TIMEOUT_MS}))) {
    throw new Error('Okta sign-in did not reach the app — ' + (await signInFailureDetail(page, '${REJECTION_SELECTOR}')))
  }
  await page.context().storageState({ path: statePath })
})
`

export const oktaTemplate: SystemFixtureTemplate = {
  id: 'okta',
  name: 'Okta',
  description:
    'Okta hosted Sign-In Widget (Classic and Identity Engine). Password-only or authenticator-app code (TOTP).',
  urlPatterns: ['okta.com', 'oktapreview.com', 'okta-emea.com'],
  // Non-sign-in pages on Okta's own domains. A host match on one of these
  // paths is the end-user dashboard / a docs/account page, not the auth
  // entry point, so it must not trigger the helper (the same rule as
  // Login.gov). Kept clear of the real sign-in paths (the tenant root and
  // /oauth2/.../authorize, /login/login.htm).
  negativePatterns: ['/enduser', '/app/UserHome', '/signout', '/help', '/signin/register', '/signin/forgot-password'],
  specTemplate: SPEC_TEMPLATE,
  // TOTP_SECRET is intentionally absent — an Okta account may be password-
  // only. The recipe runs the one-time-code step only when a secret is set.
  requiredFields: ['USERNAME', 'PASSWORD', 'LOGIN_URL'],
  // App-side auth-entry path candidates the sign_in_resolver success path
  // probes against the variant's baseUrl. Same generic shape as
  // Login.gov — an Okta-federated app exposes one of these and 3xx-redirects
  // to its Okta tenant; the first hit is saved as the credential's loginUrl.
  authEntryPathHints: ['/api/auth/login', '/auth/login', '/login', '/sign-in', '/signin'],
  // v6 reaches the form by walking the server-prepared sign-in route
  // plan (typed address → recorded path → discovered address) instead of a
  // single hardcoded goto, and requires the sign-in address only when no
  // recorded path exists to replay.
  // v3 — the post-password step and the signed-in oracle now come from the
  // shared emitted source, so this template waits for the app's OAuth
  // callback to finish before saving the session and answers to the
  // same bar as Login.gov. v2 handled the OIE "select an
  // authenticator" chooser that a fresh context hits.
  version: 6,
  // Okta locks an account / factor after repeated failures; surface the
  // same lockout signals the resolver and runtime watch for.
  lockoutSignals: {
    domPattern: 'locked|too many|temporarily|unable to sign in',
    statusCodes: [429],
  },
}
