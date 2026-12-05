/**
 * What the engine sends the account service, and what it does with what
 * comes back.
 *
 * **The request shape is the part with a rule behind it.** ADR 0031 forbids
 * sending anything identifying a tenant of an install we do not operate,
 * and OttoCloud refuses a request carrying a body or a query string without
 * reading it. So these assert on what was actually sent rather than on the
 * function returning the right thing, because a request that works and
 * carries an org id would pass every behavioral test and break the rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askMaySpend, DEFAULT_TIMEOUT_MS_FOR_TESTS } from '../accountServiceClient.js'

const account = { credential: 'occ_secret_value' }
const originalFetch = globalThis.fetch

/** Answer the next call with this status and body. */
function respond(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
  }))
  globalThis.fetch = mock as unknown as typeof fetch
  return mock
}

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

describe('what goes out', () => {
  it('sends a GET with no body and no query string', async () => {
    const mock = respond(200, { maySpend: true, balanceCents: 500 })

    await askMaySpend('https://api.example.test', account)

    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(url).not.toContain('?')
  })

  it('carries the credential in a header and no account id anywhere', async () => {
    const mock = respond(200, { maySpend: true, balanceCents: 0 })

    await askMaySpend('https://api.example.test', account)

    const [url, init] = mock.mock.calls[0] as unknown as [
      string,
      RequestInit & { headers: Record<string, string> },
    ]
    expect(url).toBe('https://api.example.test/v1/account/spending')
    expect(init.headers.authorization).toBe('Bearer occ_secret_value')
    expect(url + JSON.stringify(init)).not.toMatch(/accountId|\/accounts\//)
  })

  it('sends nothing that identifies a tenant', async () => {
    // The rule ADR 0031 actually binds. Asserted over the whole serialized
    // request rather than field by field, so a future addition has to
    // survive this rather than only the fields somebody thought to list.
    const mock = respond(200, { maySpend: true, balanceCents: 0 })

    await askMaySpend('https://api.example.test', account)

    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit]
    const everythingSent = url + JSON.stringify(init)
    for (const forbidden of ['orgId', 'workspaceId', 'applicationId', 'prompt', 'targetUrl']) {
      expect(everythingSent).not.toContain(forbidden)
    }
  })

  it('does not double a slash when the address has a trailing one', async () => {
    const mock = respond(200, { maySpend: true, balanceCents: 0 })

    await askMaySpend('https://api.example.test/', account)

    expect((mock.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://api.example.test/v1/account/spending',
    )
  })
})

describe('what comes back', () => {
  it('reads the answer', async () => {
    respond(200, { maySpend: false, balanceCents: -250, reason: 'no_balance' })

    const outcome = await askMaySpend('https://x.test', account)

    expect(outcome).toEqual({
      kind: 'answered',
      maySpend: false,
      balanceCents: -250,
      reason: 'no_balance',
    })
  })

  it('treats a rejected credential as its own outcome, not as an outage', async () => {
    // Same decision for the run, different thing for a person to fix. An
    // operator told "could not reach the service" while the network is
    // healthy looks in the wrong place.
    respond(401, { error: 'unauthorized' })

    expect(await askMaySpend('https://x.test', account)).toEqual({ kind: 'refused' })
  })

  it('treats an unreadable 200 as no answer', async () => {
    // Reading it as "may spend" would turn a deploy mistake on their side
    // into free inference; as "may not" it would refuse every run over a
    // renamed JSON key.
    respond(200, { maySpend: 'yes please', balanceCents: 100 })

    expect(await askMaySpend('https://x.test', account)).toMatchObject({ kind: 'unreachable' })
  })

  it('names a web page for what it is instead of failing on a stray angle bracket', async () => {
    // The account service serves its own browser app from the same process,
    // so a catch-all mounted before the API answers this with HTML and a
    // 200. Parsing it throws about an unexpected `<`, which reads as their
    // deploy being broken when the fault is route order.
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      json: async () => { throw new SyntaxError("Unexpected token '<'") },
    })) as unknown as typeof fetch

    const outcome = await askMaySpend('https://x.test', account)

    expect(outcome).toMatchObject({ kind: 'unreachable' })
    expect((outcome as { because: string }).because).toContain('text/html')
    expect((outcome as { because: string }).because).toContain('web page')
  })

  it('treats a server error as no answer', async () => {
    respond(503, {})

    expect(await askMaySpend('https://x.test', account)).toMatchObject({ kind: 'unreachable' })
  })

  it('gives up rather than holding a run open', async () => {
    // The timer fires immediately instead of after the real wait: what is
    // under test is that a timeout exists and aborts, not its length.
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof globalThis.setTimeout
    globalThis.fetch = vi.fn((_url: string, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })) as unknown as typeof fetch

    try {
      const outcome = await askMaySpend('https://x.test', account)
      expect(outcome).toEqual({ kind: 'unreachable', because: `no answer within ${DEFAULT_TIMEOUT_MS_FOR_TESTS}ms` })
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  })

  it('never throws, whatever the network does', async () => {
    // Every failure is an outcome, because the caller has a policy for each
    // and an exception would make an outage look like a bug in the engine.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch

    await expect(askMaySpend('https://x.test', account)).resolves.toMatchObject({
      kind: 'unreachable',
    })
  })
})

describe('the address and the wait, from settings', () => {
  const KEYS = ['ACCOUNT_SERVICE_URL', 'ACCOUNT_SERVICE_TIMEOUT_MS'] as const
  const before: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}

  beforeEach(() => { for (const k of KEYS) before[k] = process.env[k] })
  afterEach(() => {
    for (const k of KEYS) {
      if (before[k] === undefined) delete process.env[k]
      else process.env[k] = before[k]
    }
  })

  it('refuses an address with a query string, naming the setting', async () => {
    // Without this the call fails as `unreachable`, which sends somebody to
    // debug the account service over their own env file.
    const { accountServiceUrl } = await import('../accountServiceConfig.js')
    process.env.ACCOUNT_SERVICE_URL = 'https://x.test/?foo=1'

    expect(() => accountServiceUrl()).toThrow(/ACCOUNT_SERVICE_URL/)
  })

  it('refuses an address with a fragment', async () => {
    const { accountServiceUrl } = await import('../accountServiceConfig.js')
    process.env.ACCOUNT_SERVICE_URL = 'https://x.test/#section'

    expect(() => accountServiceUrl()).toThrow(/# part/)
  })

  it('takes the wait from the setting', async () => {
    const { accountServiceTimeoutMs } = await import('../accountServiceConfig.js')
    process.env.ACCOUNT_SERVICE_TIMEOUT_MS = '7500'

    expect(accountServiceTimeoutMs()).toBe(7500)
  })

  it('falls back to the default rather than to zero', async () => {
    // `Number('')` is 0 and `Number('abc')` is NaN. Either reaching the
    // timer would abort every call instantly and read as a total outage.
    const { accountServiceTimeoutMs } = await import('../accountServiceConfig.js')

    for (const bad of ['', 'soon', '-1', '0']) {
      process.env.ACCOUNT_SERVICE_TIMEOUT_MS = bad
      expect(accountServiceTimeoutMs(), bad).toBe(DEFAULT_TIMEOUT_MS_FOR_TESTS)
    }
  })
})

describe('the credential stays out of everything readable', () => {
  it('is not in the outcome of a failure', async () => {
    respond(500, {})

    const outcome = await askMaySpend('https://x.test', account)

    expect(JSON.stringify(outcome)).not.toContain('occ_secret_value')
  })

  it('is not in the url', async () => {
    const mock = respond(200, { maySpend: true, balanceCents: 0 })

    await askMaySpend('https://x.test', account)

    expect((mock.mock.calls[0] as unknown as [string])[0]).not.toContain('occ_secret_value')
  })
})
