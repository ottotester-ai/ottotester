/**
 * The route plan — precedence, and what never reaches the runtime.
 *
 * Two properties matter most here. First, ORDER: the plan is a fallback
 * sequence, not a single choice, because whether an address reaches the
 * provider is only knowable by opening it. Second, SKIPS: a structurally
 * impossible recording is reported rather than dropped, and never marked
 * stale — none of these reasons is evidence gathered by attempting it.
 */
import { describe, it, expect } from 'vitest'
import {
  buildSignInRoutePlan,
  findRecordingSkipReason,
  describeRoute,
  safeUrl,
} from '@server/application/fixtures/signInRoutePlan.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'

const APP = 'https://app.example.gov/'
const ENTRY = 'https://app.example.gov/api/auth/login'

function recording(over: Partial<RecordedSignInNavigation> = {}): RecordedSignInNavigation {
  return {
    recordingId: 'rec-1',
    startUrl: APP,
    steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in' } }],
    providerKey: 'loginGov',
    capturedAt: new Date('2026-07-29T12:00:00Z'),
    schemaVersion: 1,
    ...over,
  }
}

describe('buildSignInRoutePlan — precedence', () => {
  it('puts a deliberately typed address first, ahead of a usable recording', () => {
    const plan = buildSignInRoutePlan({
      savedAddress: { url: ENTRY, source: 'operator' },
      recording: recording(),
      providerKey: 'loginGov',
    })
    expect(plan.routes.map(r => r.type)).toEqual(['address', 'recording'])
    expect(plan.routes[0]).toMatchObject({ source: 'operator' })
  })

  it('puts a usable recording ahead of an address of unknown origin', () => {
    // The original failure in one assertion: an address nobody can prove was
    // chosen must not outrank evidence of a path that actually worked.
    const plan = buildSignInRoutePlan({
      savedAddress: { url: APP },            // no source — legacy row
      recording: recording(),
      providerKey: 'loginGov',
    })
    expect(plan.routes.map(r => r.type)).toEqual(['recording', 'address'])
    expect(plan.routes[1]).toMatchObject({ source: 'legacy' })
  })

  it('puts a usable recording ahead of a discovered address', () => {
    const plan = buildSignInRoutePlan({
      savedAddress: { url: ENTRY, source: 'discovered' },
      recording: recording(),
      providerKey: 'loginGov',
    })
    expect(plan.routes.map(r => r.type)).toEqual(['recording', 'address'])
  })

  it('plans an address alone when there is no recording', () => {
    const plan = buildSignInRoutePlan({ savedAddress: { url: ENTRY, source: 'discovered' } })
    expect(plan.routes).toHaveLength(1)
    expect(plan.skipped).toEqual([])
  })

  it('plans a recording alone when no address is saved — the headline case', () => {
    const plan = buildSignInRoutePlan({ recording: recording(), providerKey: 'loginGov' })
    expect(plan.routes).toEqual([
      expect.objectContaining({ type: 'recording', recordingId: 'rec-1' }),
    ])
  })

  it('carries the recorded landing URL through onto the recording route', () => {
    const plan = buildSignInRoutePlan({
      recording: recording({ landingUrl: 'https://app.example.gov/dashboard' }),
      providerKey: 'loginGov',
    })
    expect(plan.routes[0]).toMatchObject({
      type: 'recording',
      recording: { landingUrl: 'https://app.example.gov/dashboard' },
    })
  })

  it('plans nothing when there is neither', () => {
    expect(buildSignInRoutePlan({})).toEqual({ routes: [], skipped: [] })
  })

  it('ignores an address that is not a URL', () => {
    const plan = buildSignInRoutePlan({ savedAddress: { url: 'not-a-url', source: 'operator' } })
    expect(plan.routes).toEqual([])
  })
})

describe('findRecordingSkipReason — what never reaches the runtime', () => {
  it('skips a recording already marked stale', () => {
    expect(findRecordingSkipReason(recording({ staleAt: new Date() }), 'loginGov'))
      .toEqual({ reason: 'already-stale' })
  })

  it('skips a recording written by a newer schema than this reader understands', () => {
    expect(findRecordingSkipReason(recording({ schemaVersion: 99 }), 'loginGov')?.reason)
      .toBe('unsupported-schema')
  })

  it('skips a recording captured for a different provider', () => {
    // The path to Okta is not the path to Login.gov.
    expect(findRecordingSkipReason(recording({ providerKey: 'okta' }), 'loginGov')?.reason)
      .toBe('provider-mismatch')
  })

  it('does not call it a mismatch when no provider is installed to compare against', () => {
    expect(findRecordingSkipReason(recording(), undefined)).toBeNull()
  })

  it('skips a recording with no id — it could not be safely marked stale later', () => {
    expect(findRecordingSkipReason(recording({ recordingId: '' }), 'loginGov')?.reason)
      .toBe('invalid-recording')
  })

  it('skips unusable shapes: bad start address, no steps, unrenderable step', () => {
    expect(findRecordingSkipReason(recording({ startUrl: 'nope' }), 'loginGov')?.reason).toBe('invalid-recording')
    expect(findRecordingSkipReason(recording({ steps: [] }), 'loginGov')?.reason).toBe('invalid-recording')
    expect(findRecordingSkipReason(
      recording({ steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: '' } }] }),
      'loginGov',
    )?.reason).toBe('invalid-recording')
  })

  it('reports the skip in the plan and keeps the address usable', () => {
    const plan = buildSignInRoutePlan({
      savedAddress: { url: ENTRY, source: 'discovered' },
      recording: recording({ providerKey: 'okta' }),
      providerKey: 'loginGov',
    })
    expect(plan.skipped).toEqual([{ reason: 'provider-mismatch', detail: 'recorded for okta' }])
    expect(plan.routes.map(r => r.type)).toEqual(['address'])
  })
})

describe('describeRoute — logs without leaking sign-in URLs', () => {
  it('shows origin and path only, never query parameters', () => {
    // Sign-in URLs carry OAuth state, SAML parameters, and invitation tokens.
    const withSecrets = 'https://app.example.gov/api/auth/login?state=abc123&token=shhh'
    expect(safeUrl(withSecrets)).toBe('https://app.example.gov/api/auth/login')
    expect(describeRoute({ type: 'address', source: 'operator', url: withSecrets })).not.toContain('shhh')
  })

  it('identifies a recording by id and step count', () => {
    expect(describeRoute({ type: 'recording', recordingId: 'rec-1', recording: recording() }))
      .toContain('recording/rec-1')
  })

  it('does not throw on an unreadable address', () => {
    expect(safeUrl('::::')).toBe('(unreadable address)')
  })
})
