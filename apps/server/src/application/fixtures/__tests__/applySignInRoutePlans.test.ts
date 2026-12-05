/**
 * Plan threading: the server serializes each role's ordered sign-in
 * route plan into `AUTH_<ROLE>_SIGNIN_PLAN`, from the credential's typed
 * address (with its provenance) and the fixture plan's recording.
 *
 * The properties that matter: the plan the fixture subprocess reads matches
 * what the route builder decides (so precedence is one source of truth), a
 * typed-address variant is undisturbed (AC 4), a state fixture never gets a
 * plan, and the run log names routes by type + source, never a full URL
 * (AC 8).
 */
import { describe, it, expect } from 'vitest'
import { applySignInRoutePlans, getEnvKey } from '@server/application/fixtures/runtime.js'
import type { RecordedSignInNavigation } from '@server/types/index.js'
import type { ICredential } from '@server/db/models/TestData.js'

const ENTRY = 'https://app.example.gov/api/auth/login'
const APP = 'https://app.example.gov/'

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

function cred(over: Partial<ICredential> = {}): Pick<ICredential, 'roles' | 'steps'> {
  return {
    roles: ['Applicant'],
    steps: [{ name: 'step-1', method: 'basic', username: 'a', password: 'b' }],
    ...over,
  } as Pick<ICredential, 'roles' | 'steps'>
}

const PLAN_KEY = getEnvKey('Applicant', 'SIGNIN_PLAN')

describe('applySignInRoutePlans', () => {
  it('serializes a typed-address + recording plan under AUTH_<ROLE>_SIGNIN_PLAN', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred({ steps: [{ name: 's', method: 'basic', loginUrl: ENTRY, loginUrlSource: 'operator' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov', signInNavigation: recording() }],
    )
    const plan = JSON.parse(env[PLAN_KEY])
    // Typed address first, then the recording — the builder's precedence.
    expect(plan.routes.map((r: { type: string }) => r.type)).toEqual(['address', 'recording'])
    expect(plan.routes[0]).toMatchObject({ source: 'operator', url: ENTRY })
    expect(plan.routes[1]).toMatchObject({ recordingId: 'rec-1' })
  })

  it('leaves a typed-address-only variant exactly as before — one address route, no recording (AC 4)', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred({ steps: [{ name: 's', method: 'basic', loginUrl: ENTRY, loginUrlSource: 'operator' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov' }],
    )
    const plan = JSON.parse(env[PLAN_KEY])
    expect(plan.routes).toHaveLength(1)
    expect(plan.routes[0]).toMatchObject({ type: 'address', source: 'operator' })
  })

  it('falls back to the fixture plan discovered entry as the address when the credential has none', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred({ steps: [{ name: 's', method: 'basic' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov', signInEntryUrl: ENTRY }],
    )
    const plan = JSON.parse(env[PLAN_KEY])
    expect(plan.routes).toHaveLength(1)
    expect(plan.routes[0]).toMatchObject({ type: 'address', source: 'discovered', url: ENTRY })
  })

  it('a recording alone needs no address at all', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred({ steps: [{ name: 's', method: 'basic' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov', signInNavigation: recording() }],
    )
    const plan = JSON.parse(env[PLAN_KEY])
    expect(plan.routes.map((r: { type: string }) => r.type)).toEqual(['recording'])
  })

  it('reports a provider-mismatched recording as skipped, not as a route', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred({ steps: [{ name: 's', method: 'basic' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'okta', signInNavigation: recording({ providerKey: 'loginGov' }) }],
    )
    const plan = JSON.parse(env[PLAN_KEY])
    expect(plan.routes).toHaveLength(0)
    expect(plan.skipped).toEqual([{ reason: 'provider-mismatch', detail: 'recorded for loginGov' }])
  })

  it('never plans for a state fixture or a plan with no curated provider', () => {
    const env: Record<string, string> = {}
    applySignInRoutePlans(
      env,
      [cred()],
      [
        { role: 'Applicant', sourceLibraryId: 'loginGov', stateId: 'order:paid', signInNavigation: recording() },
        { role: 'Applicant', signInNavigation: recording() }, // no sourceLibraryId
      ],
    )
    expect(env[PLAN_KEY]).toBeUndefined()
  })

  it('logs the plan by route type + source and never a full URL (AC 8)', () => {
    const lines: string[] = []
    applySignInRoutePlans(
      {},
      [cred({ steps: [{ name: 's', method: 'basic', loginUrl: ENTRY + '?state=secret123', loginUrlSource: 'operator' }] as ICredential['steps'] })],
      [{ role: 'Applicant', sourceLibraryId: 'loginGov', signInNavigation: recording() }],
      (msg) => lines.push(msg),
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('address/operator')
    expect(lines[0]).toContain('recording/rec-1')
    // Query string (which can carry state/tokens) is dropped.
    expect(lines[0]).not.toContain('state=secret123')
  })
})
