/**
 * What the onboarding gate should show a customer, on a deployment that
 * bills them.
 *
 * **Why this is not the refusal table next door.** `remoteBacked.ts` already
 * turns a refusal into words, and those words are right for the reader it was
 * written for: somebody self-hosting, who holds an account with us and can be
 * told to go and look at it. A customer on our hosted service has never heard
 * of the account service, so the same sentences would name a system they do
 * not know, about a thing they did not set up. Same facts, different reader,
 * different words.
 *
 * **Why a state rather than a message.** The words live on the screen, in the
 * frontend, where they can be read next to the thing they describe. This
 * answers which of them applies, and nothing else. A message crossing the
 * wire would put customer copy in the server and leave the screen unable to
 * lay it out.
 *
 * **The states never collapse, and that is the whole point.** Four of them
 * mean different things to a person and need different actions:
 *
 *   - Nothing set up. Send them to choose a plan.
 *   - Started and did not finish. Send them back to where they stopped.
 *   - Out of credit. Adding money fixes it.
 *   - Held by a spending limit. Adding money does NOT fix it, and on a
 *     hosted account they cannot raise the limit themselves.
 *
 * The account service's published contract says the same in its own words,
 * about the last two: a limit means wait or raise it, credit means top up,
 * and the two need different things from a person, so do not show one message
 * for both. Its side keeps them apart; this is the side that has to not merge
 * them back together.
 *
 * **And "could not ask" is not a refusal.** During an outage it is the answer
 * every paying customer gets, so it must never read as anything about their
 * plan. Telling them to set up billing because we could not reach a service
 * is the worst thing this module can do.
 */
import {
  accountScope,
  entitlementSource,
  billingHandoffStartUrl,
  PLAN_SOURCE_SETTING,
} from '@server/infrastructure/accounts/index.js'

/**
 * Which screen the gate shows.
 *
 * `fine` means let them through, and is what every install that does not bill
 * its customers always gets.
 */
export type BillingGateState =
  | 'fine'
  | 'none'
  | 'unfinished'
  | 'no-credit'
  | 'capped'
  | 'blocked'
  | 'unknown'

/**
 * The account service's word for what stopped a call, mapped to the screen
 * that tells the customer something true about it.
 *
 * Deliberately not exhaustive over that list, because the list is open: its
 * contract says so, and an install that has not been updated must still
 * behave when a reason it has never seen arrives. Anything absent falls to
 * `blocked`, which says a plan problem is stopping work and sends them to
 * look, without inventing which problem it is.
 *
 * One reason is left to that default on purpose rather than mapped:
 * `unverified`, which the account service emits for a signup-origin account
 * whose person has no confirmed email. It cannot reach a customer who came
 * through the handoff, because the handoff refuses to sign in an unverified
 * address, and the arrival that opens their account carries that
 * verification onto the account-service person (an invariant the arrival
 * route is committed to hold). So `blocked` here is
 * correct-but-unreachable, not a wrong screen anyone will see. If that
 * carry-over ever stops holding, `unverified` becomes reachable and
 * `blocked` would tell a person with an unconfirmed email that they have a
 * plan problem, which is false: map it to a verify screen then, not the
 * generic one.
 */
const BY_REASON: Record<string, BillingGateState> = {
  // No link for this organization: they have never set billing up.
  no_billing: 'none',
  // Linked, and the subscription is not live. Covers somebody who started
  // and stopped, and somebody who canceled.
  unpaid: 'unfinished',
  // Paid, and the money for AI has run out. Topping up is the fix.
  no_balance: 'no-credit',
  // Paid, in credit, and a cap is holding work. Topping up is NOT the fix,
  // and a customer who arrived through our handoff cannot lift it.
  daily_limit: 'capped',
  monthly_limit: 'capped',
}

/**
 * Whether this deployment bills its customers at all.
 *
 * Three things have to be true, and any one of them false means the gate can
 * never fire: entitlement answers come from the account service, accounts are
 * per organization rather than one for the whole box, and this deployment
 * holds a key to sign with. A self-hosted install has none of them.
 *
 * Read here rather than passed in, because the alternative is every caller
 * remembering to ask, and a caller that forgets would gate an install that
 * should never see a gate.
 */
export function gateApplies(): boolean {
  return (
    entitlementSource() === 'remote'
    && accountScope() === 'organization'
    && (process.env['CALL_NOTE_SIGNING_KEY'] ?? '').trim() !== ''
  )
}

/**
 * A one-line boot warning when this deployment bills its customers but the
 * customer sign-in handoff is not configured, or null when there is nothing
 * to warn about.
 *
 * Returned rather than logged so it can be tested without booting, matching
 * `describeAccountSetup` and `describeNoteSigning`; `index.ts` logs it once at
 * boot. The failure it names is quiet: the Billing entry hides itself, so
 * "billing on, nowhere to send a customer" reads as a missing feature later
 * rather than a setting nobody finished. No values are included, and a
 * malformed address is already a boot failure via `accountServicePublicUrl()`;
 * this catches only an absent handoff (the address or the OAuth client).
 */
export function billingHandoffGapWarning(): string | null {
  if (!gateApplies()) return null
  if (billingHandoffStartUrl()) return null
  return (
    `[accounts] this deployment bills its customers (${PLAN_SOURCE_SETTING}=remote with ACCOUNT_SCOPE=organization) but the customer sign-in ` +
    'handoff is not configured (the account service address or the OAuth ' +
    'client), so the Billing tab is hidden and a customer cannot reach billing.'
  )
}

/**
 * Turn one answer from the account service into the screen to show.
 *
 * Separated from the asking so it can be tested against every reason,
 * including ones nothing produces yet, without a service to answer.
 */
export function gateStateFor(outcome: {
  kind: 'answered' | 'refused' | 'unreachable'
  maySpend?: boolean
  reason?: string
}): BillingGateState {
  // Could not ask. Never a refusal: during an outage this is what every
  // paying customer gets, and a word about their plan here reads as their
  // plan having been canceled.
  if (outcome.kind === 'unreachable') return 'unknown'

  // The service declined to answer us at all, which is about our credential
  // rather than their plan. Same screen as an outage, for the same reason:
  // whatever is wrong, it is on our side and saying anything about their
  // plan would be a guess.
  if (outcome.kind === 'refused') return 'unknown'

  if (outcome.maySpend === true) return 'fine'

  const reason = (outcome.reason ?? '').trim()
  return BY_REASON[reason] ?? 'blocked'
}
