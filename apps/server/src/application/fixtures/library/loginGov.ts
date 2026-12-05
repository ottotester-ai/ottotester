/**
 * Login.gov pre-canned fixture template.
 *
 * Covers the standard Login.gov flow: email → password → submit → TOTP
 * code → submit. Operator wires `AUTH_<ROLE>_LOGIN_URL` to point at the
 * specific Login.gov deployment they target — production
 * (`https://secure.login.gov/`), the public sandbox
 * (`https://idp.int.identitysandbox.gov/`), or a custom deployment.
 *
 * v2 (2026-04-27) hardened the TOTP step to stop burning lockout
 * attempts. Login.gov locks accounts for ~4 weeks after 5 rejected
 * codes; v1 was generating codes immediately at fill time, so codes
 * generated in the dying seconds of a 30s window expired in flight and
 * counted as rejections. v2 adds:
 *   - `claimFreshTotp()` mints a reuse-safe one-time code (waits for a
 *     never-yet-used 30s window so a back-to-back sign-in can't re-submit
 *     an already-spent code the IdP would reject)
 *   - `expect(mfaInput).toBeVisible()` (web-first assertion) to gate
 *     code generation on the MFA prompt actually rendering, not on the
 *     fill-time auto-wait
 *   - 3-attempt retry loop that detects a rejection banner and waits
 *     a full 30s window before retrying
 *   - Submit selector tightened with `:not(:has-text("Cancel"))`
 *
 * v4 excludes `type="hidden"` inputs from every selector. The Login.gov
 * MFA page renders a hidden `<input name="code" type="hidden">` for
 * CSRF/form-state purposes earlier in DOM order than the visible
 * 6-digit TOTP input. The previous selector chain matched that hidden
 * input via the `input[name="code"]` branch; `.first()` then picked it
 * and `expect(mfaInput).toBeVisible()` timed out reporting "Received:
 * hidden" against `<input name="code" type="hidden"/>`. Adding
 * `:not([type="hidden"])` to each OR branch in both the MFA-input
 * locator AND the submit-button locator restores the intent ("first
 * VISIBLE element matching these attributes") without depending on a
 * Playwright-specific `:visible` pseudo. Applies symmetrically to the
 * submit-button selector even though only the MFA-input was observed
 * failing — same class of bug, same defense.
 *
 * Selectors carried forward from the previously-validated AuthProvider
 * implementation in commit 41f7d4a (subsequently deleted in the
 * fixtures-as-test-cases refactor). Widened to cover both legacy
 * Rails-style inputs (input#user_email, input[name=commit]) and the
 * modern USWDS form (button[type=submit], input[type=email]) — Login.gov
 * has shipped both shapes during ongoing UI work.
 *
 * v10 restores the script to its hand-edited v4 shape (the curated form-
 * fill recipe is one self-contained block here, visible end-to-end in the
 * `SystemFixture.specTemplate` viewer under Global Admin → System
 * Fixtures), with two minimal carry-forwards from earlier work this
 * session:
 *   - `LOGIN_URL` is required (no host fallback). An earlier default to
 *     production submitted sandbox credentials against prod and failed
 *     with "email or password is wrong" and no signal. An unset URL now
 *     fails loudly at `assertCredentialEnv`.
 *   - Once-per-run session reuse via `tryReuseSavedSession`, inlined at
 *     the top of the test. If `.auth/<role>.json` is present and still
 *     reaches the app (not the sign-in wall), the spec returns without
 *     attempting a fresh sign-in. Login.gov locks accounts after ~5
 *     rejected codes; reusing the per-run session keeps total sign-ins
 *     at one across planner + generator + execute.
 *
 * The earlier extraction of selectors + form-fill into `runtime.ts`
 * string constants (`SIGN_IN_GOV_FN_SOURCE`, `LOGIN_GOV_AUTH_CONTEXT_FN_SOURCE`)
 * is gone — the recipe lives here in one place, where the admin viewer
 * can show it and the operator can edit it.
 *
 * v11 hardens the post-auth bar before `storageState`.
 * v10's `not.toHaveURL(IDP_HOST_PATTERN)` only proved we left the IdP —
 * but the app's own OAuth callback URL (`.../auth/callback?code=...&state=...`)
 * is also off the IdP host, and the session cookie isn't set until the
 * app finishes the code exchange and redirects away. Saving there
 * snapshotted the logged-out mid-redirect state, so dependent tests ran
 * unauthenticated. v11 adds a `not.toHaveURL(/[?&](code|state)=/)` wait so
 * the callback params must clear before the session is saved. (Provider-
 * generic — it can't assert an app-specific signed-in element.)
 *
 * v12 stops treating the one-time code as mandatory. Login.gov
 * does not always ask for one — a browser it already trusts is signed
 * straight in — and waiting for that field unconditionally reported those
 * sign-ins as failures, after which the planner retried and spent real
 * attempts against the ~5-attempt lockout. Making the wait merely optional
 * would have traded that for a silent pass, so what replaces it is a race:
 * a code prompt, an arrival back at the app, a provider error, or nothing.
 * Success is arriving back at the app, never having filled a code. The
 * race, and the signed-in oracle it races against, are emitted from
 * `signInSteps.ts` so Okta answers to the same bar — the two providers had
 * drifted, which is the whole reason this shipped.
 *
 * v13 fixes the failure message, which v12 had broken in
 * the one place it mattered most. The planner runs this same recipe through
 * the MCP server's code sandbox, and that sandbox does not provide the URL
 * constructor — so the address in every in-place failure came out as
 * "(unknown page)" and told an operator nothing. The address is now parsed
 * by hand, the page title and the still-visible sign-in fields are named,
 * and the message says WHICH failure it was: rejected, or went quiet.
 *
 * Bump `version` on any material `specTemplate` edit so variant copies
 * can surface "new version available" in Phase 2.
 */
import type { SystemFixtureTemplate } from './types.js'
import { emitSignedInOracle, emitPostPasswordRace, emitReachSignInForm, emitReuseSavedSession, indent, REACHED_APP_TIMEOUT_MS } from './signInSteps.js'

// Login.gov form-fill selectors. ONE source of truth — the spec template
// below interpolates them, and the planner-time `sign_in_resolver` tool
// imports them via `LOGIN_GOV_SELECTORS` so editing a selector here
// updates both the emitted setup spec AND the in-place sign-in tool.
const EMAIL_SELECTOR = 'input#user_email:not([type="hidden"]), input[name="user[email]"]:not([type="hidden"]), input[type="email"]'
const PASSWORD_SELECTOR = 'input[name="user[password]"]:not([type="hidden"]), input[type="password"]'
const SUBMIT_SELECTOR = 'button[type="submit"]:not(:has-text("Cancel")):not([type="hidden"]), input[type="submit"]:not([type="hidden"]), input[name="commit"]:not([type="hidden"])'
const MFA_SELECTOR = 'input[autocomplete="one-time-code"]:not([type="hidden"]), input[name="code"]:not([type="hidden"]), input[maxlength="6"]:not([type="hidden"])'
// Login.gov's own rejection wording, taken verbatim from a failing run's
// trace rather than guessed. The page says "The email or password you've
// entered is wrong. Try resetting your password." — and rate limiting says
// "...before trying again", which is why the alternation covers both the
// bare and the -ing form; the original pattern's "try again" matched
// neither message. A rejected
// password therefore looked identical to a page that did nothing: no code
// field, no recognised error, thirty seconds of silence. Rate limiting
// ("You have exceeded the maximum sign in attempts") was invisible the same
// way. Checked against the live sign-in page and the app's own pages, where
// this matches nothing.
const REJECTION_SELECTOR =
  'text=/invalid|incorrect|is wrong|do(es)? not match|try(ing)? again|new code|too many|locked|exceeded the maximum/i'

// What the provider says when it has REJECTED us — narrower than
// REJECTION_SELECTOR on purpose, and used only by the post-password race.
//
// The broad selector above matches "new code", which is furniture on the
// one-time-code page ("get a new code"), not an error. The race cannot
// tolerate that: if the error branch wins on furniture, a perfectly good
// MFA page is reported as a rejected sign-in. The risk is not hypothetical
// — the code input is inside a custom element that upgrades via JavaScript,
// while the surrounding troubleshooting text is plain server-rendered HTML,
// so the text really can be visible a beat before the input is.
//
// The two jobs also want opposite things. Losing a fast-fail costs thirty
// seconds and still produces a good diagnostic; a false positive breaks a
// sign-in that was working. So the race gets only wording that can mean
// nothing but "rejected".
const SIGN_IN_REJECTED_SELECTOR =
  'text=/invalid|incorrect|is wrong|do(es)? not match|too many|locked|exceeded the maximum/i'

/** Structured selector export for the planner-time `sign_in_resolver` tool
 * handler. The same selectors are interpolated into `SPEC_TEMPLATE` below
 * (the script the admin viewer renders), so the operator editing this file
 * updates one place and both consumers (the setup spec at replay, the
 * in-place sign-in tool at planning) read the new selectors. */
export const LOGIN_GOV_SELECTORS = {
  email: EMAIL_SELECTOR,
  password: PASSWORD_SELECTOR,
  submit: SUBMIT_SELECTOR,
  mfa: MFA_SELECTOR,
  rejection: REJECTION_SELECTOR,
} as const

/** Elements worth naming when a sign-in stops without an explanation.
 * Reported by the shared failure detail, so an operator can tell "the form
 * never submitted" from "it submitted and nothing came back" without a
 * whole-page dump. */
export const LOGIN_GOV_LANDMARKS = [
  { label: 'email field', selector: EMAIL_SELECTOR },
  { label: 'password field', selector: PASSWORD_SELECTOR },
  { label: 'one-time-code field', selector: MFA_SELECTOR },
]

/** IdP host pattern. Used by the spec template's reuse short-circuit + the
 * final reached-the-app assertion, and exported so the sign-in resolver
 * tool can confirm it left the IdP host. */
export const LOGIN_GOV_IDP_PATTERN = /login\.gov|identitysandbox\.gov/

const SPEC_TEMPLATE = `import { test, expect } from '@playwright/test'
import * as fs from 'node:fs'
import { claimFreshTotp, assertCredentialEnv } from '../totp.js'

const IDP_HOST_PATTERN = ${LOGIN_GOV_IDP_PATTERN}

${emitSignedInOracle({
  idpPatternExpr: 'IDP_HOST_PATTERN',
  landmarks: LOGIN_GOV_LANDMARKS,
})}

${emitReachSignInForm({ identifierSelector: EMAIL_SELECTOR })}

${emitReuseSavedSession()}

test('Login as {{ROLE}} via Login.gov', async ({ page }) => {
  // The ordered sign-in route plan the server prepared for this role
  // (typed address → recorded path → discovered address).
  const signInPlan = parseSignInPlan(process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)

  // Fail loud if a required env var is missing. The orchestrator sets these
  // from credentials configured in Test Data. The sign-in address is only
  // required when there is no recorded sign-in path to replay — a recording
  // reaches the form on its own, so demanding an address as well would block
  // the very thing that works.
  const hasRecordingRoute = signInPlan.routes.some((r) => r.type === 'recording')
  assertCredentialEnv('{{ROLE}}', hasRecordingRoute
    ? ['USERNAME', 'PASSWORD', 'TOTP_SECRET']
    : ['USERNAME', 'PASSWORD', 'TOTP_SECRET', 'LOGIN_URL'])

  const statePath = '.auth/{{ROLE}}.json'

  // Once-per-run reuse. If a saved session from earlier in this run still
  // works, skip the sign-in entirely.
  if (await tryReuseSavedSession(page, statePath, process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)) return

  // Fresh sign-in. Walk the sign-in routes in order until one reaches the
  // provider's form: an address route navigates straight to it; a recorded
  // route replays the captured path. A recorded route that no longer reaches
  // the form reports itself for re-capture and the chain tries the next route.
  await reachSignInForm(page, '{{ROLE}}', process.env.AUTH_{{ROLE_UPPER}}_SIGNIN_PLAN)

  // Email + password step
  await page.locator('${EMAIL_SELECTOR}').first().fill(process.env.AUTH_{{ROLE_UPPER}}_USERNAME)
  await page.locator('${PASSWORD_SELECTOR}').first().fill(process.env.AUTH_{{ROLE_UPPER}}_PASSWORD)
  await page.locator('${SUBMIT_SELECTOR}').first().click()

  // What happens after the password is not fixed. Login.gov asks for a
  // one-time code most of the time, but a browser it already trusts is
  // signed straight in and never shows the field. Waiting for that field
  // unconditionally reported those sign-ins as failures.
${indent(emitPostPasswordRace({ mfaSelector: MFA_SELECTOR, errorSelector: SIGN_IN_REJECTED_SELECTOR }), '  ')}

  if (afterPassword === 'code-requested') {
    // Up to 3 attempts. Each rejection burns a sign-in attempt against the
    // ~5-attempt Login.gov lockout, so we only retry when we can detect a
    // transient rejection banner; never retry blindly.
    let codeAccepted = false
    for (let attempt = 1; attempt <= 3 && !codeAccepted; attempt++) {
      // Claim a fresh, not-yet-used 30s code window for this secret. This both
      // skips the dying seconds of a window AND never re-submits a code a
      // recent sign-in already spent — Login.gov rejects a reused one-time code
      // as invalid and counts it toward lockout.
      const code = await claimFreshTotp(process.env.AUTH_{{ROLE_UPPER}}_TOTP_SECRET)
      await mfaInput.fill(code)
      await page.locator('${SUBMIT_SELECTOR}').first().click()

      // Race the rejection banner against a successful navigation. If the
      // banner doesn't appear within 5s the code was accepted; if it does,
      // wait a full 30s window before regenerating.
      const rejection = page.locator('${REJECTION_SELECTOR}').first()
      try {
        await expect(rejection).toBeVisible({ timeout: 5000 })
        await page.waitForTimeout(30000)
      } catch {
        codeAccepted = true
      }
    }
  } else if (afterPassword !== 'signed-in') {
    // Say which of the two failures this was, then what the page showed. A
    // bare locator timeout told the operator nothing they could act on, and
    // "rejected" versus "went quiet" point at completely different causes.
    const why = afterPassword === 'provider-error'
      ? 'Login.gov rejected the sign-in'
      : 'Login.gov neither asked for a one-time code nor returned to the app'
    throw new Error(why + ' — ' + (await signInFailureDetail(page, '${REJECTION_SELECTOR}')))
  }

  // Reached the app? Both paths answer to the same bar — the one that
  // catches a "passing" spec that never authenticated. Leaving the IdP is
  // not enough on its own: the app's own OAuth callback URL is already off
  // the IdP host while the session cookie is still unset, so saving there
  // snapshots a logged-out page and every dependent test runs
  // unauthenticated. The oracle waits for the callback to finish.
  if (!(await waitForSignedIn(page, ${REACHED_APP_TIMEOUT_MS}))) {
    throw new Error('Login.gov sign-in did not reach the app — ' + (await signInFailureDetail(page, '${REJECTION_SELECTOR}')))
  }
  await page.context().storageState({ path: statePath })
})
`

export const loginGovTemplate: SystemFixtureTemplate = {
  id: 'loginGov',
  name: 'Login.gov',
  description: 'GSA federal identity provider (login.gov, identitysandbox.gov, …). TOTP-based MFA.',
  urlPatterns: [
    'login.gov',
    'identitysandbox.gov',
  ],
  // Non-sign-in pages on Login.gov's own domains. A host match on
  // one of these paths is a docs/account page, not the auth entry point,
  // so it must not trigger the helper. Kept clear of the real sign-in
  // paths (/sign_in, /openid_connect/authorize).
  negativePatterns: [
    '/help',
    '/contact',
    '/policy',
    '/privacy',
    '/logout',
    '/sign_up',
  ],
  specTemplate: SPEC_TEMPLATE,
  requiredFields: ['USERNAME', 'PASSWORD', 'TOTP_SECRET', 'LOGIN_URL'],
  // Auth-entry path candidates the sign_in_resolver success path
  // probes against the variant's baseUrl. NextAuth's `/api/auth/login`
  // dominates federated-Login.gov customer integrations and goes first;
  // the remaining patterns cover bespoke routes (legacy Rails apps with
  // `/auth/login`, hand-rolled `/login`, marketing-shaped `/sign-in`). The
  // first that redirects (3xx with Location on a Login.gov host) wins.
  authEntryPathHints: [
    '/api/auth/login',
    '/auth/login',
    '/login',
    '/sign-in',
    '/signin',
  ],
  // v16 reaches the form by walking the server-prepared sign-in route
  // plan (typed address → recorded path → discovered address) instead of a
  // single hardcoded goto, and requires the sign-in address only when no
  // recorded path exists to replay.
  version: 16,
  lockoutSignals: {
    domPattern: 'too many|locked|temporarily disabled',
    statusCodes: [429],
  },
}
