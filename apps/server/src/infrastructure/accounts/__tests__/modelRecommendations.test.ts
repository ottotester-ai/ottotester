/**
 * The client that asks OttoCloud for recommended models as a customer:
 * which address, which credential, where the pass goes, and how
 * each kind of reply is read. The note signer is stood in for; its own
 * tests cover signing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const signNote = vi.fn()
vi.mock('@server/infrastructure/auth/deploymentNote.js', () => ({
  signNote: (...a: unknown[]) => signNote(...a),
}))

const { askRecommendations, cleanRecommendations } = await import('../modelRecommendations.js')

const ENV = { ACCOUNT_SERVICE_URL: 'http://cloud.test' }
const ENTRY = { supplier: 'openrouter', role: 'planner', model: 'openrouter:a/b', basis: 'seeded', runs: 0 }
const KEY = { kind: 'key', key: 'k-123' } as const
const ORG = { kind: 'organization', orgId: 'org-1' } as const

function reply(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  signNote.mockReset()
  signNote.mockResolvedValue('signed.note')
})
afterEach(() => vi.unstubAllGlobals())

describe('what it sends', () => {
  it('an inference install asks its account address with its OttoCloud key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { recommendations: [ENTRY] }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await askRecommendations('openrouter', KEY, null, ENV)).toEqual({ kind: 'answered', recommendations: [ENTRY] })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://cloud.test/v1/account/model-recommendations?supplier=openrouter')
    expect(init.headers.authorization).toBe('Bearer k-123')
    expect(signNote).not.toHaveBeenCalled()
  })

  it('the hosted install asks the organization address with a signed note naming it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { recommendations: [] }))
    vi.stubGlobal('fetch', fetchMock)

    await askRecommendations('ottocloud', ORG, null, ENV)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://cloud.test/v1/organizations/org-1/model-recommendations?supplier=ottocloud')
    expect(init.headers.authorization).toBe('Bearer signed.note')
    expect(signNote).toHaveBeenCalledWith('call', { orgId: 'org-1' })
  })

  it('presents the pass in its own header, never in authorization', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { recommendations: [] }))
    vi.stubGlobal('fetch', fetchMock)

    await askRecommendations('openrouter', KEY, 'a.b.c', ENV)
    const headers = fetchMock.mock.calls[0]![1].headers
    expect(headers['suggestion-pass']).toBe('a.b.c')
    expect(headers.authorization).toBe('Bearer k-123')
  })

  it('sends no pass header without a pass', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { recommendations: [] }))
    vi.stubGlobal('fetch', fetchMock)
    await askRecommendations('openrouter', KEY, null, ENV)
    expect(fetchMock.mock.calls[0]![1].headers['suggestion-pass']).toBeUndefined()
  })

  it('does not ask when the install cannot sign a note', async () => {
    signNote.mockResolvedValue(null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await askRecommendations('ottocloud', ORG, null, ENV)).toEqual({ kind: 'unreachable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('reading the reply', () => {
  it('a 403 naming no_billing means the organization has no account', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(403, { error: 'forbidden', reason: 'no_billing' })))
    expect(await askRecommendations('ottocloud', ORG, null, ENV)).toEqual({ kind: 'noAccount' })
  })

  it('any other refusal, an error, a failed request or a malformed answer is no answer', async () => {
    for (const r of [reply(403, { error: 'forbidden' }), reply(401), reply(500), reply(200, { nope: true })]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(r))
      expect(await askRecommendations('ottocloud', ORG, null, ENV)).toEqual({ kind: 'unreachable' })
    }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')))
    expect(await askRecommendations('openrouter', KEY, null, ENV)).toEqual({ kind: 'unreachable' })
  })

  it('gives up after a time limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { recommendations: [] }))
    vi.stubGlobal('fetch', fetchMock)
    await askRecommendations('openrouter', KEY, null, ENV)
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal)
  })
})

describe('cleaning an answer', () => {
  it('drops entries for another supplier, a bad role, a model of another supplier, or a bad basis', () => {
    const raw = [
      ENTRY,
      { ...ENTRY, supplier: 'openai' },
      { ...ENTRY, role: '9bad' },
      { ...ENTRY, model: 'openai:x' },
      { ...ENTRY, basis: 'guess' },
      null,
    ]
    expect(cleanRecommendations(raw, 'openrouter')).toEqual([ENTRY])
  })
})
