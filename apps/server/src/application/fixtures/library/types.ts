/**
 * Shared types for system-fixture templates authored in code.
 *
 * Each library entry is a TypeScript object matching `SystemFixtureTemplate`.
 * `seedSystemFixtures()` reads them and upserts into the SystemFixture
 * Mongo collection by id.
 *
 * ## What belongs in the library
 *
 * Pre-canned authentication flows for specific IdPs (Login.gov, Okta,
 * Google OAuth, Microsoft / Azure AD, Auth0, AWS Cognito, SAML
 * providers, etc.) where the value of pre-canning is **codified IdP-
 * specific knowledge** the customer would otherwise have to rediscover:
 * selector patterns the IdP ships, MFA timing safeguards, lockout-
 * signal detection, multi-method picker handling, retry policies that
 * respect attempt counters. The Login.gov entry is the canonical model.
 *
 * ## What does NOT belong in the library — and why
 *
 * **Logout fixtures.** Resist the symmetric-architecture pull. Logout
 * flows lack the IdP-specific complexity that makes login flows worth
 * codifying, and the three operator concerns people sometimes reach
 * for a "logout fixture" to solve are all handled cleanly elsewhere:
 *
 *   1. *Reset to clean state between tests* — Playwright's multi-
 *      project setup already handles this. The `unauthenticated`
 *      project just doesn't load storageState; the browser context is
 *      fresh and the customer app sees no session cookies. No fixture
 *      needed.
 *   2. *Switch user mid-test* — use a new browser context per user
 *      (`browser.newContext()`) and load each user's saved
 *      storageState. Cleaner than logout-then-login and parallelizable.
 *   3. *Test the logout UI itself* — that's a regular test of system-
 *      under-test behavior, not setup machinery. Write it as a test.
 *
 * The narrow IdP-session-persistence edge case (some IdPs hold session
 * state at the IdP level that survives a customer-app cookie clear)
 * is solved per-test with `context.clearCookies()` + an optional
 * direct call to the IdP's /logout endpoint. Three lines wherever it
 * matters; not library-worthy.
 *
 * A login fixture template is ~100+ lines of IdP-specific selectors,
 * MFA timing, and retry logic — the codification is the value. A
 * "logout fixture template" would be roughly `await page.goto('/logout')`
 * plus an assertion. There is nothing meaningful to codify, so a
 * library entry would add maintenance surface with near-zero customer-
 * perceived value.
 *
 * (Decision captured here so it isn't re-litigated; see the original
 * design conversation in session logs for the full discussion.)
 */
import type { ILockoutSignals } from '@server/domain/systemFixtures/index.js'

export type CredentialFieldKey = 'USERNAME' | 'PASSWORD' | 'TOTP_SECRET' | 'TOKEN' | 'LOGIN_URL'

export interface SystemFixtureTemplate {
  /** Stable string id; becomes the SystemFixture _id. */
  id: string
  name: string
  description?: string
  urlPatterns: string[]
  /** Optional path substrings that veto a host match (docs/help/logout/
   * signup pages on the IdP's own domain). See the matcher. */
  negativePatterns?: string[]
  /** Templated `.spec.ts` source. Substitution at copy-on-select replaces
   * `{{ROLE}}` (verbatim) and `{{ROLE_UPPER}}` (uppercase + non-alnum→_). */
  specTemplate: string
  requiredFields: CredentialFieldKey[]
  version: number
  lockoutSignals?: ILockoutSignals
  /** Provider-specific auth-entry path candidates. After
   * `sign_in_resolver` succeeds, the discovery pass probes each of these
   * paths against the variant's `baseUrl`, expecting one to redirect to
   * this provider's IdP host. The first that does is saved as the
   * credential's `loginUrl` (with `loginUrlSource: 'discovered'`) so
   * replay's setup spec can navigate to it without operator setup. Order
   * matters — the first hit wins, so put dominant patterns first. Empty
   * or absent → discovery is skipped for this provider (operator must
   * type the URL manually). */
  authEntryPathHints?: string[]
}
