/**
 * Lockout-signal detection for fixture heal-verify failures.
 *
 * Inspects post-attempt error text for IdP rate-limit/lockout language.
 * When matched, the credential role is marked locked-out for the rest
 * of the run; further heal attempts on fixtures using that role abort.
 *
 * Conservative by design: matches established lockout phrasing without
 * tripping on common test-failure terms ("element locked", "timeout",
 * etc.). Inc 5 will allow per-library overrides via
 * `SystemFixture.lockoutSignals.domPattern`; until then this default
 * applies to every fixture.
 */

/** Default DOM/error text pattern. Tuned against typical Login.gov,
 * Okta, and Azure AD lockout messages. Case-insensitive. */
export const DEFAULT_FIXTURE_LOCKOUT_PATTERN =
  /(?:too many (?:failed |incorrect |unsuccessful )?(?:attempts|sign[- ]?in|login|tries)|account[^.]{0,40}?(?:locked|disabled|suspended)|temporarily (?:locked|disabled|unavailable))/i

export interface LockoutSignals {
  /** Custom regex source (no flags). Overrides the default when set.
   * Sourced from SystemFixture.lockoutSignals.domPattern post-Inc-5. */
  domPattern?: string
}

/** Returns true when `errorText` contains a recognized lockout signal.
 * Custom pattern (if provided) overrides the default. */
export function matchLockoutSignal(errorText: string, signals?: LockoutSignals): boolean {
  if (!errorText) return false
  if (signals?.domPattern) {
    try {
      return new RegExp(signals.domPattern, 'i').test(errorText)
    } catch {
      return DEFAULT_FIXTURE_LOCKOUT_PATTERN.test(errorText)
    }
  }
  return DEFAULT_FIXTURE_LOCKOUT_PATTERN.test(errorText)
}
