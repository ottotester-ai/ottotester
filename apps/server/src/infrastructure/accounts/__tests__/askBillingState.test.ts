/**
 * Asking what an organization's billing looks like, without a stored
 * credential.
 *
 * **The defect this file exists to keep fixed.** The gate originally asked
 * through the resolver that reads an organization's stored account pair. This
 * design deliberately writes no such pair: holding no per-customer secret is
 * the whole property the signed note buys. So every hosted customer, paying
 * or not, resolved to nothing and was told they had no billing. Payment could
 * not clear the gate.
 *
 * Every case below is therefore about one question: when we cannot get a real
 * answer, do we say so, or do we say something confident and wrong? "Nothing
 * set up" is the wrong one, because it sends a paying customer to pay again.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { exportJWK, generateKeyPair, decodeJwt } from 'jose'
import { forgetSigningKeys } from '@server/infrastructure/auth/deploymentNote.js'
import { askBillingState } from '../accountServiceClient.js'

const CALL_KEY = 'CALL_NOTE_SIGNING_KEY'
const SERVICE = 'http://accounts.test'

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
  it('authenticates with a signed note naming the organization, not a stored key', async () => {
    // The correction. No per-customer credential exists to send, so the note
    // is the whole authentication, and it carries the organization the far
    // side resolves through its own link.
    const fetchMock = answers(200, { maySpend: true, balanceCents: 100 })
    vi.stubGlobal('fetch', fetchMock)

    await askBillingState(SERVICE, 'org_7f3a')

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    const auth = new Headers(init.headers).get('authorization')!
    expect(auth.startsWith('Bearer ')).toBe(true)
    expect(decodeJwt(auth.slice('Bearer '.length)).org).toBe('org_7f3a')
  })

  it('never puts the organization or the note in the query string', async () => {
    const fetchMock = answers(200, { maySpend: true })
    vi.stubGlobal('fetch', fetchMock)

    await askBillingState(SERVICE, 'org_7f3a')

    const [url] = fetchMock.mock.calls[0] as unknown as [string]
    expect(url).not.toContain('?')
  })
})

describe('an answer we can act on', () => {
  it('passes a yes straight through', async () => {
    vi.stubGlobal('fetch', answers(200, { maySpend: true, balanceCents: 500 }))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({
      kind: 'answered',
      maySpend: true,
    })
  })

  it('keeps the reason, which is what picks the screen', async () => {
    vi.stubGlobal('fetch', answers(200, { maySpend: false, reason: 'daily_limit' }))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({
      kind: 'answered',
      maySpend: false,
      reason: 'daily_limit',
    })
  })
})

describe('everything that is not an answer', () => {
  it('cannot ask at all without a signing key', async () => {
    // Not "nothing set up". We have no idea what they have.
    delete process.env[CALL_KEY]
    forgetSigningKeys()
    const fetchMock = answers(200, { maySpend: true })
    vi.stubGlobal('fetch', fetchMock)

    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads a rejected note as refused, not as nothing set up', async () => {
    vi.stubGlobal('fetch', answers(401, {}))
    expect(await askBillingState(SERVICE, 'o1')).toEqual({ kind: 'refused' })
  })

  it.each([500, 502, 404])('reads a %i as could-not-ask', async (status) => {
    vi.stubGlobal('fetch', answers(status, {}))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('reads a network failure as could-not-ask', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('reads a web page as could-not-ask rather than trusting it', async () => {
    // Their browser app serves from the same process, so a misordered route
    // answers this with HTML and a 200.
    vi.stubGlobal('fetch', answers(200, '<html>hello</html>'))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('reads an answer missing the one field that matters as could-not-ask', async () => {
    vi.stubGlobal('fetch', answers(200, { balanceCents: 10 }))
    expect(await askBillingState(SERVICE, 'o1')).toMatchObject({ kind: 'unreachable' })
  })

  it('never reports any failure as an answer of no', async () => {
    // The single assertion this whole file is for. Every failure above must
    // stay distinguishable from a real refusal, because a real refusal picks
    // a screen and a failure must not.
    delete process.env[CALL_KEY]
    forgetSigningKeys()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down') }))

    const outcome = await askBillingState(SERVICE, 'o1')
    expect(outcome.kind).not.toBe('answered')
  })

  it('never throws, whatever happens', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom') }))
    await expect(askBillingState(SERVICE, 'o1')).resolves.toBeDefined()
  })
})
