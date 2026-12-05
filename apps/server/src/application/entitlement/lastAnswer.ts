/**
 * The last answer the account service gave about an organization.
 *
 * **The decision ADR 0033 parked.** What the engine does when OttoCloud
 * cannot be reached. Letting everything through means an organization we
 * already know is out of credit gets free inference, which is the case that
 * costs most. Refusing everything takes the whole product down over a
 * billing problem, which is worse than a bounded amount of unbilled usage.
 * Remembering the last answer refuses the ones we know to refuse and gets
 * out of the way for everyone else.
 *
 * **So only a fresh "no" is acted on.** A fresh "yes" and a stale anything
 * both let the run proceed. That asymmetry is the whole design: the memory
 * exists to keep enforcing a refusal we already learned, not to enforce
 * anything we are guessing at.
 *
 * **The case this deliberately accepts**, recorded so nobody later reads it
 * as an oversight and closes it. An organization we have never successfully
 * asked about spends during an outage. A brand new install whose very first
 * call fails proceeds, because there is nothing remembered and the default
 * is to get out of the way.
 *
 * That is the right way round. Refusing an organization we have never
 * managed to ask about would take a customer down over somebody else's
 * outage on their first day, which is both the worst first impression
 * available and the least defensible failure to explain. The exposure is
 * bounded by how long an outage lasts multiplied by how many organizations
 * are new and unknown during it, which is small and self-limiting, and the
 * alternative is unbounded in the way that matters.
 *
 * In memory and per process, which ADR 0033 accepts while the answer is
 * cheap to refetch. Several processes each learn their own, and a restart
 * forgets. Both are fine for something whose only job is to bridge an
 * outage, and both stop being fine when the gateway makes these calls
 * constant, which is when this wants revisiting.
 */

/** How long a remembered answer is acted on. Long enough to cover a
 * restart or a short outage on their side, short enough that an
 * organization that has since topped up is not refused for long. */
const FRESH_FOR_MS = 5 * 60 * 1000

interface Remembered {
  maySpend: boolean
  at: number
}

const byOrg = new Map<string, Remembered>()

/** Record what the service said. Called only on a real answer, never on a
 * failure, so a failure can never overwrite something we actually know. */
export function remember(orgId: string, maySpend: boolean): void {
  byOrg.set(orgId, { maySpend, at: Date.now() })
}

/**
 * Whether a run should proceed when the service did not answer.
 *
 * True unless we hold a fresh "no". Deliberately not "the last answer",
 * because a stale "no" is a guess about an organization that may have
 * topped up since, and refusing on a guess is what this design rejects.
 */
export function proceedWithoutAnAnswer(orgId: string): boolean {
  const held = byOrg.get(orgId)
  if (!held) return true
  if (Date.now() - held.at > FRESH_FOR_MS) {
    // Dropped rather than left. A stale entry already means "proceed", so
    // keeping it changes no decision and only grows a map that, on a
    // multi-tenant install, has one entry per organization that has ever
    // run and no reason to ever shrink.
    byOrg.delete(orgId)
    return true
  }
  return held.maySpend
}

/** Test-only: how many answers are held, so a test can prove the map does
 * not grow rather than trusting that it does not. */
export function _sizeForTests(): number {
  return byOrg.size
}

/** Test-only: forget everything, so one test cannot see another's answer. */
export function _resetForTests(): void {
  byOrg.clear()
}

/** Test-only: the window, so a test can move time past it rather than
 * restating the number and drifting from it. */
export const FRESH_FOR_MS_FOR_TESTS = FRESH_FOR_MS
