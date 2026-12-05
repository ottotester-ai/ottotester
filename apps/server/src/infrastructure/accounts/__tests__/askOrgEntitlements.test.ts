/**
 * Reading a hosted org's entitlements over the deployment-note door.
 *
 * `askOrgEntitlements` is a mirror of `askBillingState`, one endpoint over:
 * it authenticates with a signed note naming the organization (no stored
 * credential) and reads the caps + features + agent-model defaults. The
 * caller turns every non-`answered` outcome into a thrown
 * `EntitlementsUnreachable`, so the one thing that matters here is that a
 * real answer is distinguishable from every kind of non-answer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { exportJWK, generateKeyPair, decodeJwt } from 'jose'
import { forgetSigningKeys } from '@server/infrastructure/auth/deploymentNote.js'
import { askOrgEntitlements } from '../accountServiceClient.js'

const CALL_KEY = 'CALL_NOTE_SIGNING_KEY'
const SERVICE = 'http://accounts.test'

const OK_BODY = {
  limits: {
    maxApplications: 5,
    maxWorkspaces: null,
    maxUserAccounts: 10,
    maxMonthlyRuns: null,
    maxMonthlyAgentCostCents: null,
    maxTestScripts: 100,
  },
  features: ['sso'],
  agentModels: null,
}

async function signingKey() {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const jwk = {
    ...(await exportJWK(privateKey)),
    kid: 'k-call',
    otto_deployment: 'ottotester-prod',
  }
  return Buffer.from(JSON.stringify(jwk), 'utf8').toString('base64')
}

function answers(status: number, body: unknown) {
  return vi.fn(async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  )
}

let saved: string | undefined

beforeEach(async () => {
  saved = process.env[CALL_KEY]
  process.env[CALL_KEY] = await signingKey()
  forgetSigningKeys()
})

afterEach(() => {
  if (saved === undefined) delete process.env[CALL_KEY]
  else process.env[CALL_KEY] = saved
  forgetSigningKeys()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('what it sends', () => {
  it('signs a note naming the org and hits the org-addressed entitlements path', async () => {
    const fetchMock = answers(200, OK_BODY)
    vi.stubGlobal('fetch', fetchMock)

    await askOrgEntitlements(SERVICE, 'org_7f3a')

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://accounts.test/v1/organizations/org_7f3a/entitlements')
    const auth = new Headers(init.headers).get('authorization')!
    expect(auth.startsWith('Bearer ')).toBe(true)
    expect(decodeJwt(auth.slice('Bearer '.length)).org).toBe('org_7f3a')
    expect(url).not.toContain('?')
  })
})

describe('an answer we can act on', () => {
  it('returns the parsed caps body', async () => {
    vi.stubGlobal('fetch', answers(200, OK_BODY))
    const outcome = await askOrgEntitlements(SERVICE, 'o1')
    expect(outcome).toMatchObject({ kind: 'answered' })
    if (outcome.kind === 'answered') {
      expect(outcome.body.limits.maxApplications).toBe(5)
      expect(outcome.body.features).toEqual(['sso'])
    }
  })

  it('passes an unlinked org (all-null caps) straight through as an answer', async () => {
    const unlinked = {
      limits: {
        maxApplications: null,
        maxWorkspaces: null,
        maxUserAccounts: null,
        maxMonthlyRuns: null,
        maxMonthlyAgentCostCents: null,
        maxTestScripts: null,
      },
      features: [],
      agentModels: null,
    }
    vi.stubGlobal('fetch', answers(200, unlinked))
    expect(await askOrgEntitlements(SERVICE, 'o1')).toMatchObject({ kind: 'answered' })
  })
})

describe('everything that is not an answer', () => {
  it('cannot ask without a signing key', async () => {
    delete process.env[CALL_KEY]
    forgetSigningKeys()
    const fetchMock = answers(200, OK_BODY)
    vi.stubGlobal('fetch', fetchMock)

    expect(await askOrgEntitlements(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads a rejected / cross-org note as refused', async () => {
    vi.stubGlobal('fetch', answers(401, { error: 'unauthorized' }))
    expect(await askOrgEntitlements(SERVICE, 'o1')).toEqual({ kind: 'refused' })
  })

  it.each([500, 502, 404, 400])('reads a %i (incl. a dangling-link 500) as could-not-ask', async (status) => {
    vi.stubGlobal('fetch', answers(status, {}))
    expect(await askOrgEntitlements(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('reads a network failure as could-not-ask', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    expect(await askOrgEntitlements(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('reads a body missing limits as could-not-ask', async () => {
    vi.stubGlobal('fetch', answers(200, { features: [], agentModels: null }))
    expect(await askOrgEntitlements(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('never throws, whatever happens', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    await expect(askOrgEntitlements(SERVICE, 'o1')).resolves.toBeDefined()
  })
})
