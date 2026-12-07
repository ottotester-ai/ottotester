/**
 * The gate's states never collapse into one another.
 *
 * Each of these maps a fact about an account to a screen, and the screens say
 * different things because the customer has to do different things. The
 * failure this file exists to catch is two of them becoming one, which no
 * other test would notice: a gate that shows a single message for every
 * refusal passes every check that only asks whether the customer was stopped.
 *
 * The pair most likely to be merged is out-of-credit and held-by-a-limit. The
 * account service's published contract forbids it in its own words, because
 * credit is fixed by paying and is not fixed by waiting, and a limit is fixed
 * by waiting and is not fixed by paying. One message is wrong for each, in
 * opposite directions.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { gateApplies, gateStateFor, billingHandoffGapWarning, type BillingGateState } from '../billingGate.js'

/** The handoff env, kept apart so the gap tests can set it and every other
 * test starts with it cleared. */
const HANDOFF_KEYS = [
  'ACCOUNT_SERVICE_OAUTH_CLIENT_ID',
  'ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET',
  'ACCOUNT_SERVICE_OAUTH_REDIRECT_URI',
  'ACCOUNT_SERVICE_PUBLIC_URL',
]
const TOUCHED = ['PLAN_ENTITLEMENT_SOURCE', 'ENTITLEMENT_SOURCE', 'ACCOUNT_SCOPE', 'CALL_NOTE_SIGNING_KEY', ...HANDOFF_KEYS]
const saved: Record<string, string | undefined> = {}

/** Everything a deployment needs before the gate can fire at all. */
function billsItsCustomers() {
  process.env['PLAN_ENTITLEMENT_SOURCE'] = 'remote'
  process.env['ACCOUNT_SCOPE'] = 'organization'
  process.env['CALL_NOTE_SIGNING_KEY'] = 'a-key'
}

/** A configured sign-in handoff, so `billingHandoffStartUrl()` returns a URL. */
function handoffConfigured() {
  process.env['ACCOUNT_SERVICE_OAUTH_CLIENT_ID'] = 'ottotester-hosted'
  process.env['ACCOUNT_SERVICE_OAUTH_CLIENT_SECRET'] = 'a-shared-secret'
  process.env['ACCOUNT_SERVICE_OAUTH_REDIRECT_URI'] = 'https://accounts.example.com/cb'
  process.env['ACCOUNT_SERVICE_PUBLIC_URL'] = 'https://cloud.ottotester.ai'
}

beforeEach(() => {
  for (const k of TOUCHED) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('which deployments the gate applies to', () => {
  it('does not apply to an install left at its defaults', () => {
    // Every install we do not run. The gate must be unable to fire, not
    // merely unlikely to.
    expect(gateApplies()).toBe(false)
  })

  it.each([
    ['PLAN_ENTITLEMENT_SOURCE', 'entitlement answers come from here, not the account service'],
    ['ACCOUNT_SCOPE', 'one account covers the whole box rather than each customer'],
    ['CALL_NOTE_SIGNING_KEY', 'nothing can be signed, so no customer is being billed'],
  ])('does not apply when %s is missing, because %s', (missing) => {
    // Any one of the three absent is enough. Asserted one at a time so a
    // future change that starts ignoring one of them fails here.
    billsItsCustomers()
    delete process.env[missing]
    expect(gateApplies()).toBe(false)
  })

  it('applies only when all three say this deployment bills its customers', () => {
    billsItsCustomers()
    expect(gateApplies()).toBe(true)
  })
})

describe('billing-handoff gap warning', () => {
  it('is silent on an install that does not bill its customers', () => {
    // Nothing set: the gate does not apply, so there is no gap to warn about.
    expect(billingHandoffGapWarning()).toBeNull()
  })

  it('warns when this deployment bills but the handoff is not configured', () => {
    billsItsCustomers()
    // No OAuth client, no public address: nowhere to send a customer.
    const msg = billingHandoffGapWarning()
    expect(msg).not.toBeNull()
    expect(msg).toContain('not configured')
    // Names no values, only the two things that could be missing.
    expect(msg).toContain('the account service address or the OAuth client')
  })

  it('is silent when billing is on and the handoff is fully configured', () => {
    billsItsCustomers()
    handoffConfigured()
    expect(billingHandoffGapWarning()).toBeNull()
  })
})

describe('an answer becomes a screen', () => {
  it('lets a customer who may spend straight through', () => {
    expect(gateStateFor({ kind: 'answered', maySpend: true })).toBe('fine')
  })

  it.each<[string, BillingGateState]>([
    ['no_billing', 'none'],
    ['unpaid', 'unfinished'],
    ['no_balance', 'no-credit'],
    ['daily_limit', 'capped'],
    ['monthly_limit', 'capped'],
  ])('turns %s into %s', (reason, expected) => {
    expect(gateStateFor({ kind: 'answered', maySpend: false, reason })).toBe(expected)
  })

  it('keeps out-of-credit and held-by-a-limit apart', () => {
    // The whole reason this file exists. Adding money fixes the first and
    // cannot fix the second, so one message would be wrong for each in
    // opposite directions. The account service's contract says the same.
    const credit = gateStateFor({ kind: 'answered', maySpend: false, reason: 'no_balance' })
    const daily = gateStateFor({ kind: 'answered', maySpend: false, reason: 'daily_limit' })
    const monthly = gateStateFor({ kind: 'answered', maySpend: false, reason: 'monthly_limit' })

    expect(credit).not.toBe(daily)
    expect(credit).not.toBe(monthly)
  })

  it('keeps never-set-up apart from set-up-and-not-paid', () => {
    // One sends a customer to choose a plan. The other sends them back to a
    // payment they already started, and telling them to start over would
    // read as their attempt having vanished.
    const none = gateStateFor({ kind: 'answered', maySpend: false, reason: 'no_billing' })
    const unfinished = gateStateFor({ kind: 'answered', maySpend: false, reason: 'unpaid' })
    expect(none).not.toBe(unfinished)
  })
})

describe('an answer we did not get', () => {
  it('reads an outage as could-not-ask, never as a refusal', () => {
    // During an outage this is what every paying customer gets. Anything
    // that mentions their plan here reads as their plan being canceled.
    expect(gateStateFor({ kind: 'unreachable' })).toBe('unknown')
  })

  it('reads a rejected credential as could-not-ask too', () => {
    // Whatever is wrong is on our side. Saying anything about their plan
    // would be a guess, and the guess would be about somebody's money.
    expect(gateStateFor({ kind: 'refused' })).toBe('unknown')
  })

  it('never reports an outage as no-billing', () => {
    // Stated separately because it is the specific wrong answer that sends
    // a paying customer to pay again.
    expect(gateStateFor({ kind: 'unreachable' })).not.toBe('none')
  })
})

describe('a reason this install has never heard of', () => {
  it.each(['something_new', ''])('refuses without guessing why: %j', (reason) => {
    // The contract says the list is open, so an install that has not been
    // updated must still behave. `blocked` says a plan problem is stopping
    // work and sends them to look, without inventing which problem.
    expect(gateStateFor({ kind: 'answered', maySpend: false, reason })).toBe('blocked')
  })

  it('leaves `unverified` to the default, unreachable for a handoff org', () => {
    // A real account-service reason, deliberately not mapped: it cannot
    // reach a customer who came through the handoff, because the handoff
    // carries their email verification onto the account-service person.
    // `blocked` is correct-but-unreachable here. If that
    // invariant ever breaks, this becomes a verify screen, not the generic
    // one, and this test changes with it. See the note on BY_REASON.
    expect(gateStateFor({ kind: 'answered', maySpend: false, reason: 'unverified' })).toBe('blocked')
  })

  it('does not mistake an unknown reason for an outage', () => {
    // They were refused, and we know it. Blaming our own infrastructure
    // would be as wrong as telling them to pay.
    expect(gateStateFor({ kind: 'answered', maySpend: false, reason: 'whatever' })).not.toBe(
      'unknown',
    )
  })

  it('does not mistake an unknown reason for nothing being set up', () => {
    expect(gateStateFor({ kind: 'answered', maySpend: false, reason: 'whatever' })).not.toBe('none')
  })
})

describe('the gate never takes the identity read down with it', () => {
  it('answers could-not-ask when the service address is malformed', async () => {
    // `accountServiceUrl()` validates and throws. Without the wrapper, one
    // typo in one setting turns /api/me into a 500 and the customer sees the
    // generic server error instead of the screen saying we could not check.
    const saved = {
      src: process.env['PLAN_ENTITLEMENT_SOURCE'],
      scope: process.env['ACCOUNT_SCOPE'],
      key: process.env['CALL_NOTE_SIGNING_KEY'],
      url: process.env['ACCOUNT_SERVICE_URL'],
    }
    process.env['PLAN_ENTITLEMENT_SOURCE'] = 'remote'
    process.env['ACCOUNT_SCOPE'] = 'organization'
    process.env['CALL_NOTE_SIGNING_KEY'] = 'not-a-usable-key'
    process.env['ACCOUNT_SERVICE_URL'] = 'https://accounts.test/?oops=1'

    const { remoteBackedEntitlement } = await import('../remoteBacked.js')
    await expect(remoteBackedEntitlement.billingGateState('org_1')).resolves.toBe('unknown')

    for (const [k, v] of [
      ['PLAN_ENTITLEMENT_SOURCE', saved.src],
      ['ACCOUNT_SCOPE', saved.scope],
      ['CALL_NOTE_SIGNING_KEY', saved.key],
      ['ACCOUNT_SERVICE_URL', saved.url],
    ] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
})
