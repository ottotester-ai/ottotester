/**
 * How a gateway call proves who it is billing.
 *
 * Two things are being checked, and the second is the one that would fail
 * quietly. First, a deployment that signs puts a fresh note on each request
 * naming the organization. Second, every install that does NOT sign behaves
 * exactly as it did before, because that is every install we do not run and
 * a regression there is one nobody would report to us.
 *
 * **Why "fresh" is asserted rather than assumed.** The built client is
 * cached, and a note taken once when it was built would be reused until it
 * expired and then fail every call behind that cache. A test that signs one
 * request cannot tell those apart, so these drive two requests through one
 * client and compare.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { decodeJwt, exportJWK, generateKeyPair } from 'jose'
import { forgetSigningKeys } from '@server/infrastructure/auth/deploymentNote.js'
import { chatModel, __resetModelClients } from '../modelClients.js'
import type { LanguageModel } from 'ai'

/** `LanguageModel` is a union with the bare-string form, which the adapters
 * never return. Narrowing once here keeps every case readable. */
function generator(model: LanguageModel) {
  if (typeof model === 'string') throw new Error('expected a built model, not a spec string')
  return model
}

/** One text prompt, the smallest thing `doGenerate` accepts. */
const PROMPT = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }]

const CALL_KEY = 'CALL_NOTE_SIGNING_KEY'
const GATEWAY = 'http://gateway.test/v1'

async function signingKey(kid = 'k-call', deployment = 'ottotester-prod') {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const jwk = { ...(await exportJWK(privateKey)), kid, otto_deployment: deployment }
  return Buffer.from(JSON.stringify(jwk), 'utf8').toString('base64')
}

/** Captures what left, and answers with the smallest body the SDK accepts. */
function captureFetch() {
  const seen: { url: string; authorization: string | null }[] = []
  const fetchMock = vi.fn(async (input: unknown, init?: Parameters<typeof globalThis.fetch>[1]) => {
    const headers = new Headers(init?.headers)
    seen.push({ url: String(input), authorization: headers.get('authorization') })
    return new Response(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })
  return { seen, fetchMock }
}

let saved: Record<string, string | undefined> = {}
const TOUCHED = [CALL_KEY, 'MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD']

beforeEach(() => {
  saved = {}
  for (const k of TOUCHED) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env['MODEL_BASE_URL_OTTOCLOUD'] = GATEWAY
  forgetSigningKeys()
  __resetModelClients()
})

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  forgetSigningKeys()
  __resetModelClients()
  vi.restoreAllMocks()
})

describe('an install that does not sign', () => {
  it('sends its stored credential, exactly as before', async () => {
    // Every install we do not run. A regression here is invisible to us and
    // breaks somebody else's box, so it is asserted rather than assumed.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('ottocloud', 'maker/model', {
      apiKey: 'their-own-key',
      baseURL: GATEWAY,
    })
    await generator(model).doGenerate({ prompt: PROMPT })

    expect(seen).toHaveLength(1)
    expect(seen[0]!.authorization).toBe('Bearer their-own-key')
  })

  it('ignores an organization when no signing key is configured', async () => {
    // `configFor` will not set one in this state, but the adapter is reachable
    // directly, so it must not start signing merely because an id arrived.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('ottocloud', 'maker/model', {
      apiKey: 'their-own-key',
      baseURL: GATEWAY,
      orgId: 'org_7f3a',
    })
    await generator(model).doGenerate({ prompt: PROMPT })

    // It tried to sign, found no key, and fell through to the credential.
    expect(seen[0]!.authorization).toBe('Bearer their-own-key')
  })
})

describe('a deployment that signs', () => {
  beforeEach(async () => {
    process.env[CALL_KEY] = await signingKey()
    forgetSigningKeys()
    __resetModelClients()
  })

  it('puts a note naming the organization on the request', async () => {
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('ottocloud', 'maker/model', { baseURL: GATEWAY, orgId: 'org_7f3a' })
    await generator(model).doGenerate({ prompt: PROMPT })

    const auth = seen[0]!.authorization!
    expect(auth.startsWith('Bearer ')).toBe(true)
    const claims = decodeJwt(auth.slice('Bearer '.length))
    expect(claims.org).toBe('org_7f3a')
    expect(claims.iss).toBe('ottotester-prod')
    expect(claims.aud).toBe('otto-account-service')
    expect(claims.sub).toBeUndefined()
  })

  it('never sends the placeholder the SDK was built with', async () => {
    // The SDK refuses to build without a key, so one is supplied and then
    // replaced. If the replacement ever stopped happening, this is what would
    // catch it, rather than the gateway rejecting a nonsense credential.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('ottocloud', 'maker/model', { baseURL: GATEWAY, orgId: 'org_7f3a' })
    await generator(model).doGenerate({ prompt: PROMPT })

    expect(seen[0]!.authorization).not.toContain('replaced-per-request')
  })

  it('signs a fresh note per request, not once when the client was built', async () => {
    // The failure this guards: a note taken at construction is reused behind
    // the client cache until it expires, then every call fails at once.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('ottocloud', 'maker/model', { baseURL: GATEWAY, orgId: 'org_7f3a' })
    await generator(model).doGenerate({ prompt: PROMPT })
    await generator(model).doGenerate({ prompt: PROMPT })

    expect(seen).toHaveLength(2)
    const [a, b] = seen.map((s) => decodeJwt(s.authorization!.slice('Bearer '.length)))
    expect(a!.jti).not.toBe(b!.jti)
  })

  it('keeps two organizations on separate clients', async () => {
    // The cache is keyed per supplier and role. A signing client closes over
    // the organization it signs for, so without the organization in the key
    // the second one would be billed to the first.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)
    const call = (orgId: string) =>
      generator(chatModel('ottocloud', 'm', { baseURL: GATEWAY, orgId })).doGenerate({
        prompt: PROMPT,
      })
    await call('org_aaa')
    await call('org_bbb')

    const orgs = seen.map((s) => decodeJwt(s.authorization!.slice('Bearer '.length)).org)
    expect(orgs).toEqual(['org_aaa', 'org_bbb'])
  })

  it('does not sign for other suppliers', async () => {
    // A note names an account on our gateway. Sending one to somebody else's
    // API would leak an organization id to a third party and authenticate
    // nothing.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    const model = chatModel('openai', 'gpt-x', {
      apiKey: 'sk-theirs',
      baseURL: 'http://openai.test/v1',
      orgId: 'org_7f3a',
    })
    await generator(model).doGenerate({ prompt: PROMPT })

    expect(seen[0]!.authorization).toBe('Bearer sk-theirs')
  })
})
