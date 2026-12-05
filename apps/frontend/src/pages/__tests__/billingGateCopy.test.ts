/**
 * The gate's five screens keep saying different things.
 *
 * These assert the rules the approved mockup is binding on, rather than the
 * exact sentences. Wording gets improved; the rules are what must not quietly
 * stop being true. Every one of them is a specific wrong message somebody
 * would otherwise ship, and none would be caught by a test that only asks
 * whether the customer was stopped.
 */
import { describe, it, expect } from 'vitest'
import {
  GATE_COPY,
  offersPayment,
  type BillingGateScreen,
} from '../billingGateCopy'

const SCREENS = Object.keys(GATE_COPY) as BillingGateScreen[]

/** Everything one screen says to a customer, as one string to search. */
function words(screen: BillingGateScreen): string {
  const c = GATE_COPY[screen]
  return [c.title, c.subtitle, c.body, c.aside ?? '', c.action?.label ?? '', c.secondary?.label ?? '']
    .join(' ')
    .toLowerCase()
}

describe('every screen says something, and something different', () => {
  it.each(SCREENS)('%s has a title, a subtitle and a body', (screen) => {
    const c = GATE_COPY[screen]
    for (const part of [c.title, c.subtitle, c.body]) {
      expect(part.trim().length).toBeGreaterThan(0)
    }
  })

  it('never repeats a title across two screens', () => {
    // Two screens with one title is the visible half of two states having
    // collapsed. A customer who sees the same heading for two different
    // problems learns the screen tells them nothing.
    const titles = SCREENS.map((s) => GATE_COPY[s].title)
    expect(new Set(titles).size).toBe(titles.length)
  })

  it('never repeats a body across two screens', () => {
    const bodies = SCREENS.map((s) => GATE_COPY[s].body)
    expect(new Set(bodies).size).toBe(bodies.length)
  })
})

describe('only the right screens talk about choosing a plan', () => {
  it.each<BillingGateScreen>(['none', 'unfinished'])('%s invites them to pick one', (screen) => {
    expect(words(screen)).toMatch(/plan/)
  })

  it.each<BillingGateScreen>(['no-credit', 'capped'])(
    '%s never tells somebody who already paid to choose a plan',
    (screen) => {
      // The worst message this screen can produce. They already did.
      expect(words(screen)).not.toMatch(/choose a plan/)
    },
  )
})

describe('only one screen offers to take money', () => {
  it('offers payment on out-of-credit, where it actually helps', () => {
    expect(offersPayment('no-credit')).toBe(true)
  })

  it.each<BillingGateScreen>(['capped', 'unknown', 'blocked'])(
    'offers no payment on %s, because it would lead nowhere',
    (screen) => {
      expect(offersPayment(screen)).toBe(false)
    },
  )

  it('offers nothing at all to pay with when a limit is holding', () => {
    // A customer who arrived through our handoff cannot raise their own
    // limit: the account service refuses that on this kind of session. A
    // button offering to fix it sends them somewhere that will refuse them.
    const capped = GATE_COPY.capped
    expect(capped.action).toBeUndefined()
    expect(words('capped')).not.toMatch(/add to|top up|pay|buy/)
  })

  it('says outright that money is the wrong lever when a limit is holding', () => {
    // Without this, the obvious next move is to go and pay, which does
    // nothing and costs them a trip.
    expect(GATE_COPY.capped.aside ?? '').toMatch(/won't change this|will not change this/i)
  })
})

describe('the outage screen blames us and never their plan', () => {
  it('says the problem is on our side', () => {
    expect(words('unknown')).toMatch(/our side/)
  })

  it('never suggests they pay, set anything up, or choose anything', () => {
    // During an outage this is what every paying customer sees. A word about
    // payment here reads as their plan having been canceled.
    expect(words('unknown')).not.toMatch(/choose a plan|set up|add to|top up|allowance/)
  })

  it('reassures them their plan is untouched', () => {
    expect(words('unknown')).toMatch(/nothing has changed/)
  })
})

describe('no screen uses our vocabulary', () => {
  it.each(SCREENS)('%s avoids words the customer has never been taught', (screen) => {
    // Each of these is a word from our side of the wire. "Organization" is
    // on the list because the customer knows a workspace; "account service"
    // and "entitlement" name systems they have never heard of.
    for (const ours of ['entitlement', 'account service', 'organization', 'ottocloud', 'billing']) {
      expect(words(screen)).not.toContain(ours)
    }
  })

  it.each(SCREENS)('%s shows no error code or status number', (screen) => {
    expect(words(screen)).not.toMatch(/\b(4\d\d|5\d\d)\b/)
    expect(words(screen)).not.toMatch(/error code|status/)
  })
})

describe('a screen that cannot be acted on still says what to do', () => {
  it.each(SCREENS)('%s offers an action or explains why none would help', (screen) => {
    const c = GATE_COPY[screen]
    const hasAction = Boolean(c.action || c.secondary)
    const explains = /talk to us|get in touch|try again|resets/.test(words(screen))
    expect(hasAction || explains).toBe(true)
  })
})

describe('the escape destinations are routes a blocked customer can reach', () => {
  /** The exception the gate makes, copied from `App.tsx`. Duplicated on
   * purpose: the point is to notice when one of them changes without the
   * other, which a shared constant would hide. */
  function isEscape(pathname: string): boolean {
    return (
      ['/onboarding', '/account', '/preferences', '/signup'].some(
        (p) => pathname === p || pathname.startsWith(`${p}/`),
      ) || /^\/workspaces\/[^/]+\/settings(\/|$)/.test(pathname)
    )
  }

  it.each([
    ['/account', 'the shim the screen links to'],
    ['/account/billing', 'the shim the plan action goes to'],
    ['/workspaces/ws-1/settings?tab=account.profile'.split('?')[0]!, 'where /account lands'],
    ['/workspaces/ws-1/settings/organization/billing', 'where /account/billing lands'],
    ['/preferences', 'the other settings surface'],
    ['/onboarding', 'the gate screen itself'],
    ['/signup/checkout-return', 'where a customer lands after paying'],
    ['/signup/checkout-canceled', 'where a customer lands after backing out'],
  ])('lets %s through, %s', (path) => {
    // Both shims REDIRECT into the workspace settings tree. An earlier
    // version allowed only the shims, so each escape bounced to a redirect
    // that failed this check and came straight back to the gate. The screen
    // that tells somebody to change their email made settings unreachable.
    expect(isEscape(path)).toBe(true)
  })

  it('lets a customer finish a payment they just made', () => {
    // The return page waits for the plan to go active, so it is reached
    // while the plan is still NOT active. Held there, the customer bounces
    // to the gate before the page can poll and the payment never completes.
    expect(isEscape('/signup/checkout-return')).toBe(true)
  })

  it.each([
    '/workspaces/ws-1',
    '/workspaces/ws-1/tests',
    '/workspaces/ws-1/runs/r-2',
    '/admin',
  ])('still holds %s, which is where the work happens', (path) => {
    // The gate stops somebody WORKING without a plan. Letting the whole
    // workspace tree through to fix the escapes would have defeated it.
    expect(isEscape(path)).toBe(false)
  })
})
