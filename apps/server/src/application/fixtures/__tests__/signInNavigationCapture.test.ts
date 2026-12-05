/**
 * The capture window — which recent actions count as "how we reached
 * sign-in", and, more importantly, when we decline to record at all.
 *
 * Every rejection here means the run behaves exactly as it did before the
 * feature existed. That asymmetry is the point: a wrong recording replays into
 * an unknown state on every later run, so "record nothing" is always the safe
 * answer when the window is ambiguous.
 */
import { describe, it, expect } from 'vitest'
import {
  selectSignInNavigation,
  MAX_CAPTURED_STEPS,
  type BufferedAction,
} from '@server/application/fixtures/signInNavigationCapture.js'
import type { RecordedSignInStep } from '@server/types/index.js'

const click = (name: string): RecordedSignInStep => ({
  action: 'click',
  locator: { type: 'role', role: 'link', name },
})

const on = (pageUrlBefore: string, step: RecordedSignInStep | null = click('Sign in')): BufferedAction =>
  ({ step, pageUrlBefore })

/** Any Login.gov-shaped host counts as the provider. */
const isProvider = (url: string) => /identitysandbox\.gov|login\.gov/.test(url)

describe('selectSignInNavigation', () => {
  it('captures a single click from the app page', () => {
    const out = selectSignInNavigation([on('https://app.example.gov/')], isProvider)
    expect(out).toEqual({
      startUrl: 'https://app.example.gov/',
      steps: [click('Sign in')],
    })
  })

  it('captures an interstitial as an ordered sequence, starting at the first page', () => {
    const out = selectSignInNavigation(
      [
        on('https://app.example.gov/', click('Sign in')),
        on('https://app.example.gov/choose', click('Sign in with Login.gov')),
      ],
      isProvider,
    )
    expect(out?.startUrl).toBe('https://app.example.gov/')
    expect(out?.steps.map(s => (s.locator as { name: string }).name))
      .toEqual(['Sign in', 'Sign in with Login.gov'])
  })

  it('ignores exploration that happened before the sign-in path', () => {
    // Only the trailing app-origin run matters; the earlier browsing on the
    // same origin is indistinguishable from it by origin alone, so this is
    // bounded by the step cap rather than by cleverness.
    const out = selectSignInNavigation(
      [
        on('https://idp.int.identitysandbox.gov/account', click('Back')),
        on('https://app.example.gov/', click('Sign in')),
      ],
      isProvider,
    )
    expect(out?.steps).toHaveLength(1)
    expect(out?.startUrl).toBe('https://app.example.gov/')
  })

  it('stops at a page that is itself the provider', () => {
    const out = selectSignInNavigation(
      [on('https://idp.int.identitysandbox.gov/authorize', click('Continue'))],
      isProvider,
    )
    expect(out).toBeNull()
  })

  it('stops when the origin changes rather than stitching two sites together', () => {
    const out = selectSignInNavigation(
      [
        on('https://other.example.com/', click('Go')),
        on('https://app.example.gov/', click('Sign in')),
      ],
      isProvider,
    )
    expect(out?.steps).toHaveLength(1)
    expect(out?.startUrl).toBe('https://app.example.gov/')
  })

  it('records nothing when the window has a hole', () => {
    // The middle action could not be parsed into an allowlisted shape.
    // Capturing the two around it would replay two clicks where three
    // happened — worse than not recording.
    const out = selectSignInNavigation(
      [
        on('https://app.example.gov/', click('Sign in')),
        on('https://app.example.gov/step2', null),
        on('https://app.example.gov/step3', click('Continue')),
      ],
      isProvider,
    )
    expect(out).toBeNull()
  })

  it('records nothing when the run is longer than the cap', () => {
    const buffer = Array.from({ length: MAX_CAPTURED_STEPS + 1 }, (_, i) =>
      on(`https://app.example.gov/step${i}`, click(`Step ${i}`)))
    expect(selectSignInNavigation(buffer, isProvider)).toBeNull()
  })

  it('captures exactly at the cap', () => {
    const buffer = Array.from({ length: MAX_CAPTURED_STEPS }, (_, i) =>
      on(`https://app.example.gov/step${i}`, click(`Step ${i}`)))
    expect(selectSignInNavigation(buffer, isProvider)?.steps).toHaveLength(MAX_CAPTURED_STEPS)
  })

  it('records nothing for an empty buffer', () => {
    expect(selectSignInNavigation([], isProvider)).toBeNull()
  })

  it('records nothing when a page URL cannot be parsed', () => {
    expect(selectSignInNavigation([on('not-a-url', click('Sign in'))], isProvider)).toBeNull()
  })
})
